import { createHash } from 'node:crypto';

import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import {
  GATEWAY_SUPPORT_ORDER_KINDS,
  type GatewayConfigDto,
  type GatewayEnrolInput,
  type GatewayEnrolResultDto,
  type GatewayEventsInput,
  type GatewayOrdersDto,
  type GatewayStatusInput,
  type GatewayStatusResultDto,
} from '@storageos/shared';

import { PASS_VISIT_MINUTES } from '../../../common/access-pass';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { claimAlert } from '../../admin/alert-state';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { AccessAlertsService } from '../access-alerts.service';
import { AccessVerifyService } from '../access-verify.service';

import { GatewayAlertsService, type ImproperReason } from './gateway-alerts.service';
import { hashEnrolCode } from './gateway-code';
import { GatewayInventoryService } from './gateway-inventory.service';
import { GatewayOrdersService } from './gateway-orders.service';
import { GatewayReleasesService } from './gateway-releases.service';
import { GatewaySignalService } from './gateway-signal.service';
import { GatewaySupportService } from './gateway-support.service';
import {
  GATEWAY_DISK_LOW_MB,
  GATEWAY_DISK_OK_MB,
  GatewayWatchService,
} from './gateway-watch.service';
import { KeypadNumbersService } from './keypad-numbers.service';

import type { GatewayIdentity } from './gateway.guard';
import type { AccessMethod, AccessResult, Prisma } from '@storageos/database';

/** Un uso más antiguo que esto ya no merece un aviso al inquilino. */
const NOTIFY_WITHIN_MS = 60 * 60_000;
/** La apertura a distancia ya la apunta quien la pide: no se apunta otra vez. */
const REMOTE_MATCH_MS = 2 * 60_000;

/** Lo que le contesta la nube al programa del gateway. */
/** Lo que pone el gateway en `reason` cuando quita un código por PIN equivocados seguidos. */
const LOCKED_OUT = 'locked_out';
/** Rechazos en una puerta que ya no parecen despistes de inquilinos. */
const DOOR_SWEEP_FAILURES = 15;
const DOOR_SWEEP_MINUTES = 10;
/** Lo que dura ese bloqueo en el gateway. */
const LOCKED_OUT_MINUTES = 15;
/** Lo que se espera a la suscripción de avisos (Redis) antes de seguir sin ella. */
const SUBSCRIBE_TIMEOUT_MS = 2_000;
/** Sin avisos en vivo, cada cuánto se mira si hay órdenes durante la espera larga. */
const FALLBACK_POLL_MS = 3_000;

