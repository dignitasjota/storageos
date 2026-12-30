import { Injectable, Logger } from '@nestjs/common';

import { assertRecoveryExternalAllowed } from '../../../common/recovery/recovery-gate';

import {
  LockProvider,
  type OpenLockArgs,
  type OpenLockResult,
  type PingLockResult,
} from './lock-provider';

/**
 * Stub que solo loggea. Util en dev/test donde no hay hardware. La
 * persistencia del intento sigue siendo responsabilidad del verify service.
 */
@Injectable()
export class StubLockProvider extends LockProvider {
  private readonly logger = new Logger(StubLockProvider.name);

  get name(): string {
    return 'stub';
  }

  async open(args: OpenLockArgs): Promise<OpenLockResult> {
    assertRecoveryExternalAllowed(`la apertura por ${this.name} de ${args.deviceId}`);
    this.logger.warn(`[lock_stub] tenant=${args.tenantId} device=${args.deviceId} open dispatched`);
    return { dispatched: true, message: 'stub' };
  }

  override async close(args: OpenLockArgs): Promise<OpenLockResult> {
    assertRecoveryExternalAllowed(`el cierre por stub de ${args.deviceId}`);
    this.logger.warn(
      `[lock_stub] tenant=${args.tenantId} device=${args.deviceId} close dispatched`,
    );
    return { dispatched: true, message: 'stub' };
  }

  override async ping(): Promise<PingLockResult> {
    assertRecoveryExternalAllowed('la comprobación de un equipo (stub)');
    return { supported: true, online: true };
  }

  async start(): Promise<void> {
    // sin estado
  }

  async stop(): Promise<void> {
    // sin estado
  }
}
