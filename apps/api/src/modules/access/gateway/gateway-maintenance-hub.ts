import { generateKeyPairSync } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { GatewayMaintenanceHubPeerDto } from '@storageos/shared';

/** Base64url (JWK) → base64 estándar con relleno, el formato de WireGuard. */
function toStdBase64(b64url: string): string {
  return Buffer.from(b64url, 'base64url').toString('base64');
}

/** Par de claves WireGuard (X25519). */
export function generateWireguardKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync('x25519');
  const jwk = privateKey.export({ format: 'jwk' });
  if (!jwk.d || !jwk.x) throw new Error('No se pudo crear la clave WireGuard');
  return { privateKey: toStdBase64(jwk.d), publicKey: toStdBase64(jwk.x) };
}

/** Lo que vale la clave del concentrador antes de volver a pedirla. */
const HUB_KEY_TTL_MS = 10 * 60_000;

/** Clave pública del hub en pruebas (fija). */
const STUB_HUB_PUBLIC_KEY = 'aHViLXB1YmxpYy1rZXktZm9yLWUyZS10ZXN0cy0wMDA=';

export class MaintenanceHubError extends Error {}

/**
 * El concentrador WireGuard del servidor (contenedor `wg-hub`). El API le dice qué
 * sesiones hay; él además las repasa cada minuto con `GET /internal/gateway-maintenance/peers`,
 * así que si una llamada de aquí se pierde, se arregla sola.
 *
 * En pruebas (`NODE_ENV=test` o `GATEWAY_MAINTENANCE_MODE=stub`) no sale a la red:
 * guarda las sesiones en memoria.
 */
@Injectable()
export class GatewayMaintenanceHub {
  private readonly logger = new Logger(GatewayMaintenanceHub.name);
  /** La clave del concentrador y cuándo se leyó (cambia si se redespliega con otra). */
  private cachedKey: { key: string; at: number } | null = null;
  /** Solo en pruebas: lo que tendría el hub. */
  readonly stubSessions = new Map<string, GatewayMaintenanceHubPeerDto>();
  /** Solo en pruebas: el concentrador no contesta al pedirle la clave. */
  stubKeyDown = false;

  constructor(private readonly config: ConfigService) {}

  private get stubbed(): boolean {
    return process.env.NODE_ENV === 'test' || process.env.GATEWAY_MAINTENANCE_MODE === 'stub';
  }

  private get hubUrl(): string | undefined {
    return this.config.get<string>('GATEWAY_MAINTENANCE_HUB_URL');
  }

  private get token(): string | undefined {
    return this.config.get<string>('INTERNAL_API_TOKEN');
  }

  /** Dirección pública del túnel (`host:puerto`). */
  endpoint(): string | null {
    return this.config.get<string>('GATEWAY_MAINTENANCE_ENDPOINT') ?? null;
  }

  /** ¿Se puede abrir un mantenimiento en este servidor? */
  available(): boolean {
    if (!this.endpoint()) return false;
    return this.stubbed || (!!this.hubUrl && !!this.token);
  }

  /**
   * La clave pública del concentrador. Se guarda unos minutos; si el concentrador no contesta
   * al renovarla, vale la última conocida (solo cambia al redesplegarlo con otra clave). Si
   * nunca la dio, lanza.
   */
  async publicKey(): Promise<string> {
    if (this.stubbed) {
      if (this.stubKeyDown) throw new MaintenanceHubError('El concentrador no responde');
      return STUB_HUB_PUBLIC_KEY;
    }
    const cached = this.cachedKey;
    if (cached && Date.now() - cached.at < HUB_KEY_TTL_MS) return cached.key;
    try {
      const info = (await this.call('GET', '/info')) as { publicKey?: unknown } | null;
      if (typeof info?.publicKey !== 'string') {
        throw new MaintenanceHubError('El concentrador no ha dado su clave');
      }
      this.cachedKey = { key: info.publicKey, at: Date.now() };
      return info.publicKey;
    } catch (err) {
      if (cached) {
        this.logger.warn(`hub: no se pudo renovar su clave, se usa la última (${String(err)})`);
        return cached.key;
      }
      throw err;
    }
  }

  /** Algo ha fallado al hablar con el concentrador: la próxima vez se vuelve a pedir su clave. */
  private forgetKey(): void {
    if (this.cachedKey) this.cachedKey = { ...this.cachedKey, at: 0 };
  }

  /** Crea o actualiza los peers de una sesión. Lanza si el hub no responde. */
  async put(session: GatewayMaintenanceHubPeerDto): Promise<void> {
    if (this.stubbed) {
      this.stubSessions.set(session.sessionId, session);
      return;
    }
    await this.call('PUT', `/sessions/${encodeURIComponent(session.sessionId)}`, session);
  }

  /** Quita una sesión. No lanza: el repaso del hub la quita igual. */
  async remove(sessionId: string): Promise<void> {
    if (this.stubbed) {
      this.stubSessions.delete(sessionId);
      return;
    }
    try {
      await this.call('DELETE', `/sessions/${encodeURIComponent(sessionId)}`);
    } catch (err) {
      this.logger.warn(`hub: no se pudo quitar la sesión ${sessionId}: ${String(err)}`);
    }
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const base = this.hubUrl;
    const token = this.token;
    if (!base || !token) throw new MaintenanceHubError('Concentrador sin configurar');
    try {
      return await this.request(base, token, method, path, body);
    } catch (err) {
      this.forgetKey();
      throw err;
    }
  }

  private async request(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          'x-internal-token': token,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      throw new MaintenanceHubError(`El concentrador no responde: ${String(err)}`);
    }
    if (!res.ok) throw new MaintenanceHubError(`El concentrador respondió ${res.status}`);
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }
}
