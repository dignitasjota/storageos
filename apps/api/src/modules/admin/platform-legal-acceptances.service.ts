import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEMO_TENANT_TAG,
  LEGAL_ACCEPTANCE_STATUS_LABELS,
  LEGAL_REMINDER_COOLDOWN_DAYS,
  legalCoherenceIssues,
  renderAdminEmail,
  type LegalAcceptanceRowDto,
  type LegalAcceptancesDto,
  type LegalCoherenceIssueDto,
  type LegalReminderResultDto,
  type LegalSlug,
  type RemindLegalAcceptanceInput,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { CSV_BOM, csvLineCell } from '../../common/csv';
import { publishedLegalDocument } from '../../common/platform-legal';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AdminSegmentService } from './admin-segment.service';
import { claimAlert } from './alert-state';

import type { Env } from '../../config/env.schema';
import type { EmailSendJobData } from '../email/email-send.processor';

const REMINDER_KIND = 'legal_reminder';
const COOLDOWN_MINUTES = LEGAL_REMINDER_COOLDOWN_DAYS * 24 * 60;
const reminderKey = (versionId: string, tenantId: string) => `${versionId}:${tenantId}`;

/**
 * Quién ha aceptado cada cambio de los textos legales, recordatorios a quien
 * falta y avisos de coherencia entre lo que está activo y lo que dicen los
 * textos. La demo y las cuentas de baja no cuentan.
 */
