import { Inject, Injectable, Logger } from '@nestjs/common';
import { render } from '@react-email/render';

import { isRecoveryMode } from '../../common/recovery/recovery-mode';
import { isStaging } from '../../common/staging/staging';

import { EmailSuppressionsService } from './email-suppressions.service';
import { PlatformEmailLogService } from './platform-email-log.service';
import { PlatformEmailSettingsService } from './platform-email-settings.service';
import {
  EMAIL_PROVIDER,
  type EmailAddress,
  type EmailProvider,
  type SendEmailResult,
} from './providers/email-provider';
import { isReservedExampleAddress } from './reserved-address';
import { TenantSenderService } from './tenant-sender.service';

import type { PlatformEmailKind, PlatformSenderCategory } from '@storageos/shared';
import type { ReactElement } from 'react';

export interface SendMailTemplateArgs {
  to: string;
  /**
   * Tenant en cuyo nombre se escribe a un inquilino: el correo sale con su
   * remitente (nombre del tenant + respuestas a su email). Sin él, remitente
   * de la plataforma (emails de cuenta, avisos al tenant, etc.).
   */
  tenantId?: string;
  /**
   * Tipo de correo de la plataforma (sin `tenantId`): elige su remitente y su
   * dirección de respuesta (panel admin → Correo saliente). Sin él, el común.
   */
  category?: PlatformSenderCategory;
  /**
   * Correo concreto de la plataforma: fija el tipo (remitente) y el texto de
   * `{tipo}` del nombre. Tiene prioridad sobre `category`.
   */
  kind?: PlatformEmailKind;
  subject: string;
  template: ReactElement;
  tags?: Record<string, string>;
  /** Tenant al que se refiere (historial de correos). Ver `SendMailRenderedArgs`. */
  aboutTenantId?: string | null;
}

export interface SendMailRenderedArgs {
  to: string;
  /**
   * Tenant en cuyo nombre se escribe a un inquilino: el correo sale con su
   * remitente (nombre del tenant + respuestas a su email). Sin él, remitente
   * de la plataforma (emails de cuenta, avisos al tenant, etc.).
   */
  tenantId?: string;
  /**
   * Tipo de correo de la plataforma (sin `tenantId`): elige su remitente y su
   * dirección de respuesta (panel admin → Correo saliente). Sin él, el común.
   */
  category?: PlatformSenderCategory;
  /**
   * Correo concreto de la plataforma: fija el tipo (remitente) y el texto de
   * `{tipo}` del nombre. Tiene prioridad sobre `category`.
   */
  kind?: PlatformEmailKind;
  /**
   * Sale con el remitente de este otro correo (la prueba del panel usa el de
   * los correos de cuenta); en el historial sigue siendo `kind`.
   */
  senderKind?: PlatformEmailKind;
  /** Sale con el remitente de este tipo (`default` = el común). Prueba del panel. */
  senderCategory?: PlatformSenderCategory | 'default';
  /** Solo por este proveedor, sin respaldo (prueba del panel y reenvío automático). */
  forceProvider?: 'brevo' | 'resend';
  /** No se reenvía solo si el proveedor lo rechaza después. */
  noAutoRetry?: boolean;
  subject: string;
  html: string;
  text: string;
  tags?: Record<string, string>;
  /** Cabeceras extra (p. ej. `List-Unsubscribe`). */
  headers?: Record<string, string>;
  /** «Responder a» de este envío (p. ej. quien rellenó un formulario de contacto). */
  replyTo?: EmailAddress;
  /**
   * Nombre del remitente de este envío (p. ej. el comercial que lleva la
   * cuenta). La dirección sigue siendo la de la plataforma; solo sin `tenantId`.
   */
  fromName?: string;
  /** Anuncio del panel admin al que pertenece (historial de correos). */
  announcementId?: string;
  /**
   * Tenant al que se refiere un correo de la plataforma (historial de correos
   * y su pestaña «Correos» en la ficha). `null` = de ninguno (alertas al
   * administrador, contactos de la web…). Sin él, se deduce del destinatario
   * como último recurso.
   */
  aboutTenantId?: string | null;
  /** Inquilino o contacto del tenant que nombra el correo (se vacía al anonimizarlo). */
  aboutCustomerId?: string | null;
  aboutLeadId?: string | null;
  /**
   * Trabajo de la cola que lo envía: sus reintentos actualizan la misma fila
   * del historial. Con `attempt` y `finalAttempt` (¿quedan más intentos?).
   */
  logKey?: string;
  attempt?: number;
  finalAttempt?: boolean;
  /** Reenvío desde el panel de este otro correo del historial. */
  resendOfId?: string;
}

