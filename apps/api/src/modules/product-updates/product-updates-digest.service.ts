import { createHash } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEMO_TENANT_TAG,
  PRODUCT_UPDATE_CATEGORY_LABELS,
  platformEmailShell,
  productUpdateExcerpt,
  productUpdateTargets,
  resolveStaffEmailSettings,
  resolveUserEmailNotices,
  type ProductUpdateCategory,
  type ProductUpdatesDigestResultDto,
  type ProductUpdatesDigestUnsubscribeDto,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { currentMonth, zonedDayStart } from '../../common/format';
import {
  optOutPlatformNews,
  platformNewsOptOutOf,
  platformNewsOptOutsFor,
} from '../../common/marketing/platform-news-opt-out';
import {
  buildUnsubscribeToken,
  maskEmail,
  parseUnsubscribeToken,
} from '../../common/marketing/unsubscribe-token';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import type { Env } from '../../config/env.schema';

/** Tipo del aviso en `users.email_notice_prefs` (baja desde el perfil). */
const NOTICE_KIND = 'product_updates_digest';
/** Usuarios por tanda al recorrerlos. */
const BATCH = 500;
/** Novedades que se listan como mucho en un correo. */
const MAX_ITEMS = 12;

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Primeras frases del texto en Markdown, sin marcas. */
const excerpt = (markdown: string): string => productUpdateExcerpt(markdown);

/** Mes anterior al de `now` en hora de Madrid: clave AAAA-MM y su intervalo. */
export function previousMonthWindow(now: Date): {
  key: string;
  label: string;
  start: Date;
  end: Date;
} {
  const current = currentMonth(now);
  const [y, m] = current.key.split('-').map(Number) as [number, number];
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const key = `${prevY}-${String(prevM).padStart(2, '0')}`;
  const label = new Date(Date.UTC(prevY, prevM - 1, 1)).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return { key, label, start: zonedDayStart(`${key}-01`), end: current.start };
}

/**
 * Resumen mensual de «Novedades» por correo: el día 2 de cada mes, a cada
 * usuario activo y verificado, con lo publicado el mes anterior que le toca
 * (por su plan y su rol). Cada uno se da de baja desde su perfil (Avisos) o
 * con el enlace del propio correo. Una reserva por usuario y mes
 * (`users.product_updates_digest_month`) evita duplicados entre réplicas.
 */
@Injectable()
export class ProductUpdatesDigestService {
  private readonly logger = new Logger(ProductUpdatesDigestService.name);
  private readonly webBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly tokenKey: Buffer;