@Injectable()
export class PlatformLegalAcceptancesService {
  private readonly webBase: string;
  private readonly platformAiKeyInEnv: boolean;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly segments: AdminSegmentService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    config: ConfigService<Env, true>,
  ) {
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.platformAiKeyInEnv =
      config.get('AI_PROVIDER', { infer: true }) === 'anthropic' &&
      !!config.get('ANTHROPIC_API_KEY', { infer: true });
  }

  async acceptances(slug: LegalSlug, versionId: string): Promise<LegalAcceptancesDto> {
    const version = await this.findVersion(slug, versionId);
    const newerRequest = await this.admin.platformLegalVersion.count({
      where: {
        slug,
        notifyTenants: true,
        withdrawnAt: null,
        createdAt: { gt: version.createdAt },
      },
    });
    const requested = version.notifyTenants && !version.withdrawnAt && newerRequest === 0;

    const [tenants, accepted] = await Promise.all([
      this.admin.tenant.findMany({
        where: {
          deletedAt: null,
          status: { not: 'cancelled' },
          NOT: { tags: { has: DEMO_TENANT_TAG } },
        },
        select: { id: true, name: true, slug: true, createdAt: true },
        orderBy: { name: 'asc' },
      }),
      // Esta versión y las posteriores del mismo documento.
      this.admin.platformLegalAcceptance.findMany({
        where: { version: { slug, createdAt: { gte: version.createdAt } } },
        select: {
          tenantId: true,
          versionId: true,
          acceptedAt: true,
          user: { select: { fullName: true, email: true } },
        },
        orderBy: { acceptedAt: 'asc' },
      }),
    ]);
    const byTenant = new Map<string, (typeof accepted)[number]>();
    for (const a of accepted) {
      // La de esta versión manda sobre una posterior.
      if (!byTenant.has(a.tenantId) || a.versionId === versionId) byTenant.set(a.tenantId, a);
    }

    // Solo se le pide a quien ya existía al publicarla (el resto aceptó al registrarse).
    const asked = version.notifyTenants && !version.withdrawnAt;
    const missing = asked
      ? tenants.filter((t) => !byTenant.has(t.id) && t.createdAt < version.createdAt)
      : [];
    const [recipients, reminders] = await Promise.all([
      this.recipientsByTenant(missing.map((t) => t.id)),
      this.admin.securityAlertState.findMany({
        where: {
          kind: REMINDER_KIND,
          identifier: { in: missing.map((t) => reminderKey(versionId, t.id)) },
        },
      }),
    ]);
    const remindedAt = new Map(reminders.map((r) => [r.identifier, r.lastSentAt]));
    const pendingIds = new Set(missing.map((t) => t.id));

    const rows: LegalAcceptanceRowDto[] = [];
    for (const t of tenants) {
      const a = byTenant.get(t.id);
      if (!a && !pendingIds.has(t.id)) continue;
      const last = a ? undefined : remindedAt.get(reminderKey(versionId, t.id));
      const until = last ? new Date(last.getTime() + COOLDOWN_MINUTES * 60_000) : null;
      rows.push({
        tenantId: t.id,
        tenantName: t.name,
        tenantSlug: t.slug,
        status: !a ? 'pending' : a.versionId === versionId ? 'accepted' : 'later',
        acceptedAt: a?.acceptedAt.toISOString() ?? null,
        acceptedBy: a?.user ? `${a.user.fullName} (${a.user.email})` : null,
        recipients: a ? 0 : (recipients.get(t.id)?.length ?? 0),
        lastReminderAt: last?.toISOString() ?? null,
        remindableFrom: until && until > new Date() ? until.toISOString() : null,
      });
    }
    // Primero quien falta.
    rows.sort((x, y) => Number(y.status === 'pending') - Number(x.status === 'pending'));
    const pending = rows.filter((r) => r.status === 'pending').length;
    return {
      versionId,
      slug,
      title: version.title,
      createdAt: version.createdAt.toISOString(),
      requested,
      accepted: rows.length - pending,
      pending,
      rows,
    };
  }

  /** Recuerda por correo a quien falta, como mucho una vez cada 7 días por negocio. */
  async remind(
    slug: LegalSlug,
    versionId: string,
    input: RemindLegalAcceptanceInput,
  ): Promise<LegalReminderResultDto> {
    const data = await this.acceptances(slug, versionId);
    if (!data.requested) {
      throw new ConflictException({
        code: 'legal_version_not_requested',
        message: 'Ya no se pide aceptar esta versión: se retiró o hay una posterior.',
      });
    }
    const wanted = input.tenantIds ? new Set(input.tenantIds) : null;
    const targets = data.rows.filter(
      (r) => r.status === 'pending' && (!wanted || wanted.has(r.tenantId)),
    );
    const recipients = await this.recipientsByTenant(targets.map((t) => t.tenantId));
    const url = `${this.webBase}/legal/version/${versionId}`;
    const mail = renderAdminEmail(
      [
        `Hola, todavía falta aceptar **${data.title}** de TrasterOS.`,
        `Puedes leer el texto completo aquí: [${url}](${url})`,
        'Para aceptarlo, entra en tu panel con el usuario propietario y pulsa «Leer y aceptar» en el aviso de arriba. Si tienes cualquier duda, responde a este correo.',
      ].join('\n\n'),
    );

    const result: LegalReminderResultDto = { tenants: 0, emails: 0, skipped: [] };
    for (const t of targets) {
      const to = recipients.get(t.tenantId) ?? [];
      const skip = (reason: 'recently_reminded' | 'no_recipient') =>
        result.skipped.push({ tenantId: t.tenantId, tenantName: t.tenantName, reason });
      if (to.length === 0) {
        skip('no_recipient');
        continue;
      }
      // Se reserva antes de enviar: dos pulsaciones no mandan dos correos.
      const key = reminderKey(versionId, t.tenantId);
      if (!(await claimAlert(this.admin, REMINDER_KIND, key, COOLDOWN_MINUTES))) {
        skip('recently_reminded');
        continue;
      }
      try {
        await this.emailQueue.addBulk(
          to.map((email) => ({
            name: JOB_EMAIL_SEND,
            data: {
              to: email,
              kind: 'admin_message',
              aboutTenantId: t.tenantId,
              subject: `Recordatorio: falta aceptar ${data.title}`,
              html: mail.html,
              text: mail.text,
            } satisfies EmailSendJobData,
          })),
        );
      } catch (err) {
        await this.admin.securityAlertState.deleteMany({
          where: { kind: REMINDER_KIND, identifier: key },
        });
        throw err;
      }
      result.tenants += 1;
      result.emails += to.length;
    }
    return result;
  }

  async exportCsv(slug: LegalSlug, versionId: string): Promise<string> {
    const data = await this.acceptances(slug, versionId);
    const day = (iso: string | null) =>
      iso
        ? new Intl.DateTimeFormat('es-ES', {
            dateStyle: 'short',
            timeStyle: 'short',
            timeZone: 'Europe/Madrid',
          }).format(new Date(iso))
        : '';
    const lines = [
      ['Negocio', 'Identificador', 'Estado', 'Aceptada el', 'Aceptada por', 'Último recordatorio'],
      ...data.rows.map((r) => [
        r.tenantName,
        r.tenantSlug,
        LEGAL_ACCEPTANCE_STATUS_LABELS[r.status],
        day(r.acceptedAt),
        r.acceptedBy ?? '',
        day(r.lastReminderAt),
      ]),
    ];
    return CSV_BOM + lines.map((l) => l.map(csvLineCell).join(';')).join('\r\n');
  }

  /** Servicios en marcha que la privacidad o las cookies vigentes no nombran. */
  async coherence(): Promise<LegalCoherenceIssueDto[]> {
    const [website, whatsapp, telegram, ai, whatsappAi, privacy, cookies] = await Promise.all([
      this.admin.platformWebsite.findFirst({ select: { seo: true } }),
      this.admin.tenantWhatsappSettings.count({
        where: { enabled: true, tenant: { deletedAt: null } },
      }),
      this.admin.platformTelegramSettings.count({ where: { botTokenEncrypted: { not: null } } }),
      this.admin.platformAiSettings.findFirst({ select: { apiKeyEncrypted: true } }),
      this.admin.platformWhatsappAiSettings.count({
        where: { enabled: true, apiKeyEncrypted: { not: null } },
      }),
      publishedLegalDocument(this.admin, 'privacy'),
      publishedLegalDocument(this.admin, 'cookies'),
    ]);
    const seo = website?.seo as { ga4MeasurementId?: unknown } | null | undefined;
    return legalCoherenceIssues(
      {
        analytics: typeof seo?.ga4MeasurementId === 'string' && seo.ga4MeasurementId !== '',
        whatsapp: whatsapp > 0,
        telegram: telegram > 0,
        ai: this.platformAiKeyInEnv || !!ai?.apiKeyEncrypted || whatsappAi > 0,
      },
      { privacy: privacy.content, cookies: cookies.content },
    );
  }

  /** Propietarios a los que se puede escribir (sin cuentas sin activar). */
  private async recipientsByTenant(tenantIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (tenantIds.length === 0) return out;
    const tenants = await this.segments.tenantsFor({ audience: 'all', tenantIds });
    for (const r of await this.segments.recipientsFor(tenants, false)) {
      out.set(r.tenantId, [...(out.get(r.tenantId) ?? []), r.email]);
    }
    return out;
  }

  private async findVersion(slug: LegalSlug, id: string) {
    const version = await this.admin.platformLegalVersion.findFirst({ where: { id, slug } });
    if (!version) {
      throw new NotFoundException({ code: 'version_not_found', message: 'Versión no encontrada' });
    }
    return version;
  }
}
