import { createHash } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEMO_TENANT_TAG,
  PRODUCT_UPDATE_CATEGORY_LABELS,
  PRODUCT_UPDATES_DIGEST_REASON_LABELS,
  isProductUpdatesDigestMonth,
  platformEmailShell,
  productUpdateExcerpt,
  productUpdateHref,
  productUpdatesDigestSkipReason,
  productUpdateTargets,
  resolveStaffEmailSettings,
  resolveUserEmailNotices,
  type ProductUpdateCategory,
  type ProductUpdatesDigestAudienceDto,
  type ProductUpdatesDigestExcludedRowDto,
  type ProductUpdatesDigestOverviewDto,
  type ProductUpdatesDigestPreviewDto,
  type ProductUpdatesDigestReason,
  type ProductUpdatesDigestResultDto,
  type ProductUpdatesDigestRunDto,
  type ProductUpdatesDigestTestResultDto,
  type ProductUpdatesDigestUnsubscribeDto,
  type UserRole,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { deriveLinkKeys, linkSecrets, type LinkKeys } from '../../common/crypto/link-keys';
import { CSV_BOM, csvCell } from '../../common/csv';
import { currentMonth } from '../../common/format';
import { literalStartsWith } from '../../common/insensitive-match';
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

import { DIGEST_DONE_PREFIX } from './digest-done-prefix';
import {
  digestSchedule,
  monthWindow,
  previousMonthWindow,
  type DigestMonthWindow,
} from './product-updates-digest.schedule';

import type { Env } from '../../config/env.schema';
import type { Prisma } from '@storageos/database';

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

/** Filas de la lista «quién queda fuera» que se devuelven como mucho. */
const AUDIENCE_LIST_LIMIT = 1000;
/** Filas como mucho del CSV de «quién queda fuera» (completo, desde el servidor). */
const AUDIENCE_CSV_MAX = 100_000;
/** Envíos del historial que se enseñan en el panel. */
const RUNS_LIMIT = 24;
/** Marca de «el resumen de este mes ya salió entero» en `cron_runs`. */
export { DIGEST_DONE_PREFIX };
/** Prefijo del trabajo de la cola de cada correo de un envío (sin «:», BullMQ no lo admite). */
const jobPrefix = (runId: string) => `digest-${runId}-`;

export { monthWindow, previousMonthWindow };

type DigestUpdate = {
  id: string;
  title: string;
  body: string;
  category: string;
  targetPlans: string[];
  targetRoles: string[];
};

type DigestUser = {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  role: string;
  emailNoticePrefs: unknown;
  productUpdatesDigestMonth: string | null;
  tenant: {
    name: string;
    staffEmailSettings: unknown;
    subscription: { plan: { slug: string } } | null;
  };
};

/** Cómo se dirige el correo de un envío y su pie (en la prueba, sin enlaces reales). */
type RenderTarget =
  | { mode: 'user'; user: { id: string; tenantId: string; email: string; fullName: string } }
  | { mode: 'test' | 'preview'; to: string; fullName: string };

export interface SendMonthlyOptions {
  /** Usuarios por tanda (solo lo cambian las pruebas). */
  batchSize?: number;
  /** `auto`: la tarea de los días 2 a 5; `manual`: «Enviar el resumen ahora». */
  trigger?: 'auto' | 'manual';
  superAdminId?: string | null;
}

/**
 * Resumen mensual de «Novedades» por correo: los días 2 a 5 de cada mes, a
 * cada usuario activo y verificado, con lo publicado el mes anterior que le
 * toca (por su plan y su rol). Cada uno se da de baja desde su perfil (Avisos)
 * o con el enlace del propio correo. Una reserva por usuario y mes
 * (`users.product_updates_digest_month`) evita duplicados entre réplicas, y
 * cada envío queda registrado (`product_update_digest_runs`) con sus cifras.
 */
@Injectable()
export class ProductUpdatesDigestService {
  private readonly logger = new Logger(ProductUpdatesDigestService.name);
  private readonly webBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly tokenKey: LinkKeys;

