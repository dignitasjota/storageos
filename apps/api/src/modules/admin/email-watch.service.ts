import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { emailProviderLabel } from '@storageos/shared';

import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PlatformEmailSettingsService } from '../email/platform-email-settings.service';
import {
  SenderDomainStatusService,
  isKnownUnauthenticated,
} from '../email/sender-domain-status.service';
import { BrevoDomainsClient, BrevoDomainsError } from '../email-domains/brevo-domains.client';

import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type { Env } from '../../config/env.schema';

type Provider = 'brevo' | 'resend';

/** `unknown` = no se ha podido saber: ni se avisa ni se da por arreglado. */
export interface EmailWatchCheck {
  key: string;
  state: 'bad' | 'ok' | 'unknown';
  message: string;
}

const ALERT_KIND = 'email_watch';
/** Un problema que sigue abierto se recuerda cada tanto. */
const REMINDER_DAYS = 7;
/** Por debajo de estos créditos en Brevo se avisa. */
export const LOW_CREDITS = 50;
/** Sin ningún aviso de entrega en este tiempo, habiendo enviado, algo falla. */
const SILENT_HOURS = 48;
/** Con menos envíos que estos no se puede saber si el aviso está roto. */
export const SILENT_MIN_SENT = 10;

/**
 * Vigila lo que hace que los correos dejen de salir sin que nada falle a la
 * vista: dominio sin autenticar, clave que ya no vale, créditos agotándose (y
 * agotados) y avisos de entrega que han dejado de llegar. Avisa al aparecer y,
 * si sigue sin arreglarse, cada semana; si se arregla y vuelve, avisa otra vez.
 */
@Injectable()
export class EmailWatchService {
  private readonly logger = new Logger(EmailWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly settings: PlatformEmailSettingsService,
    private readonly domains: SenderDomainStatusService,
    private readonly brevo: BrevoDomainsClient,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async check(now = new Date()): Promise<{ problems: string[] }> {
    const providers = (['brevo', 'resend'] as const).filter((p) => this.settings.isConfigured(p));
    // Sin ninguna API (SMTP o desarrollo) no hay nada que vigilar.
    const checks =
      providers.length === 0
        ? []
        : [
            ...(await this.domainChecks(providers)),
            ...(providers.includes('brevo') ? await this.brevoChecks() : []),
            ...(providers.includes('resend') ? [await this.resendKeyCheck()] : []),
            ...(await this.webhookChecks(providers, now)),
          ];
    const problems = await this.record(checks);
    if (problems.length > 0) await this.notify(problems);
    return { problems };
  }

  private async domainChecks(providers: Provider[]): Promise<EmailWatchCheck[]> {
    const senders = await this.settings.getSenders();
    const domains = new Set(
      Object.values(senders.effective).flatMap((s) => s.email.split('@')[1]?.toLowerCase() ?? []),
    );
    const primary = (await this.settings.sendOrder())[0];
    const out: EmailWatchCheck[] = [];
    for (const domain of domains) {
      const status = await this.domains.check(domain);
      const key = `domain:${domain}`;
      const good = providers.filter((p) => status[p] === 'authenticated');
      const bad = providers.filter((p) => isKnownUnauthenticated(status[p]));
      if (bad.length === providers.length) {
        out.push({
          key,
          state: 'bad',
          message: `El dominio ${domain} no está autenticado en ${bad.map(emailProviderLabel).join(' ni en ')}: los correos con esa dirección no llegan.`,
        });
      } else if (good.length > 0 && bad.includes(primary as Provider)) {
        out.push({
          key,
          state: 'bad',
          message: `El dominio ${domain} ha dejado de estar autenticado en ${emailProviderLabel(primary as Provider)} (tu proveedor principal): se está enviando por ${emailProviderLabel(good[0]!)}.`,
        });
      } else {
        const fine = primary !== undefined && good.includes(primary as Provider);
        out.push({ key, state: fine ? 'ok' : 'unknown', message: '' });
      }
    }
    return out;
  }

  /** Clave y créditos de Brevo, con una sola consulta a su cuenta. */
  private async brevoChecks(): Promise<EmailWatchCheck[]> {
    const key = 'key:brevo';
    try {
      const { credits } = await this.brevo.account();
      return [
        { key, state: 'ok', message: '' },
        {
          key: 'credits:brevo',
          state: credits === null ? 'unknown' : credits < LOW_CREDITS ? 'bad' : 'ok',
          message: `A Brevo le quedan ${credits} envíos. Cuando se acaben, los correos dejarán de salir por ahí.`,
        },
        // Quedarse a cero es otro aviso: lo anterior era «quedan pocos».
        {
          key: 'credits_empty:brevo',
          state: credits === null ? 'unknown' : credits <= 0 ? 'bad' : 'ok',
          message:
            'Brevo se ha quedado sin envíos: los correos que salgan por ahí no están saliendo.',
        },
      ];
    } catch (err) {
      const rejected = err instanceof BrevoDomainsError && err.status === 401;
      return [
        {
          key,
          state: rejected ? 'bad' : 'unknown',
          message: `Brevo rechaza la clave (BREVO_API_KEY): ${(err as Error).message}`,
        },
        { key: 'credits:brevo', state: 'unknown', message: '' },
        { key: 'credits_empty:brevo', state: 'unknown', message: '' },
      ];
    }
  }

  private async resendKeyCheck(): Promise<EmailWatchCheck> {
    return {
      key: 'key:resend',
      state: await this.probeResendKey(),
      message: 'Resend rechaza la clave (RESEND_API_KEY).',
    };
  }

  /** Una clave solo de envío no puede listar dominios, pero es válida. */
  async probeResendKey(): Promise<EmailWatchCheck['state']> {
    const key = this.config.get('RESEND_API_KEY', { infer: true });
    if (!key || process.env.NODE_ENV === 'test') return 'unknown';
    try {
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) return 'ok';
      const body = await res.text();
      if (/restricted_api_key/i.test(body)) return 'ok';
      return /invalid_api_key|missing_api_key|api key is invalid/i.test(body) ? 'bad' : 'unknown';
    } catch (err) {
      this.logger.warn(`Resend: comprobación de la clave: ${(err as Error).message}`);
      return 'unknown';
    }
  }

