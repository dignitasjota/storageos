import { BadRequestException, Injectable } from '@nestjs/common';
import {
  escapeMarkdownText,
  fillLifecycleTemplate,
  LIFECYCLE_EMAIL_CODES,
  LIFECYCLE_EMAIL_DEFAULTS,
  LIFECYCLE_EMAIL_SAMPLE,
  lifecycleUnknownVariables,
  renderAdminEmail,
  type LifecycleEmailCode,
  type LifecycleEmailPreviewDto,
  type LifecycleEmailTemplateDto,
  type PreviewLifecycleEmailInput,
  type UpdateLifecycleEmailInput,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';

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
    const previous = await this.admin.platformEmailTemplate.findUnique({ where: { code: c } });
    await this.admin.platformEmailTemplate.upsert({
      where: { code: c },
      create: { code: c, subject: input.subject, body: input.body },
      update: { subject: input.subject, body: input.body },
    });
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
    await this.record('admin.email_template.reset', c, actor, {
      code: c,
      previous: previous ? { subject: previous.subject, body: previous.body } : null,
    });
    return this.list();
  }

  /**
   * El correo tal como saldría: el mismo relleno y el mismo render que el
   * envío, con valores de ejemplo SOLO de las variables que ese correo admite
   * (el resto se queda con sus llaves, igual que al enviar).
   */
  preview(code: string, input: PreviewLifecycleEmailInput): LifecycleEmailPreviewDto {
    const c = this.parse(code);
    const allowed = LIFECYCLE_EMAIL_DEFAULTS[c].variables.map((v) => v.key.slice(1, -1));
    const vars: Record<string, string> = {};
    for (const k of allowed) {
      const sample = LIFECYCLE_EMAIL_SAMPLE[k];
      if (sample !== undefined) vars[k] = this.safeValue(k, sample);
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
    };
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