  constructor(
    private readonly admin: PrismaAdminService,
    config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true }).replace(/\/+$/, '');
    // Clave propia: un enlace de baja de este resumen no sirve para otras bajas.
    this.tokenKey = deriveLinkKeys(linkSecrets(config), (s) =>
      createHash('sha256').update(`product-updates-digest:v1:${s}`).digest(),
    );
  }

  unsubscribeToken(userId: string): string {
    return buildUnsubscribeToken(this.tokenKey, 'u', userId);
  }

  /** El mes pedido (AAAA-MM; por defecto, el anterior a `now`); nunca uno futuro. */
  resolveMonth(month: string | undefined, now = new Date()): DigestMonthWindow {
    if (!month) return previousMonthWindow(now);
    if (!isProductUpdatesDigestMonth(month) || month > currentMonth(now).key) {
      throw new BadRequestException({
        code: 'invalid_month',
        message: 'El mes no es válido (AAAA-MM, como mucho el mes en curso).',
      });
    }
    return monthWindow(month);
  }

  private monthUpdates(window: DigestMonthWindow, now: Date): Promise<DigestUpdate[]> {
    return this.admin.productUpdate.findMany({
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
  }

  /**
   * Recorre por tandas a los usuarios que pueden recibirlo (activos, con la
   * cuenta activada, de negocios en marcha y sin la demo). Con `pendingOnly`,
   * solo los que aún no lo tienen de ese mes. Se pagina por id («después del
   * último visto») y no con cursor + skip: al reservar al último de la tanda
   * deja de cumplir el filtro y el `skip: 1` se saltaba al siguiente.
   */
  private async *batches(
    window: DigestMonthWindow,
    opts: { pendingOnly: boolean; batchSize: number },
  ): AsyncGenerator<{
    users: DigestUser[];
    blocked: Set<string>;
    optedOut: ReadonlyMap<string, unknown>;
  }> {
    let lastId: string | undefined;
    for (;;) {
      const users: DigestUser[] = await this.admin.user.findMany({
        where: {
          ...(lastId ? { id: { gt: lastId } } : {}),
          isActive: true,
          emailVerifiedAt: { not: null },
          ...(opts.pendingOnly
            ? {
                OR: [
                  { productUpdatesDigestMonth: null },
                  { productUpdatesDigestMonth: { not: window.key } },
                ],
              }
            : {}),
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
          productUpdatesDigestMonth: true,
          tenant: {
            select: {
              name: true,
              staffEmailSettings: true,
              subscription: { select: { plan: { select: { slug: true } } } },
            },
          },
        },
        orderBy: { id: 'asc' },
        take: opts.batchSize,
      });
      if (users.length === 0) return;
      lastId = users[users.length - 1]!.id;
      const emails = users.map((u) => u.email);
      const [blocked, optedOut] = await Promise.all([
        this.blockedEmails(emails),
        // Baja única de las novedades y ofertas, por dirección (enlace de baja,
        // perfil o queja de spam): tampoco recibe el resumen.
        platformNewsOptOutsFor(this.admin, emails),
      ]);
      yield { users, blocked, optedOut };
      if (users.length < opts.batchSize) return;
    }
  }

  /** Emails que ya tienen el resumen de ese mes (un email en varios negocios recibe uno). */
  private async alreadySentEmails(monthKey: string): Promise<Set<string>> {
    const rows = await this.admin.user.findMany({
      where: { productUpdatesDigestMonth: monthKey },
      select: { email: true },
    });
    return new Set(rows.map((r) => r.email.trim().toLowerCase()));
  }

  /** Lo que le toca a un usuario y, si no lo recibe, por qué. */
  private classify(
    u: DigestUser,
    updates: DigestUpdate[],
    monthKey: string,
    ctx: { blocked: Set<string>; optedOut: ReadonlyMap<string, unknown>; sentTo: Set<string> },
  ): { mine: DigestUpdate[]; reason: ProductUpdatesDigestReason | null; email: string } {
    const email = u.email.trim().toLowerCase();
    const planSlug = u.tenant.subscription?.plan.slug ?? null;
    const mine = updates.filter((up) => productUpdateTargets(up, planSlug, u.role));
    const reason = productUpdatesDigestSkipReason({
      alreadySent: u.productUpdatesDigestMonth === monthKey,
      optedOut: ctx.optedOut.has(email),
      noticeOn: resolveUserEmailNotices(u.emailNoticePrefs, u.role as UserRole)[NOTICE_KIND],
      tenantOn: resolveStaffEmailSettings(u.tenant.staffEmailSettings)[NOTICE_KIND],
      updatesForThem: mine.length,
      blocked: ctx.blocked.has(email),
      duplicate: ctx.sentTo.has(email),
    });
    return { mine, reason, email };
  }

  /**
   * Envía el resumen del mes anterior a `now` (por defecto, ahora) a quien aún
   * no lo tenga, y deja el envío registrado con sus cifras.
   */
  async sendMonthly(
    now = new Date(),
    opts: SendMonthlyOptions = {},
  ): Promise<ProductUpdatesDigestResultDto> {
    const batchSize = opts.batchSize ?? BATCH;
    const window = previousMonthWindow(now);
    const updates = await this.monthUpdates(window, now);
    const result: ProductUpdatesDigestResultDto = {
      month: window.key,
      monthLabel: window.label,
      updates: updates.length,
      sent: 0,
      skipped: 0,
      failed: 0,
      excluded: {},
      runId: null,
    };
    const run = await this.admin.productUpdateDigestRun
      .create({
        data: {
          month: window.key,
          trigger: opts.trigger ?? 'manual',
          superAdminId: opts.superAdminId ?? null,
          updates: updates.length,
        },
        select: { id: true },
      })
      .catch((err: unknown) => {
        this.logger.warn(`No se pudo registrar el envío del resumen: ${String(err)}`);
        return null;
      });
    result.runId = run?.id ?? null;
    try {
      if (updates.length > 0) await this.deliverAll(window, updates, result, batchSize);
      // Salió entero (también a mano): la tarea automática de los días 2 a 5
      // ya no lo repite y el panel lo da por enviado.
      if (result.failed === 0) {
        await this.admin.cronRun
          .create({
            data: {
              name: `${DIGEST_DONE_PREFIX}${window.key}`,
              runOn: new Date(`${currentMonth(now).key}-01T00:00:00Z`),
            },
          })
          .catch(() => undefined);
      }
      if (run) {
        await this.admin.productUpdateDigestRun
          .update({
            where: { id: run.id },
            data: {
              status: 'done',
              recipients: result.sent + result.failed + result.skipped,
              sent: result.sent,
              failed: result.failed,
              skipped: result.skipped,
              excluded: result.excluded,
              finishedAt: new Date(),
            },
          })
          .catch(() => undefined);
      }
      return result;
    } catch (err) {
      if (run) {
        await this.admin.productUpdateDigestRun
          .update({
            where: { id: run.id },
            data: {
              status: 'failed',
              recipients: result.sent + result.failed + result.skipped,
              sent: result.sent,
              failed: result.failed,
              skipped: result.skipped,
              excluded: result.excluded,
              error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              finishedAt: new Date(),
            },
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  private async deliverAll(
    window: DigestMonthWindow,
    updates: DigestUpdate[],
    result: ProductUpdatesDigestResultDto,
    batchSize: number,
  ): Promise<void> {
    // Un mismo email en varios negocios recibe un solo resumen (también si el
    // otro lo recibió en una pasada anterior de este mes).
    const sentTo = await this.alreadySentEmails(window.key);
    const count = (reason: ProductUpdatesDigestReason) => {
      result.excluded[reason] = (result.excluded[reason] ?? 0) + 1;
    };
    for await (const { users, blocked, optedOut } of this.batches(window, {
      pendingOnly: true,
      batchSize,
    })) {
      for (const u of users) {
        const { mine, reason, email } = this.classify(u, updates, window.key, {
          blocked,
          optedOut,
          sentTo,
        });
        // Sin reserva: no lo quiere o no le toca nada (si cambia, la siguiente
        // pasada del mes lo recoge).
        if (reason && reason !== 'blocked' && reason !== 'duplicate') {
          count(reason);
          continue;
        }
        // Reserva del usuario para este mes: solo una réplica lo envía. La
        // dirección bloqueada o repetida también se reserva, para que «Enviar
        // el resumen ahora» no lo vuelva a intentar.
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
        if (reason) {
          result.skipped += 1;
          continue;
        }
        sentTo.add(email);
        try {
          await this.emailQueue.add(
            JOB_EMAIL_SEND,
            this.render({ mode: 'user', user: u }, mine, window.label),
            // El id del trabajo enlaza cada correo del historial con su envío.
            result.runId ? { jobId: `${jobPrefix(result.runId)}${u.id}` } : undefined,
          );
          result.sent += 1;
        } catch (err) {
          // Sin encolar: se libera la reserva para el siguiente intento.
          sentTo.delete(email);
          result.failed += 1;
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
    }
  }

  /**
   * A quién llegaría ahora el resumen de un mes y quién queda fuera (y por
   * qué), sin enviar nada. Las mismas reglas que el envío.
   */
  async audience(
    month?: string,
    now = new Date(),
    listLimit = AUDIENCE_LIST_LIMIT,
  ): Promise<ProductUpdatesDigestAudienceDto> {
    const window = this.resolveMonth(month, now);
    const updates = await this.monthUpdates(window, now);
    const dto: ProductUpdatesDigestAudienceDto = {
      month: window.key,
      monthLabel: window.label,
      updates: updates.length,
      willReceive: 0,
      alreadySent: 0,
      excluded: {},
      excludedRows: [],
      excludedTotal: 0,
      listLimit,
    };
    const exclude = (
      reason: ProductUpdatesDigestReason,
      row: Omit<ProductUpdatesDigestExcludedRowDto, 'reason'>,
    ) => {
      dto.excluded[reason] = (dto.excluded[reason] ?? 0) + 1;
      dto.excludedTotal += 1;
      if (dto.excludedRows.length < listLimit) dto.excludedRows.push({ ...row, reason });
    };
    const rowOf = (u: {
      id: string;
      email: string;
      fullName: string;
      tenantId: string;
      tenant: { name: string };
    }) => ({
      userId: u.id,
      email: u.email,
      fullName: u.fullName,
      tenantId: u.tenantId,
      tenantName: u.tenant.name,
    });

    if (updates.length > 0) {
      // Primero quien ya lo tiene: su email cuenta como recibido para el resto.
      const sentTo = await this.alreadySentEmails(window.key);
      for await (const { users, blocked, optedOut } of this.batches(window, {
        pendingOnly: false,
        batchSize: BATCH,
      })) {
        for (const u of users) {
          const already = u.productUpdatesDigestMonth === window.key;
          const { reason, email } = this.classify(u, updates, window.key, {
            blocked,
            optedOut,
            // Su propio envío no lo convierte en «repetido».
            sentTo: already ? new Set() : sentTo,
          });
          if (reason === 'already_sent') {
            dto.alreadySent += 1;
            continue;
          }
          if (reason) {
            exclude(reason, rowOf(u));
            continue;
          }
          sentTo.add(email);
          dto.willReceive += 1;
        }
      }
    }

    // Quien ni siquiera se recorre: sin activar, la demo y negocios parados.
    const base = { isActive: true } as const;
    const select = {
      id: true,
      email: true,
      fullName: true,
      tenantId: true,
      tenant: { select: { name: true } },
    } as const;
    const outside: Array<[ProductUpdatesDigestReason, Prisma.UserWhereInput]> = [
      [
        'unverified',
        {
          ...base,
          emailVerifiedAt: null,
          tenant: {
            deletedAt: null,
            status: { in: ['active', 'trial'] },
            NOT: { tags: { has: DEMO_TENANT_TAG } },
          },
        },
      ],
      ['demo', { ...base, tenant: { deletedAt: null, tags: { has: DEMO_TENANT_TAG } } }],
      [
        'tenant_not_live',
        {
          ...base,
          tenant: {
            deletedAt: null,
            status: { notIn: ['active', 'trial'] },
            NOT: { tags: { has: DEMO_TENANT_TAG } },
          },
        },
      ],
    ];
    for (const [reason, where] of outside) {
      const total = await this.admin.user.count({ where });
      if (total === 0) continue;
      dto.excluded[reason] = total;
      dto.excludedTotal += total;
      const room = listLimit - dto.excludedRows.length;
      if (room <= 0) continue;
      const rows = await this.admin.user.findMany({
        where,
        select,
        orderBy: { email: 'asc' },
        take: room,
      });
      dto.excludedRows.push(...rows.map((u) => ({ ...rowOf(u), reason })));
    }
    return dto;
  }

  /**
   * CSV de quién queda fuera del resumen de un mes, **completo** (la pantalla
   * enseña como mucho 1.000): email, nombre, negocio y motivo.
   */
  async audienceCsv(month?: string, now = new Date()): Promise<string> {
    const dto = await this.audience(month, now, AUDIENCE_CSV_MAX);
    const header = ['Email', 'Nombre', 'Negocio', 'Motivo'];
    const lines = dto.excludedRows.map((r) =>
      [
        csvCell(r.email),
        csvCell(r.fullName),
        csvCell(r.tenantName),
        csvCell(PRODUCT_UPDATES_DIGEST_REASON_LABELS[r.reason]),
      ].join(';'),
    );
    return `${CSV_BOM}${[header.join(';'), ...lines].join('\r\n')}\r\n`;
  }

  /** El correo del resumen de un mes con todas sus novedades (sin enviar). */
  async preview(
    superAdminId: string,
    month?: string,
    now = new Date(),
  ): Promise<ProductUpdatesDigestPreviewDto> {
    const window = this.resolveMonth(month, now);
    const [updates, admin] = await Promise.all([
      this.monthUpdates(window, now),
      this.superAdmin(superAdminId),
    ]);
    const mail = this.render(
      { mode: 'preview', to: admin.email, fullName: admin.fullName },
      updates,
      window.label,
    );
    return {
      month: window.key,
      monthLabel: window.label,
      updates: updates.map((u) => ({
        id: u.id,
        title: u.title,
        category: u.category as ProductUpdateCategory,
        targetPlans: u.targetPlans,
        targetRoles: u.targetRoles as UserRole[],
      })),
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    };
  }

  /** «Enviarme una prueba»: el resumen de un mes, con todas sus novedades, al super admin. */
  async sendTest(
    superAdminId: string,
    month?: string,
    now = new Date(),
  ): Promise<ProductUpdatesDigestTestResultDto> {
    const window = this.resolveMonth(month, now);
    const [updates, admin] = await Promise.all([
      this.monthUpdates(window, now),
      this.superAdmin(superAdminId),
    ]);
    if (updates.length === 0) {
      throw new BadRequestException({
        code: 'no_updates',
        message: `No hay novedades publicadas en ${window.label}: no hay nada que enviar.`,
      });
    }
    await this.emailQueue.add(
      JOB_EMAIL_SEND,
      this.render(
        { mode: 'test', to: admin.email, fullName: admin.fullName },
        updates,
        window.label,
      ),
    );
    return {
      to: admin.email,
      month: window.key,
      monthLabel: window.label,
      updates: updates.length,
    };
  }

  private async superAdmin(id: string): Promise<{ email: string; fullName: string }> {
    const admin = await this.admin.superAdmin.findUnique({
      where: { id },
      select: { email: true, fullName: true },
    });
    if (!admin) throw new NotFoundException({ code: 'super_admin_not_found' });
    return admin;
  }

  /**
   * Situación del resumen del mes anterior (el que toca enviar) y el historial
   * de envíos con lo que dicen después los avisos de entrega.
   */
  async overview(now = new Date()): Promise<ProductUpdatesDigestOverviewDto> {
    const window = previousMonthWindow(now);
    const [updates, done, runs] = await Promise.all([
      this.admin.productUpdate.count({
        where: { publishedAt: { gte: window.start, lt: window.end, lte: now } },
      }),
      this.admin.cronRun.findFirst({ where: { name: `${DIGEST_DONE_PREFIX}${window.key}` } }),
      this.admin.productUpdateDigestRun.findMany({
        orderBy: { startedAt: 'desc' },
        take: RUNS_LIMIT,
      }),
    ]);
    const failedThisMonth = runs.some((r) => r.month === window.key && r.status === 'failed');
    const schedule = digestSchedule(now, { done: !!done, failedThisMonth });
    return {
      month: window.key,
      monthLabel: window.label,
      updates,
      state: schedule.state,
      nextAutoRunAt: schedule.nextAutoRunAt.toISOString(),
      runs: await this.runDtos(runs),
    };
  }

  private async runDtos(
    runs: Array<{
      id: string;
      month: string;
      trigger: string;
      superAdminId: string | null;
      status: string;
      updates: number;
      recipients: number;
      sent: number;
      failed: number;
      skipped: number;
      excluded: unknown;
      error: string | null;
      startedAt: Date;
      finishedAt: Date | null;
    }>,
  ): Promise<ProductUpdatesDigestRunDto[]> {
    if (runs.length === 0) return [];
    const adminIds = [...new Set(runs.map((r) => r.superAdminId).filter((x): x is string => !!x))];
    const admins = adminIds.length
      ? await this.admin.superAdmin.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, fullName: true },
        })
      : [];
    const names = new Map(admins.map((a) => [a.id, a.fullName]));
    const delivery = await Promise.all(runs.map((r) => this.deliveryOf(r.id)));
    return runs.map((r, i) => ({
      id: r.id,
      month: r.month,
      monthLabel: isProductUpdatesDigestMonth(r.month) ? monthWindow(r.month).label : r.month,
      trigger: r.trigger === 'auto' ? 'auto' : 'manual',
      superAdminName: r.superAdminId ? (names.get(r.superAdminId) ?? null) : null,
      status: r.status === 'done' || r.status === 'failed' ? r.status : 'running',
      updates: r.updates,
      recipients: r.recipients,
      sent: r.sent,
      failed: r.failed,
      skipped: r.skipped,
      excluded:
        r.excluded && typeof r.excluded === 'object'
          ? (r.excluded as Partial<Record<ProductUpdatesDigestReason, number>>)
          : {},
      error: r.error,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      delivery: delivery[i]!,
    }));
  }

  /** Entregados, rebotes, fallos y quejas de los correos de un envío (Correos enviados). */
  private async deliveryOf(runId: string): Promise<ProductUpdatesDigestRunDto['delivery']> {
    const where: Prisma.PlatformEmailLogWhereInput = {
      jobKey: literalStartsWith(`email:${jobPrefix(runId)}`),
    };
    const [byStatus, complained] = await Promise.all([
      this.admin.platformEmailLog.groupBy({ by: ['status'], where, _count: { _all: true } }),
      this.admin.platformEmailLog.count({ where: { ...where, complainedAt: { not: null } } }),
    ]);
    const n = (status: string) => byStatus.find((s) => s.status === status)?._count._all ?? 0;
    return {
      delivered: n('delivered'),
      bounced: n('bounced'),
      failed: n('failed') + n('suppressed'),
      complained,
    };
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

  private render(target: RenderTarget, updates: DigestUpdate[], monthLabel: string) {
    const real = target.mode === 'user';
    const fullName = real ? target.user.fullName : target.fullName;
    const updatesUrl = `${this.webBaseUrl}/updates`;
    const token = real ? this.unsubscribeToken(target.user.id) : null;
    const unsubscribeUrl = token
      ? `${this.webBaseUrl}/baja-novedades/${encodeURIComponent(token)}`
      : '#';
    const oneClick = token
      ? `${this.apiBaseUrl}/v1/public/product-updates-digest/unsubscribe/${encodeURIComponent(token)}`
      : null;
    const shown = updates.slice(0, MAX_ITEMS);
    const more = updates.length - shown.length;
    const firstName = fullName.trim().split(/\s+/)[0] ?? '';
    const greeting = firstName ? `Hola, ${firstName}:` : 'Hola:';
    const intro = `Esto es lo que añadimos y mejoramos en TrasterOS en ${monthLabel}.`;
    // Cada título lleva a su novedad (`/updates?n=…`); `from=correo` mide quién llega desde aquí.
    const itemUrl = (id: string) => `${this.webBaseUrl}${productUpdateHref(id, 'correo')}`;
    const items = shown
      .map((up) => {
        const kind =
          PRODUCT_UPDATE_CATEGORY_LABELS[up.category as ProductUpdateCategory] ?? up.category;
        return `<tr><td style="padding:12px 0;border-bottom:1px solid #e2e8f0">
<p style="margin:0 0 4px;font-size:12px;color:#64748b">${esc(kind)}</p>
<p style="margin:0 0 4px;font-weight:600"><a href="${esc(itemUrl(up.id))}" style="color:#0f172a;text-decoration:underline">${esc(up.title)}</a></p>
<p style="margin:0;color:#475569">${esc(excerpt(up.body))}</p></td></tr>`;
      })
      .join('');
    const testNote =
      target.mode !== 'test'
        ? ''
        : `<p style="margin:0 0 16px;padding:8px 12px;border-radius:6px;background:#fef3c7;color:#92400e;font-size:13px">Prueba: lleva todas las novedades del mes (cada usuario recibe solo las de su plan y su rol) y el enlace de baja no funciona.</p>`;
    const html = platformEmailShell(
      `${testNote}<p style="margin:0 0 12px">${esc(greeting)}</p>
<p style="margin:0 0 16px">${esc(intro)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table>
${more > 0 ? `<p style="margin:12px 0 0;color:#475569">Y ${more} más.</p>` : ''}
<p style="margin:24px 0 0"><a href="${esc(updatesUrl)}" style="display:inline-block;background:#2563EB;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Ver todas las novedades</a></p>`,
      `Recibes este resumen una vez al mes porque usas TrasterOS. <a href="${esc(unsubscribeUrl)}" style="color:#64748b">Darme de baja de las novedades y ofertas</a> (también en tu perfil, en Avisos).<br>`,
    );
    const text = [
      ...(target.mode === 'test'
        ? ['[Prueba: todas las novedades del mes; el enlace de baja no funciona]', '']
        : []),
      greeting,
      '',
      intro,
      '',
      ...shown.map(
        (up) =>
          `- ${up.title} (${PRODUCT_UPDATE_CATEGORY_LABELS[up.category as ProductUpdateCategory] ?? up.category}): ${excerpt(up.body)}\n  ${itemUrl(up.id)}`,
      ),
      ...(more > 0 ? [`Y ${more} más.`] : []),
      '',
      `Ver todas las novedades: ${updatesUrl}`,
      '',
      '—',
      `Darme de baja de las novedades y ofertas: ${unsubscribeUrl}`,
    ].join('\n');
    const subject = `${target.mode === 'test' ? '[Prueba] ' : ''}Novedades de TrasterOS en ${monthLabel}`;
    return {
      to: real ? target.user.email : target.to,
      kind: 'product_updates_digest' as const,
      // El tenant del usuario (no se adivina por la dirección: puede estar en
      // varios); la prueba no es de ningún tenant.
      aboutTenantId: real ? target.user.tenantId : null,
      subject,
      html,
      text,
      ...(oneClick
        ? {
            headers: {
              'List-Unsubscribe': `<${oneClick}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          }
        : {}),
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
