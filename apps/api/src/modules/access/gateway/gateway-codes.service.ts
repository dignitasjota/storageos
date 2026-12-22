import { Injectable, NotFoundException } from '@nestjs/common';
import {
  type AccessCodeDoorDto,
  type AccessGatewayDto,
  GATEWAY_OFFLINE_SECONDS,
  GATEWAY_SET_CLOCK_TTL_SECONDS,
} from '@storageos/shared';

import { sanitizeControllerError } from '../../../common/controller-error';
import { assertFacilityAllowed } from '../../../common/facility-scope';
import { holderNameOf, syncRowShouldExist } from '../../../common/pending-access-revocation';
import { PrismaService } from '../../database/prisma.service';

import {
  codeRef,
  countPending,
  DELIVERED_STALE_MS,
  desiredCodes,
  isScheduled,
  isStaleDelivered,
  PLAN_CREDENTIAL_SELECT,
  type PlanCredential,
  reachesFacility,
} from './gateway-plan';
import { GatewaySignalService } from './gateway-signal.service';
import { type KeypadCredential, KeypadNumbersService } from './keypad-numbers.service';

import type { Prisma } from '@storageos/database';

interface LastOrder {
  controllerId: string;
  ref: string;
  kind: string;
  status: string;
  fingerprint: string | null;
  error: string | null;
  finishedAt: Date | null;
  deliveredAt: Date | null;
  credentialId: string | null;
}

/** Lo que espera quien pulsa «Reintentar» al quitar un acceso. */
const RETRY_WAIT_MS = 8_000;
const MAX_ISSUES = 20;
const MAX_UNKNOWN = 50;
const BAD = new Set(['failed', 'unconfirmed']);

/** Con problemas: rechazada, sin confirmar, o recogida y sin noticias (salvo si espera su hora). */
function isBad(o: LastOrder, scheduled: Set<string>, now: Date): boolean {
  if (BAD.has(o.status)) return true;
  return isStaleDelivered(o, now) && !(o.credentialId && scheduled.has(o.credentialId));
}

/**
 * Número de cada PIN en cada local, sin dar ninguno nuevo. El que aún no tiene (se le da
 * cuando pregunta el gateway) lleva uno provisional negativo: cuenta como «en camino» y no
 * coincide con ninguna orden.
 */
function withProvisional(
  numbers: Map<string, Map<string, number>>,
  credentials: Pick<PlanCredential, 'id' | 'method' | 'secretEncrypted' | 'allowedFacilityIds'>[],
): Map<string, Map<string, number>> {
  for (const [facilityId, local] of numbers) {
    let next = -1;
    for (const c of credentials) {
      if (c.method !== 'pin' || !c.secretEncrypted || local.has(c.id)) continue;
      if (!reachesFacility(c, facilityId)) continue;
      local.set(c.id, next--);
    }
  }
  return numbers;
}

const HOLDER = {
  holderName: true,
  label: true,
  customer: { select: { firstName: true, lastName: true, companyName: true } },
} satisfies Prisma.AccessCredentialSelect;

