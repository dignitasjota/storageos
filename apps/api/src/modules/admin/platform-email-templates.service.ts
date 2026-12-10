import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  escapeMarkdownText,
  fillLifecycleTemplate,
  LIFECYCLE_EMAIL_CODES,
  LIFECYCLE_EMAIL_DEFAULTS,
  LIFECYCLE_EMAIL_SAMPLE,
  LIFECYCLE_MAP,
  lifecycleBrokenLinks,
  lifecycleUnknownVariables,
  renderAdminEmail,
  type LifecycleEmailCode,
  type LifecycleEmailPreviewDto,
  type LifecycleEmailVersionDto,
  type LifecycleMapDto,
  type LifecycleEmailTemplateDto,
  type PreviewLifecycleEmailInput,
  type UpdateLifecycleEmailInput,
} from '@storageos/shared';

import { literalStartsWith } from '../../common/insensitive-match';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { SuperAdminAuditService } from './super-admin-audit.service';

/** Quién y desde dónde cambia un texto (para el registro de acciones). */
export interface TemplateActor {
  superAdminId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * Variables con texto que viene del tenant: se escapan como texto para que un
 * nombre de empresa no se interprete como Markdown ni como enlace.
 */
const EMAIL_KIND = {
  welcome: 'welcome',
  trial_ending: 'trial_ending',
  trial_ended: 'trial_ending',
  free_plan_notice: 'plan_notice',
  free_plan_ended: 'plan_notice',
} as const;

const TENANT_TEXT_VARS = ['empresa', 'plan', 'identificador'];

/**
 * Textos de los correos automáticos a los tenants (bienvenida, fin de la
 * prueba, plan gratuito). Sin texto propio se usa el de serie.
 */
@Injectable()
export class PlatformEmailTemplatesService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: SuperAdminAuditService,
    private readonly email: EmailService,
  ) {}

  async list(): Promise<LifecycleEmailTemplateDto[]> {
    const rows = await this.admin.platformEmailTemplate.findMany();
    const byCode = new Map(rows.map((r) => [r.code, r]));
    return LIFECYCLE_EMAIL_CODES.map((code) => {
      const def = LIFECYCLE_EMAIL_DEFAULTS[code];
      const row = byCode.get(code);
      return {
        code,
        label: def.label,
        description: def.description,
        subject: row?.subject ?? def.subject,
        body: row?.body ?? def.body,
        custom: !!row,
        variables: def.variables,
        defaultSubject: def.subject,
        defaultBody: def.body,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      };
    });
  }

  async update(
    code: string,
    input: UpdateLifecycleEmailInput,
    actor?: TemplateActor,
    reason: 'update' | 'restore' = 'update',
  ): Promise<LifecycleEmailTemplateDto[]> {
    const c = this.parse(code);
    // Una variable mal escrita saldría con las llaves en el correo del tenant.
    const unknown = [
      ...new Set([
        ...lifecycleUnknownVariables(c, input.subject),
        ...lifecycleUnknownVariables(c, input.body),
      ]),
    ];
    if (unknown.length > 0) {
      throw new BadRequestException({
        code: 'unknown_variables',
        message: `Este correo no admite: ${unknown.map((u) => `{${u}}`).join(', ')}. Usa solo las variables de la lista.`,
        details: { unknown },
      });
    }
    // Un enlace roto llegaría roto al tenant (y no se puede rectificar un correo enviado).
    const broken = [
      ...new Set([...lifecycleBrokenLinks(input.subject), ...lifecycleBrokenLinks(input.body)]),
    ];
    if (broken.length > 0) {
      throw new BadRequestException({
        code: 'broken_links',
        message: `Estos enlaces no funcionarían: ${broken.map((b) => b || '(vacío)').join(', ')}. Deben empezar por https:// (o ser una variable como {enlace_pago}).`,
        details: { broken },
      });
    }
    const previous = await this.admin.platformEmailTemplate.findUnique({ where: { code: c } });
    await this.admin.platformEmailTemplate.upsert({
      where: { code: c },
      create: { code: c, subject: input.subject, body: input.body },
      update: { subject: input.subject, body: input.body },
    });
    if (previous && (previous.subject !== input.subject || previous.body !== input.body)) {
      await this.saveVersion(c, previous, reason, actor);
    }
    await this.record('admin.email_template.updated', c, actor, {
      code: c,
      // El texto anterior (o el de serie) queda para poder recuperarlo.
      previous: previous
        ? { subject: previous.subject, body: previous.body, custom: true }
        : {
            subject: LIFECYCLE_EMAIL_DEFAULTS[c].subject,
            body: LIFECYCLE_EMAIL_DEFAULTS[c].body,
            custom: false,
          },
      next: { subject: input.subject, body: input.body },
    });
    return this.list();
  }

  /** Vuelve al texto de serie. */
  async reset(code: string, actor?: TemplateActor): Promise<LifecycleEmailTemplateDto[]> {
    const c = this.parse(code);
    const previous = await this.admin.platformEmailTemplate.findUnique({ where: { code: c } });
    await this.admin.platformEmailTemplate.deleteMany({ where: { code: c } });
    if (previous) await this.saveVersion(c, previous, 'reset', actor);
    await this.record('admin.email_template.reset', c, actor, {
      code: c,
      previous: previous ? { subject: previous.subject, body: previous.body } : null,
    });
    return this.list();
  }

  /**
   * El correo tal como saldría: el mismo relleno y el mismo render que el
   * envío, con valores de ejemplo SOLO de las variables que ese correo admite
   * (el resto se queda con sus llaves, igual que al enviar). Con los datos de
   * un tenant real (`tenant`), los suyos.
   */
  preview(
    code: string,
    input: PreviewLifecycleEmailInput,
    tenant?: { name: string; vars: Record<string, string> } | null,
  ): LifecycleEmailPreviewDto {
    const c = this.parse(code);
    const allowed = LIFECYCLE_EMAIL_DEFAULTS[c].variables.map((v) => v.key.slice(1, -1));
    const vars: Record<string, string> = {};
    for (const k of allowed) {
      const value = tenant?.vars[k] ?? LIFECYCLE_EMAIL_SAMPLE[k];
      if (value !== undefined) vars[k] = this.safeValue(k, value);
    }
    return {
      subject: fillLifecycleTemplate(input.subject, vars),
      html: renderAdminEmail(fillLifecycleTemplate(input.body, vars)).html,
      unknownVariables: [
        ...new Set([
          ...lifecycleUnknownVariables(c, input.subject),
          ...lifecycleUnknownVariables(c, input.body),
        ]),
      ],
      brokenLinks: [
        ...new Set([...lifecycleBrokenLinks(input.subject), ...lifecycleBrokenLinks(input.body)]),
      ],
      tenantName: tenant?.name ?? null,
    };
  }

  /**
   * «Enviarme una prueba»: el correo tal como saldría, solo a quien lo pide y
   * con «[Prueba]» en el asunto. Nunca llega a un tenant.
   */
  async sendTest(
    code: string,
    input: PreviewLifecycleEmailInput,
    actor: TemplateActor,
    tenant?: { name: string; vars: Record<string, string> } | null,
  ): Promise<{ to: string }> {
    const c = this.parse(code);
    const me = actor.superAdminId
      ? await this.admin.superAdmin.findUnique({
          where: { id: actor.superAdminId },
          select: { email: true },
        })
      : null;
    if (!me) {
      throw new NotFoundException({
        code: 'super_admin_not_found',
        message: 'No se encuentra tu cuenta',
      });
    }
    const p = this.preview(c, input, tenant);
    const body = this.renderBody(c, input.body, tenant);
    const res = await this.email.sendRendered({
      to: me.email,
      kind: EMAIL_KIND[c],
      subject: `[Prueba] ${p.subject}`,
      ...body,
      aboutTenantId: null,
    });
    if (res.suppressed) {
      throw new ConflictException({
        code: 'test_address_blocked',
        message: `Tu dirección está bloqueada para los envíos (${res.suppressed}). Revísala en «Correos enviados».`,
      });
    }
    return { to: me.email };
  }

  private renderBody(
    c: LifecycleEmailCode,
    body: string,
    tenant?: { vars: Record<string, string> } | null,
  ): { html: string; text: string } {
    const allowed = LIFECYCLE_EMAIL_DEFAULTS[c].variables.map((v) => v.key.slice(1, -1));
    const vars: Record<string, string> = {};
    for (const k of allowed) {
      const value = tenant?.vars[k] ?? LIFECYCLE_EMAIL_SAMPLE[k];
      if (value !== undefined) vars[k] = this.safeValue(k, value);
    }
    return renderAdminEmail(fillLifecycleTemplate(body, vars));
  }

  /** Versiones anteriores del texto de un correo (las 20 últimas). */
  async versions(code: string): Promise<LifecycleEmailVersionDto[]> {
    const c = this.parse(code);
    const rows = await this.admin.platformEmailTemplateVersion.findMany({
      where: { code: c },
      orderBy: { replacedAt: 'desc' },
      take: 20,
    });
    const ids = [...new Set(rows.map((r) => r.superAdminId).filter((x): x is string => !!x))];
    const admins = ids.length
      ? await this.admin.superAdmin.findMany({
          where: { id: { in: ids } },
          select: { id: true, fullName: true },
        })
      : [];
    const names = new Map(admins.map((a) => [a.id, a.fullName]));
    return rows.map((r) => ({
      id: r.id,
      subject: r.subject,
      body: r.body,
      replacedAt: r.replacedAt.toISOString(),
      reason: r.reason,
      adminName: r.superAdminId ? (names.get(r.superAdminId) ?? null) : null,
    }));
  }

  /** Vuelve a un texto anterior (el actual pasa a ser otra versión). */
  async restore(
    code: string,
    versionId: string,
    actor?: TemplateActor,
  ): Promise<LifecycleEmailTemplateDto[]> {
    const c = this.parse(code);
    const v = await this.admin.platformEmailTemplateVersion.findFirst({
      where: { id: versionId, code: c },
    });
    if (!v) {
      throw new NotFoundException({ code: 'version_not_found', message: 'Esa versión no existe' });
    }
    return this.update(c, { subject: v.subject, body: v.body }, actor, 'restore');
  }

  /**
   * Mapa de lo que la plataforma manda sola a los tenants, con el estado real de
   * cada interruptor y cuándo salió por última vez.
   */
  async map(): Promise<LifecycleMapDto> {
    const s = await this.admin.platformAlertSettings.findFirst();
    const flags: Record<string, boolean> = {
      sendWelcome: s?.sendWelcome ?? true,
      sendActivation: s?.sendActivation ?? true,
      sendTrialReminders: s?.sendTrialReminders ?? true,
      sendTrialEnded: s?.sendTrialEnded ?? true,
      sendFreePlan: s?.sendFreePlan ?? true,
      sendSuspension: s?.sendSuspension ?? true,
      sendUnverified: s?.sendUnverified ?? true,
      sendExtraTrial: s?.sendExtraTrial ?? true,
    };
    const lifecycleEnabled = s?.lifecycleEnabled ?? false;
    const since = new Date(Date.now() - 30 * 86_400_000);
    const entries = await Promise.all(
      LIFECYCLE_MAP.map(async (def) => {
        let last: Date | null = null;
        let count = 0;
        if (def.lifecycleTypes) {
          const or = def.lifecycleTypes.map((t) => ({ type: literalStartsWith(t) }));
          const [row, n] = await Promise.all([
            this.admin.tenantLifecycleEmail.findFirst({
              where: { OR: or },
              orderBy: { sentAt: 'desc' },
              select: { sentAt: true },
            }),
            this.admin.tenantLifecycleEmail.count({ where: { OR: or, sentAt: { gte: since } } }),
          ]);
          last = row?.sentAt ?? null;
          count = n;
        } else if (def.kinds) {
          const where = { kind: { in: def.kinds }, tenantId: { not: null } };
          const [row, n] = await Promise.all([
            this.admin.platformEmailLog.findFirst({
              where,
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            }),
            this.admin.platformEmailLog.count({ where: { ...where, createdAt: { gte: since } } }),
          ]);
          last = row?.createdAt ?? null;
          count = n;
        }
        return {
          ...def,
          enabled: def.switchKey ? lifecycleEnabled && (flags[def.switchKey] ?? true) : null,
          lastSentAt: last?.toISOString() ?? null,
          sent30d: count,
        };
      }),
    );
    return { lifecycleEnabled, entries };
  }

  private async saveVersion(
    code: LifecycleEmailCode,
    previous: { subject: string; body: string },
    reason: string,
    actor?: TemplateActor,
  ): Promise<void> {
    await this.admin.platformEmailTemplateVersion.create({
      data: {
        code,
        subject: previous.subject,
        body: previous.body,
        reason,
        superAdminId: actor?.superAdminId ?? null,
      },
    });
  }

  /** Asunto, HTML y texto de un correo automático con sus variables. */
  async render(
    code: LifecycleEmailCode,
    vars: Record<string, string>,
  ): Promise<{ subject: string; html: string; text: string }> {
    const row = await this.admin.platformEmailTemplate.findUnique({ where: { code } });
    const def = LIFECYCLE_EMAIL_DEFAULTS[code];
    const safe: Record<string, string> = {};
    for (const [k, v] of Object.entries(vars)) safe[k] = this.safeValue(k, v);
    const subject = fillLifecycleTemplate(row?.subject ?? def.subject, vars);
    const body = fillLifecycleTemplate(row?.body ?? def.body, safe);
    return { subject, ...renderAdminEmail(body) };
  }

  private safeValue(key: string, value: string): string {
    return TENANT_TEXT_VARS.includes(key) ? escapeMarkdownText(value) : value;
  }

  private async record(
    action: string,
    code: string,
    actor: TemplateActor | undefined,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      superAdminId: actor?.superAdminId ?? null,
      action,
      targetType: 'email_template',
      changes: { ...changes, label: LIFECYCLE_EMAIL_DEFAULTS[code as LifecycleEmailCode].label },
      ipAddress: actor?.ipAddress ?? null,
      userAgent: actor?.userAgent ?? null,
    });
  }

  private parse(code: string): LifecycleEmailCode {
    if (!(LIFECYCLE_EMAIL_CODES as readonly string[]).includes(code)) {
      throw new BadRequestException({ code: 'invalid_template', message: 'Correo no válido' });
    }
    return code as LifecycleEmailCode;
  }
}
