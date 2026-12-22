import { Injectable } from '@nestjs/common';
import {
  accessWindowsFrom,
  GATEWAY_SUPPORT_ORDER_KINDS,
  type GatewayOrderDto,
  type GatewayResultsInput,
} from '@storageos/shared';

import { sanitizeControllerError } from '../../../common/controller-error';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { holderNameOf } from '../../../common/pending-access-revocation';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';

import {
  type DesiredCode,
  desiredCodes,
  PLAN_CREDENTIAL_SELECT,
  type PlanOrder,
  planOrders,
  reachingFacilityWhere,
} from './gateway-plan';
import { KeypadNumbersService } from './keypad-numbers.service';

import type { GatewayIdentity } from './gateway.guard';
import type { Prisma } from '@storageos/database';

/** Cuántas órdenes se mandan de una vez. */
const BATCH = 100;
/** Órdenes de un solo intento que caducan si el gateway no las recoge a tiempo. */
const TRANSIENT_KINDS = ['open', 'set_clock', ...GATEWAY_SUPPORT_ORDER_KINDS];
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
    private readonly notifications: NotificationsService,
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
          isOnline: true,
          lastError: true,
          doors: {
            where: { isActive: true, facilityId: gw.facilityId },
            select: { id: true, controllerDoor: true, facilityId: true, unitId: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      if (controllers.length === 0) {
        // Sin controladoras aún se puede pedir reiniciar o los registros.
        return this.gatewayOnly(tx, gw, now);
      }
      const credentials = await tx.accessCredential.findMany({
        where: reachingFacilityWhere(gw.facilityId, now),
        select: PLAN_CREDENTIAL_SELECT,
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
        // Sin conexión = el gateway ha dicho que no le contesta. Una que aún no ha dicho nada
        // no se da por caída.
        const reachable = c.isOnline || c.lastError === null;
        await this.plan(tx, gw.tenantId, c.id, codes, now, reachable);
      }

      const ids = controllers.map((c) => c.id);
      // Las de soporte son del gateway entero o de una controladora suya.
      const mine = { OR: [{ controllerId: { in: ids } }, { gatewayId: gw.id }] };
      await tx.accessOrder.updateMany({
        where: {
          ...mine,
          kind: { in: TRANSIENT_KINDS },
          status: 'pending',
          expiresAt: { lte: now },
        },
        data: { status: 'expired', finishedAt: now },
      });
      const pending = await tx.accessOrder.findMany({
        where: { ...mine, status: 'pending' },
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
        const order = this.toDto(
          o,
          (o.controllerId && desired.get(o.controllerId)) || undefined,
          gw.tenantId,
          now,
        );
        return order ? [order] : [];
      });
    }, gw.tenantId);
  }

  /** Gateway sin controladoras: solo órdenes de todo el equipo. */
  private async gatewayOnly(
    tx: Prisma.TransactionClient,
    gw: GatewayIdentity,
    now: Date,
  ): Promise<GatewayOrderDto[]> {
    await tx.accessOrder.updateMany({
      where: {
        gatewayId: gw.id,
        kind: { in: TRANSIENT_KINDS },
        status: 'pending',
        expiresAt: { lte: now },
      },
      data: { status: 'expired', finishedAt: now },
    });
    const pending = await tx.accessOrder.findMany({
      where: { gatewayId: gw.id, status: 'pending' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
    });
    if (pending.length === 0) return [];
    await tx.accessOrder.updateMany({
      where: { id: { in: pending.map((o) => o.id) }, sentAt: null },
      data: { sentAt: now },
    });
    return pending.flatMap((o) => {
      const order = this.toDto(o, undefined, gw.tenantId, now);
      return order ? [order] : [];
    });
  }

  private async plan(
    tx: Prisma.TransactionClient,
    tenantId: string,
    controllerId: string,
    desired: Map<string, DesiredCode>,
    now: Date,
    controllerOnline: boolean,
  ): Promise<void> {
    const last = await tx.$queryRaw<PlanOrder[]>`
      SELECT DISTINCT ON (ref) id, ref, kind, status, fingerprint, attempt,
             finished_at AS "finishedAt", COALESCE(delivered_at, created_at) AS "deliveredAt"
      FROM access_orders
      WHERE controller_id = ${controllerId}::uuid AND kind IN ('put', 'remove')
        AND status <> 'superseded'
      ORDER BY ref, created_at DESC, id DESC`;
    const sent = await tx.$queryRaw<{ ref: string; kind: string; credentialId: string | null }[]>`
      SELECT DISTINCT ON (ref) ref, kind, credential_id AS "credentialId"
      FROM access_orders
      WHERE controller_id = ${controllerId}::uuid AND kind IN ('put', 'remove')
        AND sent_at IS NOT NULL
      ORDER BY ref, created_at DESC, id DESC`;
    const { create, supersede } = planOrders(
      desired,
      new Map(last.map((o) => [o.ref, o])),
      new Map(sent.map((o) => [o.ref, o])),
      now,
      { controllerOnline },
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
                attempt: o.attempt,
              }
            : {
                tenantId,
                controllerId,
                kind: 'remove',
                ref: o.ref,
                credentialId: o.credentialId,
                attempt: o.attempt,
              },
        ),
      });
    }
  }

  private toDto(
    o: {
      id: string;
      kind: string;
      controllerId: string | null;
      ref: string | null;
      doors: number[];
      expiresAt: Date | null;
    },
    desired: Map<string, DesiredCode> | undefined,
    tenantId: string,
    now: Date,
  ): GatewayOrderDto | null {
    if (o.kind === 'support_restart' || o.kind === 'support_logs') {
      return {
        id: o.id,
        kind: o.kind,
        controllerId: null,
        expiresInMs: Math.max(0, (o.expiresAt?.getTime() ?? 0) - now.getTime()),
      };
    }
    // El resto cuelga de una controladora: sin ella no hay nada que hacer.
    if (o.controllerId === null) return null;
    const base = { id: o.id, controllerId: o.controllerId };
    const left = Math.max(0, (o.expiresAt?.getTime() ?? 0) - now.getTime());
    if (o.kind === 'support_probe') return { ...base, kind: 'support_probe', expiresInMs: left };
    if (o.kind === 'unlock_user' || o.kind === 'accept_cert') {
      return { ...base, kind: o.kind, ref: o.ref as string, expiresInMs: left };
    }
    if (o.kind === 'set_clock') {
      return {
        ...base,
        kind: 'set_clock',
        expiresInMs: Math.max(0, (o.expiresAt?.getTime() ?? 0) - now.getTime()),
      };
    }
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
    const { accepted, rejected } = await this.prisma.withTenant(
      async (tx) => {
        let accepted = 0;
        const rejected: { controllerId: string; credentialId: string; error: string | null }[] = [];
        for (const r of input.results) {
          const order = await tx.accessOrder.findFirst({
            where: {
              id: r.id,
              OR: [{ controller: { gatewayId: gw.id } }, { gatewayId: gw.id }],
            },
          });
          if (!order) continue;
          const claimed = await tx.accessOrder.updateMany({
            where: {
              id: order.id,
              status: {
                in:
                  r.status === 'delivered'
                    ? ['pending']
                    : TRANSIENT_KINDS.includes(order.kind)
                      ? // Aunque ya no se esperara: es lo que pasó en la puerta.
                        ['pending', 'delivered', 'unconfirmed', 'expired']
                      : ['pending', 'delivered'],
              },
            },
            data: {
              status: r.status,
              ...(r.status === 'delivered'
                ? { deliveredAt: now }
                : {
                    finishedAt: now,
                    error: r.error ?? null,
                    ...(r.detail !== undefined ? { detail: r.detail } : {}),
                  }),
            },
          });
          if (claimed.count === 0) continue;
          accepted += 1;
          if (order.kind === 'set_clock' && r.status === 'applied' && order.controllerId) {
            // Recién puesta en hora: el desfase vuelve a cero hasta la siguiente lectura.
            await tx.accessController.updateMany({
              where: { id: order.controllerId },
              data: { clockOffsetSeconds: 0, clockCheckedAt: now },
            });
          }
          if (order.kind === 'accept_cert' && r.status === 'applied' && order.controllerId) {
            // Aceptada la huella: el aviso del certificado nuevo se apaga hasta el siguiente cambio.
            await tx.accessController.updateMany({
              where: { id: order.controllerId, certFingerprint: order.ref },
              data: { certChanged: false, certFingerprint: null },
            });
          }
          if (
            (order.kind === 'put' || order.kind === 'remove') &&
            order.controllerId &&
            r.status !== 'delivered'
          ) {
            await this.settleCode(
              tx,
              gw.tenantId,
              { ...order, controllerId: order.controllerId },
              r.status,
              r.error ?? null,
              now,
            );
          }
          // El primer rechazo de un código se avisa en el acto; los siguientes, no.
          if (order.kind === 'put' && r.status === 'failed' && order.attempt === 1) {
            if (order.credentialId && order.controllerId) {
              rejected.push({
                controllerId: order.controllerId,
                credentialId: order.credentialId,
                error: r.error ?? null,
              });
            }
          }
        }
        return { accepted, rejected };
      },
      gw.tenantId,
      // Como `events`: una tanda grande con cien códigos no cabe en los 5 s por defecto.
      { timeout: 30_000 },
    );
    if (rejected.length > 0) await this.notifyRejected(gw, rejected);
    return { accepted };
  }

  /** Aviso al equipo: una controladora no ha aceptado un código. */
  private async notifyRejected(
    gw: GatewayIdentity,
    rejected: { controllerId: string; credentialId: string; error: string | null }[],
  ): Promise<void> {
    try {
      const [controllers, credentials] = await this.prisma.withTenant(
        (tx) =>
          Promise.all([
            tx.accessController.findMany({
              where: { id: { in: rejected.map((r) => r.controllerId) } },
              select: { id: true, name: true },
            }),
            tx.accessCredential.findMany({
              where: { id: { in: rejected.map((r) => r.credentialId) } },
              select: {
                id: true,
                holderName: true,
                label: true,
                customer: { select: { firstName: true, lastName: true, companyName: true } },
              },
            }),
          ]),
        gw.tenantId,
      );
      const names = new Map(controllers.map((c) => [c.id, c.name]));
      const holders = new Map(credentials.map((c) => [c.id, holderNameOf(c)]));
      const first = rejected[0]!;
      const holder = holders.get(first.credentialId) ?? 'un acceso';
      const controller = names.get(first.controllerId) ?? 'la controladora';
      const more = rejected.length > 1 ? ` y ${rejected.length - 1} más` : '';
      await this.notifications.create(gw.tenantId, {
        type: 'access.code_rejected',
        title: `${controller} no ha aceptado el código de ${holder}${more}`,
        body:
          `${sanitizeControllerError(first.error) ?? 'Sin detalle'}. ` +
          'Se vuelve a intentar solo, cada vez más espaciado; puedes reintentarlo ya desde Accesos.',
        link: '/access/devices',
        facilityId: gw.facilityId,
      });
    } catch {
      // El aviso es un extra: el resultado ya está guardado.
    }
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
      // Lo lee el negocio: sin la dirección interna de la controladora.
      await tx.accessCredentialSync.updateMany({
        where,
        data: {
          lastError: sanitizeControllerError(error) ?? 'La controladora no lo ha confirmado',
        },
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
