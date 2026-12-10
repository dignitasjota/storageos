import { createHash } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  EMAIL_SEND_TIMEOUT_MS,
  EmailProvider,
  formatAddress,
  platformFrom,
  type SendEmailArgs,
  type SendEmailResult,
} from './email-provider';

import type { Env } from '../../../config/env.schema';

interface ResendSuccess {
  id: string;
}
interface ResendError {
  name: string;
  message: string;
}

/**
 * Provider HTTP que envia via la API de Resend (resend.com). No usamos
 * el SDK oficial para evitar una dependencia mas; la API es REST simple
 * y nodemailer ya cubre el camino SMTP si se configura un relay propio.
 *
 * Requiere `RESEND_API_KEY`. Sin clave, el provider lanza al enviar
 * (el config valida que si EMAIL_PROVIDER=resend, la clave este puesta:
 * lo hacemos defensivo aqui porque z.string().default('') admite ambos).
 */
@Injectable()
export class ResendEmailProvider extends EmailProvider {
  private readonly logger = new Logger(ResendEmailProvider.name);

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  get name(): string {
    return 'resend';
  }

  async close(): Promise<void> {
    // Sin estado persistente.
  }

  async send(args: SendEmailArgs): Promise<SendEmailResult> {
    const apiKey = this.config.get('RESEND_API_KEY', { infer: true });
    if (!apiKey) {
      throw new Error('RESEND_API_KEY no configurada; EMAIL_PROVIDER=resend');
    }
    const from = formatAddress(args.from ?? platformFrom(this.config));

    const payload = JSON.stringify({
      from,
      to: [args.to],
      ...(args.replyTo ? { reply_to: formatAddress(args.replyTo) } : {}),
      subject: args.subject,
      html: args.html,
      text: args.text,
      ...(args.headers && Object.keys(args.headers).length > 0 ? { headers: args.headers } : {}),
      tags: args.tags
        ? Object.entries(args.tags).map(([name, value]) => ({ name, value }))
        : undefined,
    });
    // La huella del contenido evita el 409 de Resend si un reintento cambia algo.
    const idempotencyKey = args.idempotencyKey
      ? createHash('sha256').update(`${args.idempotencyKey}\n${payload}`).digest('hex')
      : null;

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: payload,
      signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
    }).catch((err: unknown) => {
      const timedOut = (err as { name?: string }).name === 'TimeoutError';
      const msg = timedOut ? 'no respondió a tiempo' : (err as Error).message;
      this.logger.error(`Resend: ${msg} (to=${args.to})`);
      throw new Error(`Resend send failed: ${msg}`);
    });

    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as ResendError | null;
      const msg = body?.message ?? response.statusText;
      this.logger.error(`Resend ${response.status}: ${msg} (to=${args.to})`);
      throw new Error(`Resend send failed: ${msg}`);
    }
    const body = (await response.json()) as ResendSuccess;
    return { providerMessageId: body.id ?? null };
  }
}
