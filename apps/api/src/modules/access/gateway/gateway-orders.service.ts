import { Injectable } from '@nestjs/common';
import {
  accessWindowsFrom,
  type GatewayOrderDto,
  type GatewayResultsInput,
} from '@storageos/shared';

import { CryptoService } from '../../../common/crypto/crypto.service';
import { PrismaService } from '../../database/prisma.service';

import { type DesiredCode, desiredCodes, type PlanOrder, planOrders } from './gateway-plan';
import { KeypadNumbersService } from './keypad-numbers.service';

import type { GatewayIdentity } from './gateway.guard';
import type { Prisma } from '@storageos/database';

/** Cuántas órdenes se mandan de una vez. */
const BATCH = 100;
/** Lo que se ve en un código enviado a una controladora que aún no ha contestado. */
const UNCONFIRMED_NOTE = 'Enviado; la controladora aún no lo ha confirmado';

/**
 * Órdenes de un gateway. Todo se filtra por su identidad: negocio por RLS y centro por
 * `gatewayId`.
 */
@Injectable()
export class GatewayOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly keypad: KeypadNumbersService,
  ) {}

  /** Calcula qué falta en las controladoras del gateway y devuelve lo que tiene que hacer. */
  next(gw: GatewayIdentity, now = new Date()): Promise<GatewayOrderDto[]> {
    return this.prisma.withTenant(async (tx) => {
      // Dos preguntas a la vez (una reconexión) calcularían lo mismo dos veces.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('gateway'), hashtext(${gw.id}))`;
      const controllers = await tx.accessController.findMany({
        where: { gatewayId: gw.id },
        select: {
          id: true,
          doors: {
            where: { isActive: true, facilityId: gw.facilityId },
            select: { id: true, controllerDoor: true, facilityId: true, unitId: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      if (controllers.length === 0) return [];
      const credentials = await tx.accessCredential.findMany({
        where: {
          status: 'active',
          method: { in: ['pin', 'rfid'] },
          OR: [
            { allowedFacilityIds: { isEmpty: true } },
            { allowedFacilityIds: { has: gw.facilityId } },
          ],
        },
      });
      // Cada PIN va con su número de usuario de este local.
      const numbers = await this.keypad.ensure(tx, gw.tenantId, gw.facilityId, credentials);
      const desired = new Map<string, Map<string, DesiredCode>>();
      for (const c of controllers) {
        const doors = c.doors.flatMap((d) =>
          d.controllerDoor === null
            ? []
            : [{ door: d.controllerDoor, facilityId: d.facilityId, unitId: d.unitId }],
        );
        const codes = desiredCodes(credentials, doors, now, numbers);
        desired.set(c.id, codes);
        await this.plan(tx, gw.tenantId, c.id, codes, now);
      }

      const ids = controllers.map((c) => c.id);
      await tx.accessOrder.updateMany({
        where: {
          controllerId: { in: ids },
          kind: 'open',
          status: 'pending',
          expiresAt: { lte: now },
        },
        data: { status: 'expired', finishedAt: now },
      });
      const pending = await tx.accessOrder.findMany({
        where: { controllerId: { in: ids }, status: 'pending' },
        // Abrir no espera a que acaben cien códigos.
        orderBy: [
          { expiresAt: { sort: 'asc', nulls: 'last' } },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        take: BATCH,
      });
      if (pending.length === 0) return [];
      await tx.accessOrder.updateMany({
        where: { id: { in: pending.map((o) => o.id) }, sentAt: null },
        data: { sentAt: now },
      });
      const deviceOf = new Map(
        controllers.flatMap((c) => c.doors.map((d) => [`${c.id}:${d.controllerDoor}`, d.id])),
      );
      // Desde que sale, el código puede estar en la puerta: hasta que se confirme que se
      // ha quitado, el trastero no se vuelve a alquilar (`pending-access-revocation`).
      await tx.accessCredentialSync.createMany({
        data: pending.flatMap((o) =>
          o.kind === 'put' && o.credentialId
            ? o.doors.flatMap((door) => {
                const deviceId = deviceOf.get(`${o.controllerId}:${door}`);
                return deviceId
                  ? [
                      {
                        tenantId: gw.tenantId,
                        credentialId: o.credentialId as string,
                        deviceId,
                        hardwareRef: o.ref as string,
                        lastError: UNCONFIRMED_NOTE,
                      },
                    ]
                  : [];
              })
            : [],
        ),
        skipDuplicates: true,
      });
      return pending.flatMap((o) => {
        const order = this.toDto(o, desired.get(o.controllerId), gw.tenantId, now);
        return order ? [order] : [];
      });
    }, gw.tenantId);
  }

  private async plan(
    tx: Prisma.TransactionClient,
    tenantId: string,
    controllerId: string,
    desired: Map<string, DesiredCode>,
    now: Date,
  ): Promise<void> {
    const last = await tx.$queryRaw<PlanOrder[]>`
      SELECT DISTINCT ON (ref) id, ref, kind, status, fingerprint, finished_at AS "finishedAt"
      FROM access_orders
      WHERE controller_id = ${controllerId}::uuid AND kind <> 'open' AND status <> 'superseded'
      ORDER BY ref, created_at DESC, id DESC`;
    const sent = await tx.$queryRaw<{ ref: string; kind: string; credentialId: string | null }[]>`
      SELECT DISTINCT ON (ref) ref, kind, credential_id AS "credentialId"
      FROM access_orders
      WHERE controller_id = ${controllerId}::uuid AND kind <> 'open' AND sent_at IS NOT NULL
      ORDER BY ref, created_at DESC, id DESC`;
    const { create, supersede } = planOrders(
      desired,
      new Map(last.map((o) => [o.ref, o])),
      new Map(sent.map((o) => [o.ref, o])),
      now,
    );
    if (supersede.length > 0) {
      await tx.accessOrder.updateMany({
        where: { id: { in: supersede } },
        data: { status: 'superseded', finishedAt: now },
      });
    }
    if (create.length > 0) {
      await tx.accessOrder.createMany({
        data: create.map((o) =>
          o.kind === 'put'
            ? {
                tenantId,
                controllerId,
                kind: 'put',
                ref: o.code.ref,
                credentialId: o.code.credential.id,
                fingerprint: o.code.fingerprint,
                doors: o.code.doors,
              }
            : { tenantId, controllerId, kind: 'remove', ref: o.ref, credentialId: o.credentialId },
        ),
      });
    }
  }

  private toDto(
    o: {
      id: string;
      kind: string;
      controllerId: string;
      ref: string | null;
      doors: number[];
      expiresAt: Date | null;
    },
    desired: Map<string, DesiredCode> | undefined,
    tenantId: string,
    now: Date,
  ): GatewayOrderDto | null {
    const base = { id: o.id, controllerId: o.controllerId };
    if (o.kind === 'open') {
      return {
        ...base,
        kind: 'open',
        door: o.doors[0] as number,
        expiresInMs: Math.max(0, (o.expiresAt?.getTime() ?? 0) - now.getTime()),
      };
    }
    if (o.kind === 'remove') return { ...base, kind: 'remove', ref: o.ref as string };
    // El PIN no se guarda en la orden: se saca ahora de la credencial.
    const code = desired?.get(o.ref as string);
    if (!code) return null;
    const c = code.credential;
    return {
      ...base,
      kind: 'put',
      code: {
        ref: code.ref,
        pin:
          c.method === 'pin' && c.secretEncrypted
            ? this.crypto.decryptString(c.secretEncrypted, tenantId)
            : null,
        doors: code.doors,
        validFrom: c.validFrom?.toISOString() ?? null,
        validUntil: c.expiresAt?.toISOString() ?? null,
        windows: accessWindowsFrom(c.allowedHours),
        bypassCurfew: c.bypassCurfew,
        usesLeft: c.maxUses === null ? null : Math.max(0, c.maxUses - c.usesCount),
      },
    };
  }

  /** Lo que ha pasado con cada orden. Repetir un resultado no cambia nada. */
  async results(gw: GatewayIdentity, input: GatewayResultsInput): Promise<{ accepted: number }> {
    const now = new Date();
    return this.prisma.withTenant(async (tx) => {
      let accepted = 0;
      for (const r of input.results) {
        const order = await tx.accessOrder.findFirst({
          where: { id: r.id, controller: { gatewayId: gw.id } },
        });
        if (!order) continue;
        const claimed = await tx.accessOrder.updateMany({
          where: {
            id: order.id,
            status: {
              in:
                r.status === 'delivered'
                  ? ['pending']
                  : order.kind === 'open'
                    ? // Aunque ya no se esperara: es lo que pasó en la puerta.
                      ['pending', 'delivered', 'unconfirmed', 'expired']
                    : ['pending', 'delivered'],
            },
          },
          data: {
            status: r.status,
            ...(r.status === 'delivered'
              ? { deliveredAt: now }
              : { finishedAt: now, error: r.error ?? null }),
          },
        });
        if (claimed.count === 0) continue;
        accepted += 1;
        if (order.kind !== 'open' && r.status !== 'delivered') {
          await this.settleCode(tx, gw.tenantId, order, r.status, r.error ?? null, now);
        }
      }
      return { accepted };
    }, gw.tenantId);
  }

  /** Deja en `access_credential_sync` lo que de verdad hay en la controladora. */
  private async settleCode(
    tx: Prisma.TransactionClient,
    tenantId: string,
    order: {
      controllerId: string;
      kind: string;
      ref: string | null;
      credentialId: string | null;
      doors: number[];
    },
    status: 'applied' | 'failed' | 'unconfirmed',
    error: string | null,
    now: Date,
  ): Promise<void> {
    const ref = order.ref as string;
    const where = { hardwareRef: ref, device: { controllerId: order.controllerId } };
    if (status !== 'applied') {
      await tx.accessCredentialSync.updateMany({
        where,
        data: { lastError: error ?? 'La controladora no lo ha confirmado' },
      });
      return;
    }
    if (order.kind === 'remove') {
      await tx.accessCredentialSync.deleteMany({ where });
      return;
    }
    const devices = await tx.accessDevice.findMany({
      where: { controllerId: order.controllerId, controllerDoor: { in: order.doors } },
      select: { id: true },
    });
    const deviceIds = devices.map((d) => d.id);
    // Puertas que ya no abre, o la misma tarjeta que antes era de otro.
    await tx.accessCredentialSync.deleteMany({
      where: {
        ...where,
        OR: [
          { deviceId: { notIn: deviceIds } },
          ...(order.credentialId ? [{ credentialId: { not: order.credentialId } }] : []),
        ],
      },
    });
    if (!order.credentialId) return;
    const data = { hardwareRef: ref, state: 'active', lastError: null, syncedAt: now };
    for (const deviceId of deviceIds) {
      await tx.accessCredentialSync.upsert({
        where: { credentialId_deviceId: { credentialId: order.credentialId, deviceId } },
        create: { tenantId, credentialId: order.credentialId, deviceId, ...data },
        update: data,
      });
    }
  }
}
