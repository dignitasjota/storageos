import { createHmac } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { assertRecoveryExternalAllowed } from '../../../common/recovery/recovery-gate';

import {
  LockProvider,
  type OpenLockArgs,
  type OpenLockResult,
  type PingLockResult,
} from './lock-provider';

const TIMEOUT_MS = 8_000;

/**
 * Provider HTTP genérico. El servidor hace POST a la URL del controlador
 * (`controlUrl` del device) con el comando de apertura, firmado con HMAC-SHA256
 * (mismo estilo que los webhooks salientes). Funciona con cualquier controlador
 * que exponga una API HTTP (Shelly, ESP32, Home Assistant, gateway cloud…).
 *
 * Cabecera de firma: `X-StorageOS-Signature: t=<ts>,v1=<hmac>` donde el hmac es
 * `HMAC_SHA256(controlSecret, "<ts>.<body>")`. El controlador debe verificarla.
 *
 * No lanza: ante fallo de red/timeout/no configurado devuelve `dispatched:false`
 * con el motivo, para que el caller lo registre en `access_logs` sin romper.
 */
@Injectable()
export class HttpLockProvider extends LockProvider {
  private readonly logger = new Logger(HttpLockProvider.name);

  get name(): string {
    return 'http';
  }

  async open(args: OpenLockArgs): Promise<OpenLockResult> {
    assertRecoveryExternalAllowed(`la apertura por ${this.name} de ${args.deviceId}`);
    if (!args.controlUrl) {
      return { dispatched: false, message: 'device_sin_control_url' };
    }
    const ts = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({
      command: 'open',
      deviceId: args.deviceId,
      ...(args.customerId ? { customerId: args.customerId } : {}),
      ts,
    });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (args.controlSecret) {
      const hmac = createHmac('sha256', args.controlSecret).update(`${ts}.${body}`).digest('hex');
      headers['x-storageos-signature'] = `t=${ts},v1=${hmac}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(args.controlUrl, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
        // Nunca seguir redirecciones: la URL ya pasó `isSafeOutboundUrl`,
        // pero un 30x del destino podría llevar la petición a la red interna
        // (SSRF). Un controlador de cerradura legítimo no redirige.
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        this.logger.warn(
          `[http-lock] ${args.controlUrl} intentó redirigir (${res.status}); bloqueado`,
        );
        return { dispatched: false, message: 'redirect_not_allowed' };
      }
      if (!res.ok) {
        this.logger.warn(`[http-lock] ${args.controlUrl} respondió ${res.status}`);
        return { dispatched: false, message: `http_${res.status}` };
      }
      return { dispatched: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[http-lock] fallo POST a ${args.controlUrl}: ${msg}`);
      return { dispatched: false, message: 'http_error' };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * HEAD a la dirección del controlador: sin cuerpo ni firma no ejecuta ninguna
   * orden, y cualquier respuesta (también un 401 o un 405) dice que está vivo.
   */
  override async ping(args: OpenLockArgs): Promise<PingLockResult> {
    assertRecoveryExternalAllowed(`la comprobación HTTP de ${args.deviceId}`);
    if (!args.controlUrl) return { supported: false, online: false };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      await fetch(args.controlUrl, {
        method: 'HEAD',
        signal: controller.signal,
        redirect: 'manual',
      });
      return { supported: true, online: true };
    } catch {
      return { supported: true, online: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async start(): Promise<void> {
    // Sin conexión persistente: cada open es un POST independiente.
  }

  async stop(): Promise<void> {
    // Nada que cerrar.
  }
}