/**
 * Facade del envio de email. Mantiene la API previa (`send({ template })`)
 * para todas las plantillas React Email actuales, y expone `sendRendered`
 * para que el CommunicationsService renderice plantillas custom de tenant
 * via Handlebars y envie HTML/texto plano ya finalizado.
 *
 * La implementacion concreta (SMTP / Resend / Brevo) se inyecta via `EMAIL_PROVIDER`.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    private readonly senders: TenantSenderService,
    private readonly platform: PlatformEmailSettingsService,
    private readonly suppressions: EmailSuppressionsService,
    private readonly platformLog: PlatformEmailLogService,
  ) {}

  get providerName(): string {
    return this.provider.name;
  }

  async send(args: SendMailTemplateArgs): Promise<SendEmailResult> {
    const html = await render(args.template, { pretty: false });
    const text = await render(args.template, { plainText: true });
    return this.sendRendered({
      to: args.to,
      subject: args.subject,
      html,
      text,
      ...(args.tenantId ? { tenantId: args.tenantId } : {}),
      ...(args.category ? { category: args.category } : {}),
      ...(args.kind ? { kind: args.kind } : {}),
      ...(args.tags ? { tags: args.tags } : {}),
      ...(args.aboutTenantId !== undefined ? { aboutTenantId: args.aboutTenantId } : {}),
    });
  }

  async sendRendered(args: SendMailRenderedArgs): Promise<SendEmailResult> {
    // Los correos de la plataforma (sin tenant) quedan en su historial; los de
    // un tenant a sus inquilinos ya se guardan en `communications`.
    if (args.tenantId) return this.deliver(args);
    const base = {
      to: args.to,
      subject: args.subject,
      text: args.text,
      html: args.html,
      kind: args.kind,
      category: args.category,
      announcementId: args.announcementId,
      ...(args.aboutTenantId !== undefined ? { tenantId: args.aboutTenantId } : {}),
      customerId: args.aboutCustomerId ?? null,
      leadId: args.aboutLeadId ?? null,
      jobKey: args.logKey,
      attempt: args.attempt,
      fromName: args.fromName ?? null,
      replyTo: args.replyTo ?? null,
      headers: args.headers ?? null,
      resendOfId: args.resendOfId,
      noAutoRetry: args.noAutoRetry,
    };
    try {
      const result = await this.deliver(args);
      const logId = await this.platformLog.record({
        ...base,
        status: result.suppressed ? 'suppressed' : 'sent',
        provider: result.provider ?? this.provider.name,
        providerMessageId: result.providerMessageId,
        viaFallback: result.viaFallback,
        error: result.suppressed ?? null,
      });
      return { ...result, ...(logId ? { logId } : {}) };
    } catch (err) {
      await this.platformLog.record({
        ...base,
        status: 'failed',
        // El proveedor que falló (el enrutador lo apunta en el error).
        provider: (err as { emailProvider?: string }).emailProvider ?? this.provider.name,
        error: err instanceof Error ? err.message : String(err),
        retrying: args.finalAttempt === false,
      });
      throw err;
    }
  }

  private async deliver(args: SendMailRenderedArgs): Promise<SendEmailResult> {
    // Modo recuperación: no sale ningún correo.
    if (isRecoveryMode()) {
      return { providerMessageId: null, suppressed: 'No enviado: modo recuperación' };
    }
    // Direcciones de ejemplo (inquilinos de la cuenta de demostración): no
    // existen, rebotarían y dañarían la reputación de la cuenta de envío.
    // (En staging sí: van al capturador, y todas son de ejemplo.)
    if (
      process.env.NODE_ENV === 'production' &&
      !isStaging() &&
      isReservedExampleAddress(args.to)
    ) {
      return {
        providerMessageId: null,
        suppressed: 'No enviado: es una dirección de ejemplo',
      };
    }
    // Dirección que rebota de forma permanente: no se insiste (daña la
    // reputación de la cuenta de envío, compartida por todos los tenants).
    const blocked = await this.suppressions.blockedForAll(args.to);
    if (blocked) {
      this.logger.warn(
        `[email] ${args.to} en la lista de supresión (${blocked.reason}), no se envía`,
      );
      return {
        providerMessageId: null,
        suppressed: `No enviado: la dirección está bloqueada (${blocked.label.toLowerCase()})`,
      };
    }
    const sender: { from: EmailAddress; replyTo?: EmailAddress; forceProvider?: 'brevo' } =
      args.tenantId
        ? await this.senders.resolve(args.tenantId)
        : args.senderCategory
          ? await this.platform.platformSender(
              args.senderCategory === 'default' ? undefined : args.senderCategory,
            )
          : await this.platform.platformSender(args.category, args.senderKind ?? args.kind);
    // El dominio propio de un negocio manda: solo está autenticado en su proveedor.
    const forceProvider = sender.forceProvider ?? args.forceProvider;
    const from =
      args.fromName && !args.tenantId
        ? { email: sender.from.email, name: args.fromName.slice(0, 70) }
        : sender.from;
    try {
      return await this.provider.send({
        from,
        ...(args.replyTo
          ? { replyTo: args.replyTo }
          : sender.replyTo
            ? { replyTo: sender.replyTo }
            : {}),
        ...(forceProvider ? { forceProvider } : {}),
        to: args.to,
        subject: args.subject,
        html: args.html,
        text: args.text,
        ...(args.tags ? { tags: args.tags } : {}),
        ...(args.headers ? { headers: args.headers } : {}),
        ...(args.logKey ? { idempotencyKey: args.logKey } : {}),
      });
    } catch (err) {
      this.logger.error(
        `[email:${this.provider.name}] fallo enviando a ${args.to} (${args.subject})`,
        err instanceof Error ? err.stack : String(err),
      );
      throw err;
    }
  }
}

// Alias retro-compatible con los modulos que importaban `SendMailArgs`.
export type SendMailArgs = SendMailTemplateArgs;
