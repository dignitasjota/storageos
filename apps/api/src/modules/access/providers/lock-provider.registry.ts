import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { recoveryBlocksExternal } from '../../../common/recovery/recovery-gate';

import { GatewayLockProvider } from './gateway-lock.provider';
import { HttpLockProvider } from './http-lock.provider';
import { LockProvider, type OpenLockResult, type PingLockResult } from './lock-provider';
import { MqttLockProvider } from './mqtt-lock.provider';
import { StubLockProvider } from './stub-lock.provider';

import type { Env } from '../../../config/env.schema';

/**
 * Conexión que ya no existe (los terminales Dahua van por el gateway). No puede caer al
 * proveedor por defecto: el simulador diría que ha abierto.
 */
class RetiredLockProvider extends LockProvider {
  readonly name = 'retired';

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  open(): Promise<OpenLockResult> {
    return Promise.resolve({
      dispatched: false,
      message: 'Esta forma de conexión ya no existe: el equipo tiene que ir por el gateway',
    });
  }
}

/**
 * Cerradura en modo recuperación: no envía ninguna orden al equipo, ni abrir,
 * ni cerrar, ni comprobar. Responde «no enviado» (nunca éxito) y no toca el
 * broker, el gateway ni la red. Lo usa el registro mientras
 * `RECOVERY_WORKER_MODE=true`.
 */
class RecoveryBlockedLockProvider extends LockProvider {
  readonly name = 'recovery_blocked';

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  open(): Promise<OpenLockResult> {
    return Promise.resolve({
      dispatched: false,
      message: 'Modo recuperación: el equipo no recibe órdenes. No se ha abierto.',
    });
  }

  override close(): Promise<OpenLockResult> {
    return Promise.resolve({
      dispatched: false,
      message: 'Modo recuperación: el equipo no recibe órdenes. No se ha cerrado.',
    });
  }

  override ping(): Promise<PingLockResult> {
    return Promise.resolve({ supported: false, online: false });
  }
}

/**
 * Resuelve el `LockProvider` **por dispositivo**. En un SaaS multi-tenant cada
 * local puede tener hardware distinto (uno con ESP32/HTTP, otro con un gateway,
 * la cancela por MQTT): el provider ya no puede ser un singleton global.
 *
 * `resolve(device.provider)` elige el adapter del device; si el device no
 * declara provider (`null`), cae al **default global** de la env `LOCK_PROVIDER`
 * (retrocompatible con el comportamiento anterior a la resolución por device).
 */
@Injectable()
export class LockProviderRegistry {
  private readonly byName: Record<string, LockProvider>;
  private readonly defaultName: string;
  private readonly retired = new RetiredLockProvider();
  private readonly recoveryBlocked = new RecoveryBlockedLockProvider();

  constructor(
    config: ConfigService<Env, true>,
    stub: StubLockProvider,
    mqtt: MqttLockProvider,
    http: HttpLockProvider,
    gateway: GatewayLockProvider,
  ) {
    this.byName = { stub, mqtt, http, gateway };
    this.defaultName = config.get('LOCK_PROVIDER', { infer: true });
  }

  /** El del device; si no declara ninguno, el global, y en último caso el simulador. */
  resolve(provider?: string | null): LockProvider {
    // Modo recuperación: ningún equipo recibe órdenes, sea cual sea su conexión.
    if (recoveryBlocksExternal()) return this.recoveryBlocked;
    if (provider) return this.byName[provider] ?? this.retired;
    return this.byName[this.defaultName] ?? (this.byName.stub as LockProvider);
  }
}
