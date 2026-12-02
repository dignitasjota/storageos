import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ga4MpBody, ga4MpUrl, type Ga4MpEvent } from '@storageos/shared';

import type { Env } from '../../config/env.schema';

/** Lo que se manda a GA4 en un envío. */
export interface Ga4MpSendArgs {
  measurementId: string;
  apiSecret: string;
  clientId: string;
  sessionId?: string | null;
  event: Ga4MpEvent;
}

export interface Ga4MpSendResult {
  ok: boolean;
  /** Error legible (sin la clave), para reintentar y para el registro. */
  error?: string;
}

/** Envío simulado (tests y `GA4_MP_MODE=stub`): lo que se habría mandado. */
export interface Ga4MpSimulatedSend {
  measurementId: string;
  body: ReturnType<typeof ga4MpBody>;
}

/** Token de inyección: los tests pueden sustituir el cliente. */
export const GA4_MP_CLIENT = Symbol('GA4_MP_CLIENT');

/** Cliente del Measurement Protocol de GA4. */
export abstract class Ga4MpClient {
  abstract send(args: Ga4MpSendArgs): Promise<Ga4MpSendResult>;
}

/** Tiempo máximo de una llamada a Google. */
const TIMEOUT_MS = 10_000;

/**
 * Llama a `https://www.google-analytics.com/mp/collect`. GA4 responde 2xx a
 * todo lo que tiene forma válida (no dice si la clave es buena); un 4xx/5xx o
 * un fallo de red se reintenta. La clave va en la consulta (así lo pide
 * Google) y nunca sale en los mensajes de error.
 */
@Injectable()
export class LiveGa4MpClient extends Ga4MpClient {
  async send(args: Ga4MpSendArgs): Promise<Ga4MpSendResult> {
    try {
      const res = await fetch(ga4MpUrl(args.measurementId, args.apiSecret), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          ga4MpBody({
            clientId: args.clientId,
            sessionId: args.sessionId ?? null,
            event: args.event,
          }),
        ),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { ok: true };
      return { ok: false, error: `GA4 respondió ${res.status}` };
    } catch (err) {
      const name = err instanceof Error ? err.name : 'error';
      return {
        ok: false,
        error: name === 'TimeoutError' ? 'GA4 no respondió a tiempo' : 'Sin conexión con GA4',
      };
    }
  }
}

/** Simulado: no sale a la red; guarda lo que habría mandado. */
@Injectable()
export class StubGa4MpClient extends Ga4MpClient {
  private readonly logger = new Logger(StubGa4MpClient.name);
  readonly sent: Ga4MpSimulatedSend[] = [];
  /** Para probar los reintentos: los próximos N envíos fallan. */
  failNext = 0;

  async send(args: Ga4MpSendArgs): Promise<Ga4MpSendResult> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      return { ok: false, error: 'GA4 respondió 503' };
    }
    const body = ga4MpBody({
      clientId: args.clientId,
      sessionId: args.sessionId ?? null,
      event: args.event,
    });
    this.sent.push({ measurementId: args.measurementId, body });
    this.logger.debug(`[ga4-mp] simulado ${args.event.name} → ${args.measurementId}`);
    return { ok: true };
  }
}

/** Con `NODE_ENV=test` o `GA4_MP_MODE=stub`, el simulado; si no, Google. */
export const ga4MpClientProvider = {
  provide: GA4_MP_CLIENT,
  inject: [ConfigService],
  useFactory: (config: ConfigService<Env, true>): Ga4MpClient =>
    config.get('NODE_ENV', { infer: true }) === 'test' ||
    config.get('GA4_MP_MODE', { infer: true }) === 'stub'
      ? new StubGa4MpClient()
      : new LiveGa4MpClient(),
};