  constructor(
    private readonly admin: PrismaAdminService,
    config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true }).replace(/\/+$/, '');
    // Clave propia: un enlace de baja de este resumen no sirve para otras bajas.
    this.tokenKey = createHash('sha256')
      .update(`product-updates-digest:v1:${config.get('MASTER_ENCRYPTION_KEY', { infer: true })}`)
      .digest();
  }

  unsubscribeToken(userId: string): string {
    return buildUnsubscribeToken(this.tokenKey, 'u', userId);
  }

  /**
   * Envía el resumen del mes anterior a `now` (por defecto, ahora) a quien aún
   * no lo tenga. `batchSize` solo lo cambian las pruebas.
   */
  async sendMonthly(
    now = new Date(),
    opts: { batchSize?: number } = {},
  ): Promise<ProductUpdatesDigestResultDto> {
    const batchSize = opts.batchSize ?? BATCH;
    const window = previousMonthWindow(now);
    const updates = await this.admin.productUpdate.findMany({
      where: { publishedAt: { gte: window.start, lt: window.end, lte: now } },
      orderBy: [{ publishedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        title: true,
        body: true,
        category: true,
        targetPlans: true,
        targetRoles: true,
      },
    });
    const result: ProductUpdatesDigestResultDto = {
      month: window.key,
      monthLabel: window.label,
      updates: updates.length,
      sent: 0,
      skipped: 0,
    };
    if (updates.length === 0) return result;

    // Un mismo email en varios negocios recibe un solo resumen.
    const sentTo = new Set<string>();
    // Se pagina por id («después del último visto») y no con cursor + skip: al
    // reservar al último de la tanda deja de cumplir el filtro y el `skip: 1`
    // se saltaba al siguiente (uno de cada tanda se quedaba sin resumen).
    let lastId: string | undefined;
    for (;;) {
      const users = await this.admin.user.findMany({
        where: {
          ...(lastId ? { id: { gt: lastId } } : {}),
          isActive: true,
          emailVerifiedAt: { not: null },
          OR: [
            { productUpdatesDigestMonth: null },
            { productUpdatesDigestMonth: { not: window.key } },
          ],
          // Negocios en marcha; la cuenta de demostración nunca (su propietario
          // es el correo de quien la creó).
          tenant: {
            deletedAt: null,
            status: { in: ['active', 'trial'] },
            NOT: { tags: { has: DEMO_TENANT_TAG } },
          },
        },
        select: {
          id: true,
          tenantId: true,
          email: true,
          fullName: true,
          role: true,
          emailNoticePrefs: true,
          tenant: {
            select: {
              staffEmailSettings: true,
              subscription: { select: { plan: { select: { slug: true } } } },
            },
          },
        },
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (users.length === 0) break;
      lastId = users[users.length - 1]!.id;
      const blocked = await this.blockedEmails(users.map((u) => u.email));
      // Baja única de las novedades y ofertas, por dirección (enlace de baja,
      // perfil o queja de spam): tampoco recibe el resumen.
      const optedOut = await platformNewsOptOutsFor(
        this.admin,
        users.map((u) => u.email),
      );

      for (const u of users) {
        if (optedOut.has(u.email.trim().toLowerCase())) continue;
        if (!resolveUserEmailNotices(u.emailNoticePrefs, u.role)[NOTICE_KIND]) continue;
        if (!resolveStaffEmailSettings(u.tenant.staffEmailSettings)[NOTICE_KIND]) continue;
        const planSlug = u.tenant.subscription?.plan.slug ?? null;
        const mine = updates.filter((up) => productUpdateTargets(up, planSlug, u.role));
        if (mine.length === 0) continue;
        const email = u.email.trim().toLowerCase();
        // Dirección bloqueada (rebote permanente, queja…) u otra cuenta con el
        // mismo email que ya lo recibe: no sale, pero se reserva el mes para que
        // «Enviar el resumen ahora» no lo vuelva a intentar.
        const skip = blocked.has(email) || sentTo.has(email);
        // Reserva del usuario para este mes: solo una réplica lo envía.
        const claimed = await this.admin.user.updateMany({
          where: {
            id: u.id,
            OR: [
              { productUpdatesDigestMonth: null },
              { productUpdatesDigestMonth: { not: window.key } },
            ],
          },
          data: { productUpdatesDigestMonth: window.key },
        });
        if (claimed.count === 0) continue;
        if (skip) {
          result.skipped += 1;
          continue;
        }
        sentTo.add(email);
        try {
          await this.emailQueue.add(JOB_EMAIL_SEND, this.render(u, mine, window.label));
          result.sent += 1;
        } catch (err) {
          // Sin encolar: se libera la reserva para el siguiente intento.
          sentTo.delete(email);
          await this.admin.user
            .updateMany({
              where: { id: u.id, productUpdatesDigestMonth: window.key },
              data: { productUpdatesDigestMonth: null },
            })
            .catch(() => undefined);
          this.logger.warn(
            `Resumen de novedades para ${u.id} sin encolar: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (users.length < batchSize) break;
    }
    return result;
  }

  /** Direcciones con bloqueo total (rebote permanente, email no válido…). */
  private async blockedEmails(emails: string[]): Promise<Set<string>> {
    const normalized = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
    if (normalized.length === 0) return new Set();
    const rows = await this.admin.emailSuppression.findMany({
      where: { tenantId: null, scope: 'all', email: { in: normalized } },
      select: { email: true },
    });
    return new Set(rows.map((r) => r.email.trim().toLowerCase()));
  }

  private render(
    user: { id: string; tenantId: string; email: string; fullName: string },
    updates: Array<{ id: string; title: string; body: string; category: string }>,
    monthLabel: string,
  ) {
    const updatesUrl = `${this.webBaseUrl}/updates`;
    const token = this.unsubscribeToken(user.id);
    const unsubscribeUrl = `${this.webBaseUrl}/baja-novedades/${encodeURIComponent(token)}`;
    const oneClick = `${this.apiBaseUrl}/v1/public/product-updates-digest/unsubscribe/${encodeURIComponent(token)}`;
    const shown = updates.slice(0, MAX_ITEMS);
    const more = updates.length - shown.length;
    const firstName = user.fullName.trim().split(/\s+/)[0] ?? '';
    const greeting = firstName ? `Hola, ${firstName}:` : 'Hola:';
    const intro = `Esto es lo que añadimos y mejoramos en TrasterOS en ${monthLabel}.`;
    const items = shown
      .map((up) => {
        const kind =
          PRODUCT_UPDATE_CATEGORY_LABELS[up.category as ProductUpdateCategory] ?? up.category;
        return `<tr><td style="padding:12px 0;border-bottom:1px solid #e2e8f0">
<p style="margin:0 0 4px;font-size:12px;color:#64748b">${esc(kind)}</p>
<p style="margin:0 0 4px;font-weight:600">${esc(up.title)}</p>
<p style="margin:0;color:#475569">${esc(excerpt(up.body))}</p></td></tr>`;
      })
      .join('');
    const html = platformEmailShell(
      `<p style="margin:0 0 12px">${esc(greeting)}</p>
<p style="margin:0 0 16px">${esc(intro)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table>
${more > 0 ? `<p style="margin:12px 0 0;color:#475569">Y ${more} más.</p>` : ''}
<p style="margin:24px 0 0"><a href="${esc(updatesUrl)}" style="display:inline-block;background:#2563EB;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Ver todas las novedades</a></p>`,
      `Recibes este resumen una vez al mes porque usas TrasterOS. <a href="${esc(unsubscribeUrl)}" style="color:#64748b">Darme de baja de las novedades y ofertas</a> (también en tu perfil, en Avisos).<br>`,
    );
    const text = [
      greeting,
      '',
      intro,
      '',
      ...shown.map(
        (up) =>
          `- ${up.title} (${PRODUCT_UPDATE_CATEGORY_LABELS[up.category as ProductUpdateCategory] ?? up.category}): ${excerpt(up.body)}`,
      ),
      ...(more > 0 ? [`Y ${more} más.`] : []),
      '',
      `Ver todas las novedades: ${updatesUrl}`,
      '',
      '—',
      `Darme de baja de las novedades y ofertas: ${unsubscribeUrl}`,
    ].join('\n');
    return {
      to: user.email,
      kind: 'product_updates_digest',
      // El tenant del usuario (no se adivina por la dirección: puede estar en varios).
      aboutTenantId: user.tenantId,
      subject: `Novedades de TrasterOS en ${monthLabel}`,
      html,
      text,
      headers: {
        'List-Unsubscribe': `<${oneClick}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    };
  }

  // --- Baja desde el enlace del correo ---

  private async userFromToken(
    token: string,
  ): Promise<{ id: string; email: string; tenantId: string }> {
    const parsed = parseUnsubscribeToken(this.tokenKey, token);
    if (!parsed || parsed.kind !== 'u') {
      throw new NotFoundException({ code: 'invalid_token', message: 'Enlace no válido' });
    }
    const user = await this.admin.user.findUnique({
      where: { id: parsed.id },
      select: { id: true, email: true, tenantId: true },
    });
    if (!user) throw new NotFoundException({ code: 'invalid_token', message: 'Enlace no válido' });
    return user;
  }

  async unsubscribeInfo(token: string): Promise<ProductUpdatesDigestUnsubscribeDto> {
    const user = await this.userFromToken(token);
    return {
      email: maskEmail(user.email),
      unsubscribed: !!(await platformNewsOptOutOf(this.admin, user.email)),
    };
  }

  /**
   * El enlace del resumen da de baja de las novedades y ofertas de TrasterOS
   * (la misma baja, por dirección, que la de los anuncios comerciales).
   */
  async unsubscribe(token: string): Promise<ProductUpdatesDigestUnsubscribeDto> {
    const user = await this.userFromToken(token);
    const created = await optOutPlatformNews(this.admin, {
      email: user.email,
      source: 'digest_link',
      userId: user.id,
    });
    if (created) {
      await this.admin.auditLog
        .create({
          data: {
            tenantId: user.tenantId,
            userId: null,
            action: 'user.platform_news_opted_out',
            entityType: 'User',
            entityId: user.id,
            changes: { channel: 'digest_link' },
          },
        })
        .catch(() => undefined);
    }
    return { email: maskEmail(user.email), unsubscribed: true };
  }
}