  private async webhookChecks(providers: Provider[], now: Date): Promise<EmailWatchCheck[]> {
    const { deliveryWebhooks } = await this.settings.get();
    const since = new Date(now.getTime() - SILENT_HOURS * 3_600_000);
    // Lo de la última hora aún puede estar esperando su aviso.
    const until = new Date(now.getTime() - 3_600_000);
    const out: EmailWatchCheck[] = [];
    for (const provider of providers) {
      const key = `events:${provider}`;
      const hook = deliveryWebhooks[provider];
      if (hook.lastEventAt && new Date(hook.lastEventAt) >= since) {
        out.push({ key, state: 'ok', message: '' });
        continue;
      }
      const [platform, tenants] = await Promise.all([
        this.admin.platformEmailLog.count({
          where: { provider, createdAt: { gte: since, lt: until } },
        }),
        this.admin.communication.count({
          where: { provider, channel: 'email', sentAt: { gte: since, lt: until } },
        }),
      ]);
      const sent = platform + tenants;
      const label = emailProviderLabel(provider);
      out.push({
        key,
        state: sent >= SILENT_MIN_SENT ? 'bad' : 'unknown',
        message: hook.configured
          ? `${label} lleva más de ${SILENT_HOURS} horas sin avisar de ninguna entrega y se han enviado ${sent} correos por ahí: revisa su webhook.`
          : `Los avisos de entrega de ${label} no están configurados: no se sabe si los correos llegan.`,
      });
    }
    return out;
  }

  /** Anota los problemas abiertos y devuelve los nuevos y los que toca recordar. */
  private async record(checks: EmailWatchCheck[]): Promise<string[]> {
    const fresh: string[] = [];
    for (const c of checks) {
      if (c.state === 'bad') {
        const rows = await this.admin.$queryRaw<Array<{ kind: string }>>`
          INSERT INTO security_alert_states (kind, identifier, last_sent_at)
          VALUES (${ALERT_KIND}, ${c.key}, now())
          ON CONFLICT (kind, identifier) DO UPDATE SET last_sent_at = now()
          WHERE security_alert_states.last_sent_at
            < now() - make_interval(days => ${REMINDER_DAYS}::int)
          RETURNING kind`;
        if (rows.length > 0) fresh.push(c.message);
      } else if (c.state === 'ok') {
        await this.admin.securityAlertState.deleteMany({
          where: { kind: ALERT_KIND, identifier: c.key },
        });
      }
    }
    // Lo que ya no se mira (dominio que se dejó de usar, clave quitada).
    await this.admin.securityAlertState.deleteMany({
      where: { kind: ALERT_KIND, identifier: { notIn: checks.map((c) => c.key) } },
    });
    return fresh;
  }

  private async notify(problems: string[]): Promise<void> {
    const title = 'Revisa el correo saliente';
    const body = problems.join('\n');
    await this.admin.superAdminNotification.create({
      data: { type: 'email.watch', title, body, link: '/admin/email' },
    });
    await this.chat.send(`⚠️ ${title}\n${body}`, 'system').catch((err: unknown) => {
      this.logger.warn(`Aviso del correo por chat: ${(err as Error).message}`);
    });
    await this.platformAlerts
      .emailAdmins({
        kind: 'system',
        subject: `[TrasterOS] ${title}`,
        html: `<p>${problems.map(escapeHtml).join('<br>')}</p>`,
        text: body,
      })
      .catch((err: unknown) => {
        this.logger.warn(`Aviso del correo por correo: ${(err as Error).message}`);
      });
  }
}
