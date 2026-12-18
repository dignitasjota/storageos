import { createHash } from 'node:crypto';

import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import {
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
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { AccessAlertsService } from '../access-alerts.service';
import { AccessVerifyService } from '../access-verify.service';

import { hashEnrolCode } from './gateway-code';
import { GatewayOrdersService } from './gateway-orders.service';
import { GatewayReleasesService } from './gateway-releases.service';
import { GatewaySignalService } from './gateway-signal.service';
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
/** Lo que dura ese bloqueo en el gateway. */
const LOCKED_OUT_MINUTES = 15;

@Injectable()
export class GatewayAgentService {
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
  ) {}

  /**
   * Da de alta el equipo con su código. Si la respuesta se perdió y lo repite con la
   * misma clave, vale; con otra clave, el código ya está gastado.
   */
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
      // Equipo nuevo, disco nuevo: lo que tenía el anterior a medias se vuelve a mandar.
      await tx.accessOrder.updateMany({
        where: {
          controller: { gatewayId: found.id },
          kind: { not: 'open' },
          status: 'delivered',
        },
        data: { status: 'pending', deliveredAt: null },
      });
      // Y los códigos que ya están en la puerta también: sus horarios y su caducidad los
      // cumple el gateway, y este no los conoce.
      await tx.accessOrder.updateMany({
        where: { controller: { gatewayId: found.id }, kind: 'put', status: 'applied' },
        data: { status: 'superseded' },
      });
      await tx.accessOrder.updateMany({
        where: { controller: { gatewayId: found.id }, kind: 'open', status: 'delivered' },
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
          d.controllerDoor === null ? [] : [{ door: d.controllerDoor, name: d.name }],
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
                  select: { controllerDoor: true, name: true },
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
    // Se escucha antes de mirar: lo que cambie entre medias también despierta.
    const stop = args.waitMs > 0 ? await this.signal.onWake(gw.tenantId, wake) : () => undefined;
    let closed = false;
    onClosed(() => {
      closed = true;
      wake();
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const first = await this.snapshot(gw);
      const changed = !!args.configVersion && args.configVersion !== first.configVersion;
      if (first.orders.length > 0 || changed || args.waitMs === 0) return first;
      await Promise.race([
        woken,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, args.waitMs);
        }),
      ]);
      return closed ? first : await this.snapshot(gw);
    } finally {
      clearTimeout(timer);
      stop();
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
        // El historial anterior al alta no es de TrasterOS.
        const events = input.events
          .map((e) => ({ ...e, at: new Date(e.at) }))
          .filter((e) => e.at >= controller.createdAt);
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
                  { method: 'pin', id: { in: [...byNumber.values()] } },
                  { method: 'rfid', rfidUid: { in: refs, mode: 'insensitive' } },
                ],
              },
              orderBy: { createdAt: 'asc' }, // de una tarjeta reutilizada, la última
              select: {
                id: true,
                method: true,
                rfidUid: true,
                customerId: true,
                label: true,
                metadata: true,
                maxUses: true,
              },
            })
          : [];
        const byId = new Map(credentials.map((c) => [c.id, c]));
        const byRef = new Map(
          credentials.flatMap((c) =>
            c.method === 'rfid' ? [[(c.rfidUid ?? '').toUpperCase(), c] as const] : [],
          ),
        );
        for (const [number, id] of byNumber) {
          const credential = byId.get(id);
          if (credential) byRef.set(String(number), credential);
        }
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
        const created = await tx.accessLog.createManyAndReturn({
          data: events
            .filter((e) => !ours(e))
            .map((e) => {
              const credential = e.ref ? byRef.get(e.ref.toUpperCase()) : undefined;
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
                },
                occurredAt: e.at,
                // Con la hora: si se borra el equipo, vuelve a numerar desde 1.
                hardwareEventRef: `${controller.id}:${e.id}:${e.at.getTime()}`,
              };
            }),
          skipDuplicates: true,
          select: { credentialId: true, deviceId: true, occurredAt: true, result: true },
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
          const credential =
            e.reason === LOCKED_OUT && e.ref ? byRef.get(e.ref.toUpperCase()) : undefined;
          return credential ? [{ credential, door: doorOf.get(e.door)?.name ?? 'la puerta' }] : [];
        });
        return {
          imported: created.length,
          locked,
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
    return { imported: used.imported };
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
        tenant: { select: { name: true } },
      },
    });
    const update = input.update;
    // El gateway repite el resultado hasta que contestamos: solo cuenta la primera vez.
    const previous = before.lastUpdate as { version?: string; at?: string } | null;
    const freshUpdate =
      !!update && (previous?.version !== update.version || previous?.at !== update.at);
    const failedVersions =
      update && !update.ok && !before.failedVersions.includes(update.version)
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
          ...(input.arch ? { arch: input.arch } : {}),
          ...(freshUpdate && update
            ? {
                lastUpdate: {
                  version: update.version,
                  ok: update.ok,
                  error: update.error ?? null,
                  at: update.at,
                },
                failedVersions,
              }
            : {}),
          ...(diskLow && !before.diskNotifiedAt ? { diskNotifiedAt: now } : {}),
          ...(diskOk && before.diskNotifiedAt ? { diskNotifiedAt: null } : {}),
        },
      });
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
        body: `No funcionó con la ${update.version}: ${update.error ?? 'sin detalle'}. No se le vuelve a ofrecer.`,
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

    const row = await this.admin.gateway.findUniqueOrThrow({
      where: { id: gw.id },
      select: { version: true, arch: true, updateChannel: true, failedVersions: true },
    });
    return { update: await this.releases.offerFor(row) };
  }
}