/** En qué puertas está de verdad cada código, y qué tal va el gateway de cada local. */
@Injectable()
export class GatewayCodesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly signal: GatewaySignalService,
    private readonly keypad: KeypadNumbersService,
  ) {}

  private online(lastSeenAt: Date | null): boolean {
    return !!lastSeenAt && Date.now() - lastSeenAt.getTime() < GATEWAY_OFFLINE_SECONDS * 1000;
  }

  /** La orden de código más nueva de cada referencia, sin contar las sustituidas. */
  private lastOrders(
    tx: Prisma.TransactionClient,
    controllerIds: string[],
    refs?: string[],
  ): Promise<LastOrder[]> {
    if (controllerIds.length === 0 || refs?.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<LastOrder[]>`
      SELECT DISTINCT ON (controller_id, ref)
             controller_id AS "controllerId", ref, kind, status, fingerprint, error,
             finished_at AS "finishedAt", COALESCE(delivered_at, created_at) AS "deliveredAt",
             credential_id AS "credentialId"
      FROM access_orders
      WHERE controller_id = ANY(${controllerIds}::uuid[])
        AND (${refs ?? null}::text[] IS NULL OR ref = ANY(${refs ?? null}::text[]))
        AND kind IN ('put', 'remove') AND status <> 'superseded'
      ORDER BY controller_id, ref, created_at DESC, id DESC`;
  }

  private liveCredentials(tx: Prisma.TransactionClient) {
    const now = new Date();
    return tx.accessCredential.findMany({
      where: {
        status: 'active',
        method: { in: ['pin', 'rfid'] },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: PLAN_CREDENTIAL_SELECT,
    });
  }

  /** Números para contar y enseñar: se leen, nunca se dan aquí. */
  private async numbersFor(
    tx: Prisma.TransactionClient,
    facilityIds: string[],
    credentials: Pick<PlanCredential, 'id' | 'method' | 'secretEncrypted' | 'allowedFacilityIds'>[],
  ): Promise<Map<string, Map<string, number>>> {
    return withProvisional(await this.keypad.lookupMany(tx, facilityIds, credentials), credentials);
  }

  private scheduledIds(credentials: PlanCredential[]): Set<string> {
    const now = new Date();
    return new Set(credentials.filter((c) => isScheduled(c, now)).map((c) => c.id));
  }

  private pendingIn(
    controllerId: string,
    doors: {
      isActive: boolean;
      controllerDoor: number | null;
      facilityId: string;
      unitId: string | null;
    }[],
    credentials: PlanCredential[],
    orders: LastOrder[],
    numbers: Map<string, Map<string, number>>,
  ): number {
    return countPending(
      desiredCodes(
        credentials,
        doors.flatMap((d) =>
          d.isActive && d.controllerDoor !== null ? [{ ...d, door: d.controllerDoor }] : [],
        ),
        undefined,
        numbers.get(doors[0]?.facilityId ?? ''),
      ),
      orders.filter((o) => o.controllerId === controllerId),
    );
  }

  /** Códigos en camino y con problemas de cada controladora del negocio. */
  counts(tenantId: string): Promise<Map<string, { pending: number; failed: number }>> {
    return this.prisma.withTenant(async (tx) => {
      const controllers = await tx.accessController.findMany({
        select: {
          id: true,
          doors: {
            select: { isActive: true, controllerDoor: true, facilityId: true, unitId: true },
          },
        },
      });
      const orders = await this.lastOrders(
        tx,
        controllers.map((c) => c.id),
      );
      const credentials = controllers.length > 0 ? await this.liveCredentials(tx) : [];
      const numbers = await this.numbersFor(
        tx,
        controllers.flatMap((c) => c.doors.map((d) => d.facilityId)),
        credentials,
      );
      const scheduled = this.scheduledIds(credentials);
      const now = new Date();
      return new Map(
        controllers.map((c) => [
          c.id,
          {
            pending: this.pendingIn(c.id, c.doors, credentials, orders, numbers),
            failed: orders.filter((o) => o.controllerId === c.id && isBad(o, scheduled, now))
              .length,
          },
        ]),
      );
    }, tenantId);
  }

  /** Gateways de los locales que puede ver quien pregunta. */
  list(tenantId: string, facilityIds: string[] | null): Promise<AccessGatewayDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const gateways = await tx.gateway.findMany({
        where: {
          facility: { deletedAt: null },
          ...(facilityIds ? { facilityId: { in: facilityIds } } : {}),
        },
        include: {
          facility: { select: { name: true } },
          controllers: {
            orderBy: { createdAt: 'asc' },
            include: {
              doors: {
                orderBy: { controllerDoor: 'asc' },
                select: {
                  name: true,
                  isActive: true,
                  controllerDoor: true,
                  facilityId: true,
                  unitId: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      const orders = await this.lastOrders(
        tx,
        gateways.flatMap((g) => g.controllers.map((c) => c.id)),
      );
      const credentials = await this.liveCredentials(tx);
      const numbers = await this.numbersFor(
        tx,
        gateways.map((g) => g.facilityId),
        credentials,
      );
      const scheduled = this.scheduledIds(credentials);
      const now = new Date();
      const bad = orders.filter((o) => isBad(o, scheduled, now));
      const controllerIds = gateways.flatMap((g) => g.controllers.map((c) => c.id));
      const unknown = await tx.accessControllerUnknownRef.findMany({
        where: { controllerId: { in: controllerIds } },
        orderBy: [{ firstSeenAt: 'asc' }, { ref: 'asc' }],
        select: { controllerId: true, ref: true, firstSeenAt: true },
      });
      // La última orden de poner en hora de cada controladora, para ver cómo acabó.
      const clockOrders = controllerIds.length
        ? await tx.$queryRaw<
            { controllerId: string; status: string; at: Date; error: string | null }[]
          >`
            SELECT DISTINCT ON (controller_id) controller_id AS "controllerId", status,
                   COALESCE(finished_at, created_at) AS at, error
            FROM access_orders
            WHERE controller_id = ANY(${controllerIds}::uuid[]) AND kind = 'set_clock'
            ORDER BY controller_id, created_at DESC, id DESC`
        : [];
      const holders = new Map(
        (
          await tx.accessCredential.findMany({
            where: { id: { in: bad.flatMap((o) => (o.credentialId ? [o.credentialId] : [])) } },
            select: { id: true, ...HOLDER },
          })
        ).map((c) => [c.id, holderNameOf(c)]),
      );
      return gateways.map((g) => {
        const online = !!g.publicKey && this.online(g.lastSeenAt);
        return {
          id: g.id,
          facilityId: g.facilityId,
          facilityName: g.facility.name,
          name: g.name,
          state: !g.publicKey ? 'not_installed' : online ? 'online' : 'offline',
          lastSeenAt: g.lastSeenAt?.toISOString() ?? null,
          commissionedAt: g.commissionedAt?.toISOString() ?? null,
          controllers: g.controllers.map((c) => {
            const own = bad.filter((o) => o.controllerId === c.id);
            return {
              id: c.id,
              name: c.name,
              isOnline: online && c.isOnline,
              lastError: sanitizeControllerError(c.lastError),
              doors: c.doors.filter((d) => d.isActive).map((d) => d.name),
              clockOffsetSeconds: c.clockOffsetSeconds,
              clockCheckedAt: c.clockCheckedAt?.toISOString() ?? null,
              clockOrder: (() => {
                const o = clockOrders.find((x) => x.controllerId === c.id);
                if (!o) return null;
                // Una orden que nadie recogió a tiempo cuenta como caducada.
                const stale =
                  (o.status === 'pending' || o.status === 'delivered') &&
                  now.getTime() - o.at.getTime() > GATEWAY_SET_CLOCK_TTL_SECONDS * 1000;
                return {
                  status: (stale ? 'expired' : o.status) as NonNullable<
                    AccessGatewayDto['controllers'][number]['clockOrder']
                  >['status'],
                  at: o.at.toISOString(),
                  error: sanitizeControllerError(o.error),
                };
              })(),
              foundAddress: c.foundAddress,
              certChanged: c.certChanged,
              unknownCount: unknown.filter((u) => u.controllerId === c.id).length,
              unknownRefs: unknown
                .filter((u) => u.controllerId === c.id)
                .slice(0, MAX_UNKNOWN)
                .map((u) => ({ ref: u.ref, firstSeenAt: u.firstSeenAt.toISOString() })),
              codesPending: this.pendingIn(c.id, c.doors, credentials, orders, numbers),
              codesFailed: own.length,
              issues: own.slice(0, MAX_ISSUES).map((o) => ({
                credentialId: o.credentialId,
                holderName: (o.credentialId && holders.get(o.credentialId)) || 'Acceso borrado',
                error: sanitizeControllerError(o.error) ?? 'La controladora no lo ha confirmado',
              })),
            };
          }),
        };
      });
    }, tenantId);
  }

  /** Vuelve a mandar ya lo que una controladora rechazó o no confirmó. */
  async retry(
    tenantId: string,
    gatewayId: string,
    facilityScope: string[] | null,
  ): Promise<{ retried: number }> {
    const retried = await this.prisma.withTenant(async (tx) => {
      const gateway = await tx.gateway.findFirst({
        where: { id: gatewayId },
        select: { facilityId: true, controllers: { select: { id: true } } },
      });
      if (!gateway) {
        throw new NotFoundException({
          code: 'gateway_not_found',
          message: 'Gateway no encontrado',
        });
      }
      assertFacilityAllowed(facilityScope, gateway.facilityId);
      return this.forget(
        tx,
        gateway.controllers.map((c) => c.id),
      );
    }, tenantId);
    if (retried > 0) this.signal.wake(tenantId);
    return { retried };
  }

  /** Lo fallido deja de contar: la siguiente vez que el gateway pregunte, se le pide otra vez. */
  private async forget(
    tx: Prisma.TransactionClient,
    controllerIds: string[],
    ref?: string,
  ): Promise<number> {
    const stale = new Date(Date.now() - DELIVERED_STALE_MS);
    const { count } = await tx.accessOrder.updateMany({
      where: {
        controllerId: { in: controllerIds },
        kind: { in: ['put', 'remove'] },
        OR: [
          { status: { in: ['failed', 'unconfirmed'] } },
          // Recogida y sin noticias: se vuelve a mandar también.
          { status: 'delivered', deliveredAt: { lt: stale } },
        ],
        ...(ref ? { ref } : {}),
      },
      data: { status: 'superseded' },
    });
    return count;
  }

  /**
   * Quitar ya un acceso que sigue en una puerta, sin esperar al siguiente reintento.
   * Devuelve si la controladora lo ha confirmado a tiempo.
   */
  async retryRemoval(tenantId: string, syncId: string): Promise<boolean> {
    const controllerId = await this.prisma.withTenant(async (tx) => {
      const row = await tx.accessCredentialSync.findFirst({
        where: { id: syncId },
        select: { hardwareRef: true, device: { select: { controllerId: true } } },
      });
      const id = row?.device.controllerId;
      if (!row || !id) return null;
      await this.forget(tx, [id], row.hardwareRef);
      return id;
    }, tenantId);
    if (!controllerId) return false;
    this.signal.wake(tenantId);
    const gateway = await this.prisma.withTenant(
      (tx) =>
        tx.accessController.findFirst({
          where: { id: controllerId },
          select: { isOnline: true, gateway: { select: { lastSeenAt: true } } },
        }),
      tenantId,
    );
    // Sin conexión no hay nada que esperar: saldrá cuando vuelva.
    if (!gateway?.isOnline || !this.online(gateway.gateway.lastSeenAt)) return false;
    const deadline = Date.now() + RETRY_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const left = await this.prisma.withTenant(
        (tx) => tx.accessCredentialSync.count({ where: { id: syncId } }),
        tenantId,
      );
      if (left === 0) return true;
    }
    return false;
  }

  /** Puertas de un acceso, para el panel. */
  async doorsOfCredential(
    tenantId: string,
    credentialId: string,
    facilityScope: string[] | null,
  ): Promise<AccessCodeDoorDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const credential = await tx.accessCredential.findFirst({ where: { id: credentialId } });
      if (!credential) {
        throw new NotFoundException({
          code: 'credential_not_found',
          message: 'Credencial no encontrada',
        });
      }
      return (await this.doorsOf(tx, [credential], facilityScope)).get(credentialId) ?? [];
    }, tenantId);
  }

  /**
   * Cómo está cada acceso en las puertas que llevan los gateways. Las demás puertas
   * preguntan a TrasterOS en el momento, así que no hay nada que contar de ellas.
   */
  async doorsOf(
    tx: Prisma.TransactionClient,
    credentials: (PlanCredential & KeypadCredential)[],
    facilityScope: string[] | null = null,
    now = new Date(),
  ): Promise<Map<string, AccessCodeDoorDto[]>> {
    const out = new Map<string, AccessCodeDoorDto[]>();
    if (credentials.length === 0) return out;
    const controllers = await tx.accessController.findMany({
      where: {
        gateway: {
          facility: { deletedAt: null },
          ...(facilityScope ? { facilityId: { in: facilityScope } } : {}),
        },
      },
      select: {
        id: true,
        isOnline: true,
        gateway: {
          select: { facilityId: true, lastSeenAt: true, facility: { select: { name: true } } },
        },
        doors: {
          where: { isActive: true, controllerDoor: { not: null } },
          orderBy: { controllerDoor: 'asc' },
          select: { id: true, name: true, controllerDoor: true, facilityId: true, unitId: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (controllers.length === 0) return out;
    const numbers = await this.numbersFor(
      tx,
      controllers.map((c) => c.gateway.facilityId),
      credentials,
    );
    const orders = await this.lastOrders(
      tx,
      controllers.map((c) => c.id),
      credentials.flatMap((c) =>
        controllers.flatMap((ctl) => codeRef(c, numbers.get(ctl.gateway.facilityId)) ?? []),
      ),
    );
    const synced = await tx.accessCredentialSync.findMany({
      where: { credentialId: { in: credentials.map((c) => c.id) }, hardwareRef: { not: '' } },
      select: { credentialId: true, deviceId: true, lastError: true },
    });

    for (const credential of credentials) {
      const list: AccessCodeDoorDto[] = [];
      for (const controller of controllers) {
        const local = numbers.get(controller.gateway.facilityId);
        const ref = codeRef(credential, local);
        const doors = controller.doors.map((d) => ({ ...d, door: d.controllerDoor as number }));
        const desired = ref ? desiredCodes([credential], doors, now, local).get(ref) : undefined;
        const order = orders.find((o) => o.controllerId === controller.id && o.ref === ref);
        const reason = !this.online(controller.gateway.lastSeenAt)
          ? ('gateway_offline' as const)
          : controller.isOnline
            ? null
            : ('controller_offline' as const);
        for (const door of doors) {
          const base = {
            deviceId: door.id,
            doorName: door.name,
            facilityName: controller.gateway.facility.name,
            since: null,
            reason: null,
            error: null,
          };
          const row = synced.find(
            (s) => s.credentialId === credential.id && s.deviceId === door.id,
          );
          if (desired?.doors.includes(door.door)) {
            const current = order?.kind === 'put' && order.fingerprint === desired.fingerprint;
            if (current && order.status === 'applied') {
              list.push({
                ...base,
                state: 'active',
                since: order.finishedAt?.toISOString() ?? null,
              });
            } else if (current && order.status === 'failed') {
              list.push({ ...base, state: 'failed', error: sanitizeControllerError(order.error) });
            } else if (current && order.status === 'delivered' && isScheduled(credential, now)) {
              list.push({ ...base, state: 'scheduled' });
            } else {
              list.push({
                ...base,
                state: 'waiting',
                reason,
                error: current ? sanitizeControllerError(order.error) : null,
              });
            }
          } else if (row) {
            list.push({
              ...base,
              state: 'removing',
              reason,
              error: sanitizeControllerError(row.lastError),
            });
          } else if (
            !ref &&
            credential.status === 'active' &&
            syncRowShouldExist(credential, door)
          ) {
            list.push({ ...base, state: 'unsupported' });
          }
        }
      }
      if (list.length > 0) out.set(credential.id, list);
    }
    return out;
  }
}
