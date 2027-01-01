import { Injectable, Logger } from '@nestjs/common';

import { isStaging } from '../../../common/staging/staging';
import {
  PlatformEmailSettingsService,
  type EmailProviderKey,
} from '../platform-email-settings.service';
import { SenderDomainStatusService, isKnownUnauthenticated } from '../sender-domain-status.service';

import { BrevoEmailProvider } from './brevo.provider';
import { EmailProvider, type SendEmailArgs, type SendEmailResult } from './email-provider';
import { ResendEmailProvider } from './resend.provider';
import { SmtpEmailProvider } from './smtp.provider';

/**
 * Proveedor que se expone bajo `EMAIL_PROVIDER`: en cada envío decide entre
 * SMTP, Brevo y Resend según el ajuste del panel de super admin, y si el
 * principal falla y el respaldo está activo, reintenta con el siguiente.
 */
@Injectable()
export class RoutingEmailProvider extends EmailProvider {
  private readonly logger = new Logger(RoutingEmailProvider.name);

  constructor(
    private readonly settings: PlatformEmailSettingsService,
    private readonly smtp: SmtpEmailProvider,
    private readonly brevo: BrevoEmailProvider,
    private readonly resend: ResendEmailProvider,
    private readonly domains: SenderDomainStatusService,
  ) {
    super();
  }

  get name(): string {
    return 'auto';
  }

  async close(): Promise<void> {
    await this.smtp.close();
  }

  async send(args: SendEmailArgs): Promise<SendEmailResult> {
    // En staging todo va al capturador, diga lo que diga el panel.
    if (isStaging()) return { ...(await this.smtp.send(args)), provider: 'smtp' };
    const configured = await this.settings.sendOrder(args.forceProvider);
    const order = args.forceProvider ? configured : await this.forSender(configured, args);
    const errors: { key: EmailProviderKey; message: string }[] = [];
    let lastError: unknown = null;
    for (const [i, key] of order.entries()) {
      try {
        const res = await this.byKey(key).send(args);
        if (i > 0) {
          this.logger.warn(`Correo a ${args.to} enviado por el respaldo (${key})`);
        }
        return { ...res, provider: key, ...(i > 0 ? { viaFallback: true } : {}) };
      } catch (err) {
        lastError = err;
        errors.push({ key, message: err instanceof Error ? err.message : String(err) });
        if (i < order.length - 1) {
          this.logger.warn(
            `Falló el envío por ${key} (${errors[i]!.message}); probando ${order[i + 1]}`,
          );
        }
      }
    }
    let error = lastError instanceof Error ? lastError : new Error(String(lastError));
    // Con más de un intento se guardan los dos motivos (antes solo el del respaldo).
    if (errors.length > 1) {
      error = new Error(errors.map((e) => `${e.key}: ${e.message}`).join(' · '));
    }
    // El historial apunta el proveedor que falló (el principal, no «auto»).
    const first = errors[0]?.key;
    if (first) (error as Error & { emailProvider?: string }).emailProvider = first;
    throw error;
  }

  /**
   * No envía por un proveedor en el que el dominio del remitente consta sin
   * autenticar si otro sí lo tiene (aunque el respaldo esté apagado): ese
   * proveedor aceptaría el correo y lo rechazaría después sin que saltara nada.
   * Ante cualquier duda se respeta el orden configurado.
   */
  private async forSender(
    order: EmailProviderKey[],
    args: SendEmailArgs,
  ): Promise<EmailProviderKey[]> {
    const domain = args.from?.email.split('@')[1];
    if (!domain || order.every((k) => k === 'smtp')) return order;
    try {
      const status = await this.domains.cached(domain);
      const good = (['brevo', 'resend'] as const).filter(
        (k) => status[k] === 'authenticated' && this.settings.isConfigured(k),
      );
      if (good.length === 0) return order;
      const usable = order.filter((k) => k === 'smtp' || !isKnownUnauthenticated(status[k]));
      if (usable.length === order.length) return order;
      return usable.length > 0 ? usable : good;
    } catch {
      return order;
    }
  }

  private byKey(key: EmailProviderKey): EmailProvider {
    if (key === 'brevo') return this.brevo;
    if (key === 'resend') return this.resend;
    return this.smtp;
  }
}