/** La suscripción, o un error si no llega a tiempo (Redis caído se queda colgado). */
function subscribeWithin(pending: Promise<() => void>, ms: number): Promise<() => void> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error('la suscripción no responde'));
    }, ms);
    pending.then(
      (stop) => {
        clearTimeout(timer);
        if (late) stop();
        else resolve(stop);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (!late) reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Un código con fecha de fin: hasta este margen después, aún no es una entrada indebida. */
const EXPIRY_GRACE_MS = 5 * 60_000;

/** El aviso de la hora atrasada de una controladora, como mucho una vez al día. */
const CLOCK_ALERT_MINUTES = 24 * 60;

@Injectable()
export class GatewayAgentService {
  private readonly logger = new Logger(GatewayAgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly orders: GatewayOrdersService,
    private readonly signal: GatewaySignalService,
    private readonly verify: AccessVerifyService,
    private readonly keypad: KeypadNumbersService,
    private readonly alerts: AccessAlertsService,
    private readonly releases: GatewayReleasesService,
    private readonly watch: GatewayWatchService,
    private readonly notifications: NotificationsService,
    private readonly inventory: GatewayInventoryService,
    private readonly gatewayAlerts: GatewayAlertsService,
    private readonly support: GatewaySupportService,
  ) {}

  /**
   * Da de alta el equipo con su código. Si la respuesta se perdió y lo repite con la
   * misma clave, vale; con otra clave, el código ya está gastado.
   */
  /**
   * El equipo no recuerda lo hecho: sus órdenes de códigos dejan de valer y el plan
   * parte de cero contra lo que llegó a salir (`sent_at`).
   */
  private async forgetCodeOrders(tx: Prisma.TransactionClient, gatewayId: string): Promise<void> {
    await tx.accessOrder.updateMany({
      where: {
        controller: { gatewayId },
        kind: { in: ['put', 'remove'] },
        status: { not: 'superseded' },
      },
      data: { status: 'superseded' },
    });
  }

  async enrol(input: GatewayEnrolInput): Promise<GatewayEnrolResultDto> {
    const now = new Date();
    const enrolCodeHash = hashEnrolCode(input.code);
    const invalid = () =>
      new UnauthorizedException({
        code: 'gateway_code_invalid',
        message: 'El código no es válido, ya se ha usado o ha caducado',
      });
    const found = await this.admin.gateway.findUnique({
      where: { enrolCodeHash },
      select: { id: true, tenantId: true },
    });
    if (!found) throw invalid();
    return this.prisma.withTenant(async (tx) => {
      const claimed = await tx.gateway.updateMany({
        where: {
          id: found.id,
          enrolCodeHash,
          enrolCodeExpiresAt: { gt: now },
          enrolCodeUsedAt: null,
        },
        data: {
          publicKey: input.publicKey,
          version: input.version,
          enrolledAt: now,
          enrolCodeUsedAt: now,
          lastSeenAt: now,
        },
      });
      if (claimed.count === 0) {
        const same = await tx.gateway.findFirst({
          where: {
            id: found.id,
            enrolCodeHash,
            enrolCodeExpiresAt: { gt: now },
            publicKey: input.publicKey,
          },
          select: { id: true },
        });
        if (!same) throw invalid();
        return { gatewayId: found.id };
      }
      // Equipo nuevo, disco nuevo: no sabe nada de lo que hizo el anterior. Se olvida todo lo
      // que estaba en marcha o hecho (poner y quitar) y el plan parte de cero contra lo que
      // llegó a salir (`sent_at`): vuelve a poner lo que debe estar y manda quitar lo demás,
      // también un código cortado mientras el equipo viejo estaba averiado.
      await this.forgetCodeOrders(tx, found.id);
      await tx.accessOrder.updateMany({
        where: {
          OR: [{ controller: { gatewayId: found.id } }, { gatewayId: found.id }],
          kind: { in: ['open', 'set_clock', ...GATEWAY_SUPPORT_ORDER_KINDS] },
          status: 'delivered',
        },
        data: { status: 'unconfirmed', finishedAt: now },
      });
      return { gatewayId: found.id };
    }, found.tenantId);
  }

  async config(gw: GatewayIdentity): Promise<GatewayConfigDto> {
    const { gateway, version } = await this.loadConfig(gw);
    const f = gateway.facility;
    return {
      version,
      name: gateway.name,
      timezone: f.timezone,
      curfew:
        f.accessCurfewEnabled && f.accessCurfewStart && f.accessCurfewEnd
          ? { start: f.accessCurfewStart, end: f.accessCurfewEnd }
          : null,
      visitMinutes: PASS_VISIT_MINUTES,
      controllers: gateway.controllers.map((c) => ({
        id: c.id,
        vendor: c.vendor as GatewayConfigDto['controllers'][number]['vendor'],
        name: c.name,
        address: c.address,
        username: c.username,
        password: this.crypto.decryptString(c.passwordEncrypted, gw.tenantId),
        doors: c.doors.flatMap((d) =>
          d.controllerDoor === null
            ? []
            : [{ door: d.controllerDoor, name: d.name, contact: d.doorContact }],
        ),
        eventCursor: c.eventCursor,
      })),
    };
  }

  private async loadConfig(gw: GatewayIdentity) {
    const gateway = await this.prisma.withTenant(
      (tx) =>
        tx.gateway.findUniqueOrThrow({
          where: { id: gw.id },
          select: {
            name: true,
            facility: {
              select: {
                timezone: true,
                accessCurfewEnabled: true,
                accessCurfewStart: true,
                accessCurfewEnd: true,
              },
            },
            controllers: {
              orderBy: { createdAt: 'asc' },
              select: {
                id: true,
                vendor: true,
                name: true,
                address: true,
                username: true,
                passwordEncrypted: true,
                eventCursor: true,
                doors: {
                  where: { isActive: true },
                  orderBy: { controllerDoor: 'asc' },
                  select: { controllerDoor: true, name: true, doorContact: true },
                },
              },
            },
          },
        }),
      gw.tenantId,
    );
    // El cursor avanza con cada acceso: no es un cambio de configuración.
    const stable = {
      ...gateway,
      controllers: gateway.controllers.map(({ eventCursor: _cursor, ...c }) => c),
    };
    const version = createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
    return { gateway, version };
  }

  /**
   * Espera larga: responde en cuanto hay algo, o al acabar el plazo. `onClosed` avisa de
   * que el gateway ha cortado, para no seguir esperando por nadie.
   */
  async poll(
    gw: GatewayIdentity,
    args: { waitMs: number; configVersion?: string | undefined },
    onClosed: (fn: () => void) => void,
  ): Promise<GatewayOrdersDto> {
    let wake: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    let closed = false;
    onClosed(() => {
      closed = true;
      wake();
    });
    // Se escucha antes de mirar: lo que cambie entre medias también despierta. Sin Redis no
    // hay aviso: se mira la base de datos cada pocos segundos.
    let stop: () => void = () => undefined;
    let listening = false;
    if (args.waitMs > 0) {
      try {
        stop = await subscribeWithin(this.signal.onWake(gw.tenantId, wake), SUBSCRIBE_TIMEOUT_MS);
        listening = true;
      } catch (err) {
        this.logger.warn(
          `gateway ${gw.id}: sin avisos en vivo (${String(err)}); se mira cada poco`,
        );
      }
    }
    const changed = (snap: GatewayOrdersDto) =>
      !!args.configVersion && args.configVersion !== snap.configVersion;
    let timer: NodeJS.Timeout | undefined;
    const sleep = (ms: number) =>
      Promise.race([
        woken,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]).finally(() => clearTimeout(timer));
    try {
      const first = await this.snapshot(gw);
      if (first.orders.length > 0 || changed(first) || args.waitMs === 0) return first;
      const deadline = Date.now() + args.waitMs;
      if (listening) {
        await sleep(args.waitMs);
      } else {
        while (!closed && Date.now() < deadline) {
          await sleep(Math.min(FALLBACK_POLL_MS, deadline - Date.now()));
          if (closed) break;
          await this.assertStillEnrolled(gw);
          const snap = await this.snapshot(gw);
          if (snap.orders.length > 0 || changed(snap)) return snap;
        }
      }
      if (closed) return first;
      // Desconectado mientras esperaba (equipo robado): ni una orden más.
      await this.assertStillEnrolled(gw);
      return await this.snapshot(gw);
    } finally {
      clearTimeout(timer);
      stop();
    }
  }

  /** La clave con la que firmó sigue siendo la del gateway (no lo han desconectado). */
  private async assertStillEnrolled(gw: GatewayIdentity): Promise<void> {
    const still = await this.admin.gateway.count({
      where: { id: gw.id, publicKey: gw.publicKey, facility: { deletedAt: null } },
    });
    if (still === 0) {
      throw new UnauthorizedException({ code: 'gateway_unauthorized', message: 'No autorizado' });
    }
  }

  private async snapshot(gw: GatewayIdentity): Promise<GatewayOrdersDto> {
    const orders = await this.orders.next(gw);
    const { version } = await this.loadConfig(gw);
    return { orders, configVersion: version };
  }

  private async assertController(tx: Prisma.TransactionClient, gw: GatewayIdentity, id: string) {
    const controller = await tx.accessController.findFirst({
      where: { id, gatewayId: gw.id },
      select: {
        id: true,
        name: true,
        createdAt: true,
        doors: { select: { id: true, name: true, controllerDoor: true } },
      },
    });
    if (!controller) {
      throw new BadRequestException({
        code: 'controller_not_found',
        message: 'Esa controladora no es de este gateway',
      });
    }
    return controller;
  }

  /** Accesos leídos de la controladora. Repetir una tanda no los duplica. */
  async events(gw: GatewayIdentity, input: GatewayEventsInput): Promise<{ imported: number }> {
    const used = await this.prisma.withTenant(
      async (tx) => {
        const controller = await this.assertController(tx, gw, input.controllerId);
        const doorOf = new Map(controller.doors.map((d) => [d.controllerDoor, d]));
        const all = input.events.map((e) => ({ ...e, at: new Date(e.at) }));
        const before = all.filter((e) => e.at < controller.createdAt);
        // El historial anterior al alta no es de TrasterOS… salvo que llegue un registro más
        // nuevo (número mayor) que los ya importados de esta controladora: entonces es que su
        // reloj se ha ido atrás. Se guarda marcado (sin contar usos) y se avisa.
        let lastImported: number | null = null;
        if (before.some((e) => /^\d{1,15}$/.test(e.id))) {
          const [row] = await tx.$queryRaw<{ last: bigint | null }[]>`
            SELECT max(split_part(hardware_event_ref, ':', 2)::bigint) AS last
            FROM access_logs
            WHERE hardware_event_ref LIKE ${`${controller.id}:%`}
              AND split_part(hardware_event_ref, ':', 2) ~ '^[0-9]{1,15}$'`;
          lastImported = row?.last === null || row?.last === undefined ? null : Number(row.last);
        }
        const suspect = (e: { id: string; at: Date }) =>
          e.at < controller.createdAt &&
          lastImported !== null &&
          /^\d{1,15}$/.test(e.id) &&
          Number(e.id) > lastImported;
        const events = all.filter((e) => e.at >= controller.createdAt || suspect(e));
        const clockBehind = events.filter((e) => suspect(e)).length;
        const refs = [...new Set(events.flatMap((e) => (e.ref ? [e.ref.toUpperCase()] : [])))];
        // Un PIN llega con su número de usuario de este local.
        const byNumber = await this.keypad.existing(
          tx,
          gw.facilityId,
          refs.filter((r) => /^\d{1,9}$/.test(r)).map(Number),
        );
        const credentials = refs.length
          ? await tx.accessCredential.findMany({
              where: {
                OR: [
                  { method: 'pin', id: { in: [...byNumber.values()].map((n) => n.credentialId) } },
                  { method: 'rfid', rfidUid: { in: refs, mode: 'insensitive' } },
                ],
              },
              orderBy: { createdAt: 'asc' },
              select: {
                id: true,
                method: true,
                rfidUid: true,
                customerId: true,
                label: true,
                holderName: true,
                metadata: true,
                maxUses: true,
                status: true,
                expiresAt: true,
                suspendedAt: true,
                revokedAt: true,
                createdAt: true,
                customer: { select: { firstName: true, lastName: true, companyName: true } },
              },
            })
          : [];
        const byId = new Map(credentials.map((c) => [c.id, c]));
        const cards = new Map<string, typeof credentials>();
        for (const c of credentials) {
          if (c.method !== 'rfid') continue;
          const key = (c.rfidUid ?? '').toUpperCase();
          cards.set(key, [...(cards.get(key) ?? []), c]);
        }
        /**
         * De quién era el código cuando se usó. Un número que hoy es de otro (el anterior se
         * quitó y se dio de nuevo después del acceso) no se apunta a nadie; de una tarjeta
         * reutilizada, la última dada de alta antes del acceso.
         */
        const credentialOf = (e: { id: string; ref?: string | null | undefined; at: Date }) => {
          if (!e.ref || suspect(e)) return undefined;
          const ref = e.ref.toUpperCase();
          const number = /^\d{1,9}$/.test(ref) ? byNumber.get(Number(ref)) : undefined;
          if (number) {
            const c = byId.get(number.credentialId);
            if (c && number.since <= e.at) return c;
          }
          const sameCard = (cards.get(ref) ?? []).filter((c) => c.createdAt <= e.at);
          return sameCard.at(-1);
        };
        const remote = events.filter((e) => e.method === 'remote');
        const opened = remote.length
          ? await tx.accessOrder.findMany({
              where: {
                controllerId: controller.id,
                kind: 'open',
                createdAt: {
                  gte: new Date(Math.min(...remote.map((e) => e.at.getTime())) - REMOTE_MATCH_MS),
                },
              },
              select: { doors: true, createdAt: true },
            })
          : [];
        const ours = (e: (typeof events)[number]) =>
          e.method === 'remote' &&
          opened.some(
            (o) =>
              o.doors[0] === e.door &&
              Math.abs(o.createdAt.getTime() - e.at.getTime()) < REMOTE_MATCH_MS,
          );
        /**
         * Entró alguien con un código que ya no valía (suspendido, dado de baja, caducado o
         * que TrasterOS no conoce): la controladora aún lo tenía. Solo lo reciente y lo que
         * no viene de un reloj atrasado.
         */
        const improperOf = (e: (typeof events)[number]): ImproperReason | null => {
          if (!e.allowed || !e.ref || suspect(e) || e.method === 'remote') return null;
          if (Date.now() - e.at.getTime() > NOTIFY_WITHIN_MS) return null;
          const c = credentialOf(e);
          if (!c) return 'unknown';
          const since = (d: Date | null) => !d || d <= e.at;
          if (c.status === 'revoked' && since(c.revokedAt)) return 'revoked';
          if (c.status === 'suspended' && since(c.suspendedAt)) return 'suspended';
          // Un pase de usos limitados caduca al gastarse y sus eventos de la misma visita
          // son normales.
          if (c.maxUses == null) {
            if (c.status === 'expired') return 'expired';
            if (c.expiresAt && c.expiresAt.getTime() + EXPIRY_GRACE_MS < e.at.getTime()) {
              return 'expired';
            }
          }
          return null;
        };
        const hardwareRefOf = (e: (typeof events)[number]) =>
          `${controller.id}:${e.id}:${e.at.getTime()}`;
        const created = await tx.accessLog.createManyAndReturn({
          data: events
            .filter((e) => !ours(e))
            .map((e) => {
              const credential = credentialOf(e);
              const improper = improperOf(e);
              return {
                tenantId: gw.tenantId,
                deviceId: doorOf.get(e.door)?.id ?? null,
                credentialId: credential?.id ?? null,
                customerId: credential?.customerId ?? null,
                method: (credential?.method ??
                  (e.method === 'card' ? 'rfid' : 'pin')) as AccessMethod,
                result: (e.allowed
                  ? 'allowed'
                  : credential
                    ? 'denied_unknown'
                    : 'denied_invalid_credential') as AccessResult,
                reason: 'reconciled_from_device',
                metadata: {
                  controllerId: controller.id,
                  door: e.door,
                  method: e.method,
                  ...(e.reason ? { reason: e.reason } : {}),
                  ...(suspect(e) ? { clockBehind: true } : {}),
                  ...(improper ? { improperEntry: improper } : {}),
                },
                occurredAt: e.at,
                // Con la hora: si se borra el equipo, vuelve a numerar desde 1.
                hardwareEventRef: hardwareRefOf(e),
              };
            }),
          skipDuplicates: true,
          select: {
            credentialId: true,
            deviceId: true,
            occurredAt: true,
            result: true,
            hardwareEventRef: true,
          },
        });
        const createdRefs = new Set(created.map((l) => l.hardwareEventRef));
        const improperEntries = events.flatMap((e) => {
          if (!createdRefs.has(hardwareRefOf(e))) return [];
          const reason = improperOf(e);
          if (!reason) return [];
          const c = credentialOf(e);
          return [
            {
              reason,
              key: c?.id ?? `${controller.id}:${(e.ref ?? '').toUpperCase()}`,
              doorName: doorOf.get(e.door)?.name ?? 'la puerta',
              at: e.at,
              holder: c ? { holderName: c.holderName, label: c.label, customer: c.customer } : null,
            },
          ];
        });
        const uses = created
          .filter((l) => l.result === 'allowed' && l.credentialId)
          .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
        for (const log of uses) {
          const id = log.credentialId as string;
          await tx.accessCredential.updateMany({
            where: { id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: log.occurredAt } }] },
            data: { lastUsedAt: log.occurredAt },
          });
          if (byId.get(id)?.maxUses == null) continue;
          // Un uso es una visita: lo de los minutos siguientes es la misma.
          await tx.accessCredential.updateMany({
            where: {
              id,
              OR: [
                { firstUsedAt: null },
                {
                  firstUsedAt: {
                    lte: new Date(log.occurredAt.getTime() - PASS_VISIT_MINUTES * 60_000),
                  },
                },
              ],
            },
            data: { usesCount: { increment: 1 }, firstUsedAt: log.occurredAt },
          });
        }
        await tx.accessController.update({
          where: { id: controller.id },
          data: { eventCursor: input.cursor },
        });
        const names = new Map(controller.doors.map((d) => [d.id, d.name]));
        // El gateway quita un código tras varios PIN equivocados seguidos y lo avisa así.
        const locked = events.flatMap((e) => {
          const credential = e.reason === LOCKED_OUT ? credentialOf(e) : undefined;
          return credential ? [{ credential, door: doorOf.get(e.door)?.name ?? 'la puerta' }] : [];
        });
        return {
          imported: created.length,
          improperEntries,
          locked,
          clockBehind,
          deniedDoors: [
            ...new Map(
              events.flatMap((e) => {
                const door = doorOf.get(e.door);
                return !e.allowed && door ? [[door.id, door.name] as const] : [];
              }),
            ),
          ],
          controllerName: controller.name,
          controllerId: controller.id,
          notify: uses.flatMap((l) => {
            const credential = byId.get(l.credentialId as string);
            const recent = Date.now() - l.occurredAt.getTime() < NOTIFY_WITHIN_MS;
            return credential && recent
              ? [{ credential, door: names.get(l.deviceId ?? '') ?? 'la puerta' }]
              : [];
          }),
        };
      },
      gw.tenantId,
      { timeout: 30_000 },
    );
    for (const n of used.notify) {
      await this.verify.notifyCodeUse(gw.tenantId, n.credential, n.door);
    }
    for (const l of used.locked) {
      await this.alerts.notify(gw.tenantId, 'repeatedFailures', l.credential.id, {
        type: 'access.code_locked',
        title: `Código bloqueado: ${l.door}`,
        body:
          `Varios PIN equivocados seguidos con el número de ${l.credential.label ?? 'un código'}. ` +
          `Se ha quitado de la puerta ${LOCKED_OUT_MINUTES} minutos y vuelve solo. ` +
          'Revisa el registro y las cámaras.',
        link: '/access/logs',
        facilityId: gw.facilityId,
      });
    }
    await this.warnDoorSweep(gw, used.deniedDoors);
    for (const entry of used.improperEntries) {
      await this.gatewayAlerts.improperEntry(gw, entry);
    }
    if (used.clockBehind > 0) await this.notifyClockBehind(gw, used);
    return { imported: used.imported };
  }

  /**
   * Muchos rechazos seguidos en una puerta, del número que sea: alguien puede
   * estar probando PIN cambiando de número, y así ningún código se bloquea. Solo
   * avisa; cerrar la puerta dejaría fuera a todos.
   */
  private async warnDoorSweep(
    gw: GatewayIdentity,
    doors: (readonly [string, string])[],
  ): Promise<void> {
    for (const [deviceId, name] of doors) {
      try {
        const failures = await this.admin.accessLog.count({
          where: {
            tenantId: gw.tenantId,
            deviceId,
            result: { not: 'allowed' },
            occurredAt: { gte: new Date(Date.now() - DOOR_SWEEP_MINUTES * 60_000) },
          },
        });
        if (failures < DOOR_SWEEP_FAILURES) continue;
        await this.alerts.notify(gw.tenantId, 'repeatedFailures', deviceId, {
          type: 'access.door_bruteforce',
          title: `Muchos intentos fallidos: ${name}`,
          body:
            `${failures} códigos rechazados en ${DOOR_SWEEP_MINUTES} minutos. ` +
            'Puede que alguien esté probando números. Revisa las cámaras y el registro.',
          link: '/access/logs',
          facilityId: gw.facilityId,
        });
      } catch (err) {
        // Es un aviso: los accesos ya están guardados.
        this.logger.warn(`[gateway] barrido no avisado: ${String(err)}`);
      }
    }
  }

  /** Una vez al día por controladora: su reloj va atrasado. */
  private async notifyClockBehind(
    gw: GatewayIdentity,
    info: { controllerId: string; controllerName: string; clockBehind: number },
  ): Promise<void> {
    try {
      const claimed = await claimAlert(
        this.admin,
        'gateway.controller_clock_behind',
        info.controllerId,
        CLOCK_ALERT_MINUTES,
      );
      if (!claimed) return;
      await this.notifications.create(gw.tenantId, {
        type: 'access.controller_clock_behind',
        title: `${info.controllerName} tiene la hora atrasada`,
        body:
          `Ha mandado ${info.clockBehind === 1 ? 'un acceso' : `${info.clockBehind} accesos`} con fecha anterior a su alta en TrasterOS. ` +
          'Se guardan en el registro marcados, sin contar como usos. Revisa la hora de la controladora.',
        link: '/access/logs',
        facilityId: gw.facilityId,
      });
    } catch {
      // Es un aviso: los accesos ya están guardados.
    }
  }

  /**
   * Cómo está el equipo y qué controladoras le contestan. Devuelve la versión que le
   * toca instalar, si hay una.
   */
  async status(gw: GatewayIdentity, input: GatewayStatusInput): Promise<GatewayStatusResultDto> {
    const now = new Date();
    const before = await this.admin.gateway.findUniqueOrThrow({
      where: { id: gw.id },
      select: {
        name: true,
        lastUpdate: true,
        failedVersions: true,
        offlineNotifiedAt: true,
        diskNotifiedAt: true,
        rescueActive: true,
        rescueNotifiedAt: true,
        tenant: { select: { name: true } },
      },
    });
    const update = input.update;
    const rescue = input.rescueActive === true;
    // Avisa una vez al día mientras siga el modo rescate.
    const notifyRescue =
      rescue &&
      (!before.rescueNotifiedAt ||
        now.getTime() - before.rescueNotifiedAt.getTime() >= 24 * 3_600_000);
    // El gateway repite el resultado hasta que contestamos: solo cuenta la primera vez.
    const previous = before.lastUpdate as { version?: string; at?: string } | null;
    const freshUpdate =
      !!update && (previous?.version !== update.version || previous?.at !== update.at);
    // Si volvió atrás por algo ajeno a la versión (sin conexión durante el plazo), se le
    // puede volver a ofrecer: no se apunta como fallida.
    const failedVersions =
      update && !update.ok && !update.retryable && !before.failedVersions.includes(update.version)
        ? [...before.failedVersions, update.version]
        : before.failedVersions;
    const diskLow =
      input.health.diskFreeMb !== undefined && input.health.diskFreeMb < GATEWAY_DISK_LOW_MB;
    const diskOk =
      input.health.diskFreeMb !== undefined && input.health.diskFreeMb >= GATEWAY_DISK_OK_MB;
    await this.prisma.withTenant(async (tx) => {
      await tx.gateway.update({
        where: { id: gw.id },
        data: {
          version: input.version,
          health: input.health,
          lastSeenAt: now,
          offlineNotifiedAt: null,
          rescueActive: rescue,
          ...(notifyRescue ? { rescueNotifiedAt: now } : {}),
          ...(input.arch ? { arch: input.arch } : {}),
          ...(freshUpdate && update
            ? {
                lastUpdate: {
                  version: update.version,
                  ok: update.ok,
                  error: update.error ?? null,
                  at: update.at,
                  retryable: !!update.retryable,
                },
                failedVersions,
              }
            : {}),
          ...(diskLow && !before.diskNotifiedAt ? { diskNotifiedAt: now } : {}),
          ...(diskOk && before.diskNotifiedAt ? { diskNotifiedAt: null } : {}),
        },
      });
      // Almacén nuevo: como un equipo de repuesto, se le vuelve a mandar todo.
      if (input.storeReset) await this.forgetCodeOrders(tx, gw.id);
      for (const c of input.controllers) {
        const known = await tx.accessController.updateMany({
          where: { id: c.id, gatewayId: gw.id },
          data: {
            isOnline: c.online,
            lastError: c.online ? null : (c.error ?? 'No responde'),
            ...(c.online ? { lastSeenAt: now } : {}),
            ...(c.model ? { model: c.model } : {}),
            ...(c.serial ? { serial: c.serial } : {}),
            ...(c.firmware ? { firmware: c.firmware } : {}),
            ...(c.doors !== undefined ? { doorCount: c.doors } : {}),
            ...(c.clockOffsetSeconds !== undefined
              ? { clockOffsetSeconds: c.clockOffsetSeconds, clockCheckedAt: now }
              : {}),
            // Lo que ve el gateway ahora: si deja de verse, se apaga.
            foundAddress: c.online ? null : (c.foundAddress ?? null),
            certChanged: !!c.certChanged,
            certFingerprint: c.certChanged ? (c.certFingerprint ?? null) : null,
          },
        });
        if (known.count === 0) continue;
        // El latido de cada puerta: sin él, `access.device-health` avisa a los 15 min.
        await tx.accessDevice.updateMany({
          where: { controllerId: c.id },
          data: c.online
            ? { isOnline: true, lastSeenAt: now, lastHeartbeatAt: now, offlineNotifiedAt: null }
            : { isOnline: false },
        });
        // Estado de las puertas con contacto; de las que no vienen, no se sabe.
        const states = c.online ? (c.doorStates ?? []) : [];
        await tx.accessDevice.updateMany({
          where: { controllerId: c.id, controllerDoor: { notIn: states.map((s) => s.door) } },
          data: { doorState: null, doorStateAt: null },
        });
        for (const s of states) {
          await tx.accessDevice.updateMany({
            where: { controllerId: c.id, controllerDoor: s.door, doorContact: true },
            data: { doorState: s.state, doorStateAt: now },
          });
        }
      }
    }, gw.tenantId);

    const where = `${before.name} (${before.tenant.name})`;
    if (before.offlineNotifiedAt) {
      await this.watch.backOnline(gw, before.name);
    }
    if (freshUpdate && update && !update.ok) {
      await this.watch.superAdmin({
        type: 'gateway.update_failed',
        title: `${where} ha vuelto a la versión anterior`,
        body: update.retryable
          ? `Volvió atrás desde la ${update.version} por algo ajeno a la versión (${update.error ?? 'sin conexión'}). Lo intentará otra vez la próxima madrugada.`
          : `No funcionó con la ${update.version}: ${update.error ?? 'sin detalle'}. No se le vuelve a ofrecer.`,
        link: `/admin/tenants/${gw.tenantId}?tab=gateways`,
      });
    }
    if (freshUpdate && update && !update.ok && !update.retryable) {
      await this.releases.evaluateAutoPause(update.version).catch(() => false);
    }
    if (notifyRescue) {
      await this.watch.superAdmin({
        type: 'gateway.rescue_active',
        title: `${where} está en modo rescate`,
        body: 'Llevaba horas sin hablar con TrasterOS y su SSH local está reabierto para poder entrar en la red del centro. Se cierra solo cuando recupere la conexión.',
        link: `/admin/tenants/${gw.tenantId}?tab=gateways`,
      });
    }
    if (diskLow && !before.diskNotifiedAt) {
      await this.watch.superAdmin({
        type: 'gateway.disk_low',
        title: `A ${where} le queda poco espacio`,
        body: `Quedan ${input.health.diskFreeMb} MB en la tarjeta. Si se llena, deja de guardar el historial.`,
        link: `/admin/tenants/${gw.tenantId}?tab=gateways`,
      });
    }

    await this.support.notifyDiscoveries(
      gw,
      input.controllers.map((c) => ({
        id: c.id,
        ...(c.online || !c.foundAddress ? {} : { foundAddress: c.foundAddress }),
        ...(c.certChanged ? { certChanged: true } : {}),
      })),
    );

    await this.inventory.notifyClock(
      gw,
      input.controllers.flatMap((c) =>
        c.clockOffsetSeconds === undefined ? [] : [{ id: c.id, offset: c.clockOffsetSeconds }],
      ),
    );

    const row = await this.admin.gateway.findUniqueOrThrow({
      where: { id: gw.id },
      select: { id: true, version: true, arch: true, updateChannel: true, failedVersions: true },
    });
    return { update: await this.releases.offerFor(row) };
  }
}
