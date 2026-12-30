import { Injectable } from '@nestjs/common';
import { GATEWAY_OFFLINE_SECONDS, GATEWAY_OPEN_TTL_SECONDS } from '@storageos/shared';

import { assertRecoveryExternalAllowed } from '../../../common/recovery/recovery-gate';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { GatewaySignalService } from '../gateway/gateway-signal.service';

import {
  LockProvider,
  type OpenLockArgs,
  type OpenLockResult,
  type PingLockResult,
} from './lock-provider';

/** Lo que espera quien pulsa «Abrir». */
const WAIT_MS = 10_000;
const CHECK_EVERY_MS = 250;

/** Puerta de una controladora que lleva un gateway: se le manda una orden y se espera. */
@Injectable()
export class GatewayLockProvider extends LockProvider {
  readonly name = 'gateway';

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly signal: GatewaySignalService,
  ) {
    super();
  }

  async start(): Promise<void> {
    // Nada que conectar: es el gateway quien llama.
  }

  async stop(): Promise<void> {}

  private async door(args: OpenLockArgs) {
    const device = await this.admin.accessDevice.findFirst({
      where: { id: args.deviceId, tenantId: args.tenantId },
      select: {
        controllerDoor: true,
        controller: {
          select: { id: true, isOnline: true, gateway: { select: { lastSeenAt: true } } },
        },
      },
    });
    if (!device?.controller || device.controllerDoor === null) return null;
    const seen = device.controller.gateway.lastSeenAt?.getTime() ?? 0;
    return {
      controllerId: device.controller.id,
      door: device.controllerDoor,
      gatewayOnline: Date.now() - seen < GATEWAY_OFFLINE_SECONDS * 1000,
      controllerOnline: device.controller.isOnline,
    };
  }

  async open(args: OpenLockArgs): Promise<OpenLockResult> {
    assertRecoveryExternalAllowed(`la apertura por ${this.name} de ${args.deviceId}`);
    const target = await this.door(args);
    if (!target) return { dispatched: false, message: 'La puerta no está conectada' };
    if (!target.gatewayOnline) {
      return { dispatched: false, message: 'El gateway del local no tiene conexión' };
    }
    const order = await this.admin.accessOrder.create({
      data: {
        tenantId: args.tenantId,
        controllerId: target.controllerId,
        kind: 'open',
        doors: [target.door],
        expiresAt: new Date(Date.now() + GATEWAY_OPEN_TTL_SECONDS * 1000),
      },
      select: { id: true },
    });
    this.signal.wake(args.tenantId);
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CHECK_EVERY_MS));
      const now = await this.admin.accessOrder.findUnique({
        where: { id: order.id },
        select: { status: true, error: true },
      });
      if (now?.status === 'applied') return { dispatched: true };
      if (now && !['pending', 'delivered'].includes(now.status)) {
        return { dispatched: false, message: now.error ?? 'La puerta no ha contestado' };
      }
    }
    // Quien esperaba ya se ha ido: que no se abra la puerta más tarde.
    const finishedAt = new Date();
    const unsent = await this.admin.accessOrder.updateMany({
      where: { id: order.id, status: 'pending', sentAt: null },
      data: { status: 'expired', finishedAt },
    });
    if (unsent.count > 0) {
      return { dispatched: false, message: 'El gateway del local no ha contestado' };
    }
    await this.admin.accessOrder.updateMany({
      where: { id: order.id, status: { in: ['pending', 'delivered'] } },
      data: { status: 'unconfirmed', finishedAt },
    });
    const last = await this.admin.accessOrder.findUnique({
      where: { id: order.id },
      select: { status: true },
    });
    return last?.status === 'applied'
      ? { dispatched: true }
      : { dispatched: false, message: 'La puerta no ha confirmado la apertura' };
  }

  override async ping(args: OpenLockArgs): Promise<PingLockResult> {
    assertRecoveryExternalAllowed(`la comprobación del gateway de ${args.deviceId}`);
    const target = await this.door(args);
    return {
      supported: true,
      online: !!target && target.gatewayOnline && target.controllerOnline,
    };
  }
}
