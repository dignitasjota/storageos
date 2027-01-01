import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { isRecoveryMode, RECOVERY_MODE_MESSAGE } from '../../../common/recovery/recovery-mode';
import { isStaging } from '../../../common/staging/staging';

import { GatewayLockProvider } from './gateway-lock.provider';
import { HttpLockProvider } from './http-lock.provider';
import { LockProvider, type OpenLockResult } from './lock-provider';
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

/** En modo recuperación ninguna orden llega a la puerta, sea cual sea el equipo. */
class RecoveryLockProvider extends LockProvider {
  readonly name = 'recovery';

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  open(): Promise<OpenLockResult> {
    return Promise.resolve({ dispatched: false, message: RECOVERY_MODE_MESSAGE });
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
  private readonly frozen = new RecoveryLockProvider();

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
    if (isRecoveryMode()) return this.frozen;
    // En staging, ninguna puerta es de verdad.
    if (isStaging()) return this.byName.stub as LockProvider;
    if (provider) return this.byName[provider] ?? this.retired;
    return this.byName[this.defaultName] ?? (this.byName.stub as LockProvider);
  }
}
