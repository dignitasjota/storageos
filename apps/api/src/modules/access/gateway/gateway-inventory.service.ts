import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  GATEWAY_CLOCK_ALERT_SECONDS,
  type GatewayInventoryInput,
  GATEWAY_SET_CLOCK_TTL_SECONDS,
} from '@storageos/shared';

import { assertFacilityAllowed } from '../../../common/facility-scope';
import { claimAlert } from '../../admin/alert-state';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';

import {
  desiredCodes,
  MANUAL_REMOVE,
  PLAN_CREDENTIAL_SELECT,
  reachingFacilityWhere,
} from './gateway-plan';
import { GatewaySignalService } from './gateway-signal.service';
import { KeypadNumbersService } from './keypad-numbers.service';

import type { GatewayIdentity } from './gateway.guard';

/** El aviso de fichas desconocidas de una controladora, como mucho una vez al día. */
const DAILY_MINUTES = 24 * 60;
/** Lo que se ve en un código retirado que vuelve a estar en una controladora. */
const REAPPEARED_NOTE = 'Ha vuelto a aparecer en la controladora; se ha mandado quitar';

/** La última orden (una retirada aplicada) de una referencia que la lista vuelve a traer. */
interface ReappearedOrder {
  ref: string;
  credentialId: string | null;
}

/**
 * Qué fichas tiene de verdad cada controladora frente a lo que TrasterOS espera que tenga,
 * y la hora de la controladora. Nada de esto lleva PIN: solo referencias.
 */
@Injectable()
export class GatewayInventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly keypad: KeypadNumbersService,
    private readonly signal: GatewaySignalService,
    private readonly notifications: NotificationsService,
  ) {}

  /** La lista de fichas que ha leído el gateway de una controladora. */
  async inventory(gw: GatewayIdentity, input: GatewayInventoryInput): Promise<{ ok: true }> {
    const now = new Date();
    const at = new Date(Math.min(new Date(input.at).getTime(), now.getTime()));
    const refs = [...new Set(input.refs.map((r) => r.trim().toUpperCase()).filter(Boolean))];
    const result = await this.prisma.withTenant(
      async (tx) => {
        // El mismo cerrojo que al calcular el plan: aquí también se crean órdenes.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('gateway'), hashtext(${gw.id}))`;
        const controller = await tx.accessController.findFirst({
          where: { id: input.controllerId, gatewayId: gw.id },
          select: {
            id: true,
            name: true,
            inventoryAt: true,
            doors: {
              where: { isActive: true, controllerDoor: { not: null } },
              select: { controllerDoor: true, facilityId: true, unitId: true },
            },
          },
        });
        if (!controller) {
          throw new BadRequestException({
            code: 'controller_not_found',
            message: 'Esa controladora no es de este gateway',
          });
        }
        // Una lista más vieja que la ya guardada (llegó tarde) no manda.
        if (controller.inventoryAt && at < controller.inventoryAt) return null;

        const credentials = await tx.accessCredential.findMany({
          where: reachingFacilityWhere(gw.facilityId, now),
          select: PLAN_CREDENTIAL_SELECT,
        });
        const numbers = (await this.keypad.lookupMany(tx, [gw.facilityId], credentials)).get(
          gw.facilityId,
        );
        const desired = desiredCodes(
          credentials,
          controller.doors.map((d) => ({
            door: d.controllerDoor as number,
            facilityId: d.facilityId,
            unitId: d.unitId,
          })),
          now,
          numbers,
        );
        // Lo que TrasterOS ya ha pedido (puesto, quitado o en camino) tampoco es desconocido:
        // si no está donde toca, el plan lo corrige solo.
        const known = await tx.$queryRaw<{ ref: string }[]>`
          SELECT DISTINCT ref FROM access_orders
          WHERE controller_id = ${controller.id}::uuid AND ref IS NOT NULL
            AND kind IN ('put', 'remove')
            AND (sent_at IS NOT NULL OR status IN ('pending', 'delivered'))`;
        const knownRefs = new Set([...desired.keys(), ...known.map((k) => k.ref.toUpperCase())]);
        // Salvo lo que ya se dio por quitado y la lista vuelve a traer: eso el plan no lo
        // repite. Solo se mira lo que está en la lista (una incompleta quita de menos).
        const back = await this.reappeared(
          tx,
          controller.id,
          refs.filter((r) => !desired.has(r)),
          at,
        );
        // Una ficha que TrasterOS nunca puso (se quitó a mano desde el panel) vuelve a ser
        // desconocida: decide el negocio.
        for (const order of back.foreign) knownRefs.delete(order.ref.toUpperCase());
        const unknown = refs.filter((r) => !knownRefs.has(r));
        await this.removeAgain(tx, gw, controller, back.ours);

        await tx.accessControllerUnknownRef.deleteMany({
          where: { controllerId: controller.id, ref: { notIn: unknown } },
        });
        if (unknown.length > 0) {
          await tx.accessControllerUnknownRef.createMany({
            data: unknown.map((ref) => ({
              tenantId: gw.tenantId,
              controllerId: controller.id,
              ref,
              firstSeenAt: at,
              lastSeenAt: at,
            })),
            skipDuplicates: true,
          });
          await tx.accessControllerUnknownRef.updateMany({
            where: { controllerId: controller.id, ref: { in: unknown } },
            data: { lastSeenAt: at },
          });
        }
        await tx.accessController.update({
          where: { id: controller.id },
          data: { inventoryAt: at },
        });
        return {
          name: controller.name,
          id: controller.id,
          unknown: unknown.length,
          back: back.ours.length,
        };
      },
      gw.tenantId,
      { timeout: 30_000 },
    );
    if (result && result.back > 0) {
      this.signal.wake(gw.tenantId);
      await this.notifyReappeared(gw, result);
    }
    if (result && result.unknown > 0) {
      try {
        if (await claimAlert(this.admin, 'gateway.unknown_codes', result.id, DAILY_MINUTES)) {
          await this.notifications.create(gw.tenantId, {
            type: 'access.unknown_codes',
            title: `${result.name} tiene fichas que TrasterOS no conoce`,
            body:
              `${result.unknown === 1 ? 'Hay 1 ficha' : `Hay ${result.unknown} fichas`} en la controladora ` +
              'que no corresponden a ningún acceso de TrasterOS (alguien las ha dado de alta a mano). ' +
              'Revísalas en Accesos → Dispositivos y quita las que no deban abrir.',
            link: '/access/devices',
            facilityId: gw.facilityId,
          });
        }
      } catch {
        // Es un aviso: la lista ya está guardada.
      }
    }
    return { ok: true };
  }

  /**
   * De las referencias leídas, las que tienen como última orden una retirada ya aplicada
   * antes de leer la lista. `ours`: las que puso TrasterOS. `foreign`: las que solo se
   * quitaron a mano desde el panel.
   */
  private async reappeared(
    tx: Prisma.TransactionClient,
    controllerId: string,
    refs: string[],
    readAt: Date,
  ): Promise<{ ours: ReappearedOrder[]; foreign: ReappearedOrder[] }> {
    if (refs.length === 0) return { ours: [], foreign: [] };
    const gone = await tx.$queryRaw<(ReappearedOrder & { ours: boolean })[]>`
      SELECT ref, "credentialId",
             (fingerprint IS DISTINCT FROM ${MANUAL_REMOVE} OR EXISTS (
               SELECT 1 FROM access_orders p
               WHERE p.controller_id = ${controllerId}::uuid AND p.ref = last.ref
                 AND p.kind = 'put' AND p.sent_at IS NOT NULL
             )) AS ours
      FROM (
        SELECT DISTINCT ON (ref) ref, kind, status, fingerprint,
               credential_id AS "credentialId", finished_at
        FROM access_orders
        WHERE controller_id = ${controllerId}::uuid AND kind IN ('put', 'remove')
          AND status <> 'superseded' AND upper(ref) IN (${Prisma.join(refs)})
        ORDER BY ref, created_at DESC, id DESC
      ) last
      WHERE kind = 'remove' AND status = 'applied' AND finished_at <= ${readAt}`;
    return { ours: gone.filter((o) => o.ours), foreign: gone.filter((o) => !o.ours) };
  }

  /** Vuelve a mandar quitar lo que ha reaparecido y deja constancia de que está dentro. */
  private async removeAgain(
    tx: Prisma.TransactionClient,
    gw: GatewayIdentity,
    controller: { id: string; doors: { controllerDoor: number | null }[] },
    orders: ReappearedOrder[],
  ): Promise<void> {
    if (orders.length === 0) return;
    await tx.accessOrder.createMany({
      data: orders.map((o) => ({
        tenantId: gw.tenantId,
        controllerId: controller.id,
        kind: 'remove',
        ref: o.ref,
        credentialId: o.credentialId,
      })),
    });
    // Como al salir un código: hasta que se confirme la retirada, el trastero no se vuelve
    // a alquilar.
    const devices = await tx.accessDevice.findMany({
      where: {
        controllerId: controller.id,
        controllerDoor: { in: controller.doors.map((d) => d.controllerDoor as number) },
      },
      select: { id: true },
    });
    await tx.accessCredentialSync.createMany({
      data: orders.flatMap((o) =>
        o.credentialId
          ? devices.map((d) => ({
              tenantId: gw.tenantId,
              credentialId: o.credentialId as string,
              deviceId: d.id,
              hardwareRef: o.ref,
              lastError: REAPPEARED_NOTE,
            }))
          : [],
      ),
      skipDuplicates: true,
    });
  }

  private async notifyReappeared(
    gw: GatewayIdentity,
    controller: { id: string; name: string; back: number },
  ): Promise<void> {
    try {
      if (
        !(await claimAlert(this.admin, 'gateway.code_reappeared', controller.id, DAILY_MINUTES))
      ) {
        return;
      }
      await this.notifications.create(gw.tenantId, {
        type: 'access.code_reappeared',
        title: `Ha vuelto a ${controller.name} un código que ya se había quitado`,
        body:
          `${controller.back === 1 ? 'Un código retirado estaba' : `${controller.back} códigos retirados estaban`} ` +
          'otra vez en la controladora y se ha mandado quitar. Si nadie lo ha dado de alta a mano, ' +
          'comprueba que no quede otro equipo gateway enchufado en el local (desenchufa el anterior) ' +
          'ni se haya restaurado una copia de la controladora.',
        link: '/access/devices',
        facilityId: gw.facilityId,
      });
    } catch {
      // Es un aviso: la orden ya está creada.
    }
  }

  private async controllerOf(
    tx: Prisma.TransactionClient,
    controllerId: string,
    facilityScope: string[] | null,
  ) {
    const controller = await tx.accessController.findFirst({
      where: { id: controllerId, gateway: { facility: { deletedAt: null } } },
      select: { id: true, gatewayId: true, gateway: { select: { facilityId: true } } },
    });
    if (!controller) {
      throw new NotFoundException({
        code: 'controller_not_found',
        message: 'Controladora no encontrada',
      });
    }
    assertFacilityAllowed(facilityScope, controller.gateway.facilityId);
    return controller;
  }

  /** «Quitar»: manda quitar de la controladora una ficha que TrasterOS no conoce. */
  async removeUnknown(
    tenantId: string,
    controllerId: string,
    ref: string,
    facilityScope: string[] | null,
  ): Promise<{ queued: boolean }> {
    const key = ref.trim().toUpperCase();
    await this.prisma.withTenant(async (tx) => {
      const controller = await this.controllerOf(tx, controllerId, facilityScope);
      const row = await tx.accessControllerUnknownRef.findFirst({
        where: { controllerId: controller.id, ref: key },
        select: { id: true },
      });
      if (!row) {
        throw new NotFoundException({
          code: 'unknown_ref_not_found',
          message: 'Esa ficha ya no está en la controladora',
        });
      }
      const live = await tx.accessOrder.count({
        where: {
          controllerId: controller.id,
          ref: key,
          kind: { in: ['put', 'remove'] },
          status: { in: ['pending', 'delivered'] },
        },
      });
      if (live === 0) {
        await tx.accessOrder.create({
          data: {
            tenantId,
            controllerId: controller.id,
            kind: 'remove',
            ref: key,
            fingerprint: MANUAL_REMOVE,
          },
        });
      }
      await tx.accessControllerUnknownRef.delete({ where: { id: row.id } });
    }, tenantId);
    this.signal.wake(tenantId);
    return { queued: true };
  }

  /**
   * «Resincronizar todo»: olvida lo que se creía hecho en esa controladora para que el plan
   * lo vuelva a poner todo desde cero, y manda quitar las fichas desconocidas.
   */
  async resync(
    tenantId: string,
    controllerId: string,
    facilityScope: string[] | null,
  ): Promise<{ removed: number }> {
    const now = new Date();
    const removed = await this.prisma.withTenant(async (tx) => {
      const controller = await this.controllerOf(tx, controllerId, facilityScope);
      // Como cuando el gateway pregunta: no se cruzan dos cálculos del plan.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('gateway'), hashtext(${controller.gatewayId}))`;
      await tx.accessOrder.updateMany({
        where: {
          controllerId: controller.id,
          kind: { in: ['put', 'remove'] },
          status: { not: 'superseded' },
        },
        data: { status: 'superseded', finishedAt: now },
      });
      const unknown = await tx.accessControllerUnknownRef.findMany({
        where: { controllerId: controller.id },
        select: { ref: true },
      });
      if (unknown.length > 0) {
        await tx.accessOrder.createMany({
          data: unknown.map((u) => ({
            tenantId,
            controllerId: controller.id,
            kind: 'remove',
            ref: u.ref,
            fingerprint: MANUAL_REMOVE,
          })),
        });
        await tx.accessControllerUnknownRef.deleteMany({ where: { controllerId: controller.id } });
      }
      return unknown.length;
    }, tenantId);
    this.signal.wake(tenantId);
    return { removed };
  }

  /** «Poner en hora»: orden que caduca a los 60 s. */
  async setClock(
    tenantId: string,
    controllerId: string,
    facilityScope: string[] | null,
  ): Promise<{ id: string }> {
    const now = new Date();
    const id = await this.prisma.withTenant(async (tx) => {
      const controller = await this.controllerOf(tx, controllerId, facilityScope);
      const live = await tx.accessOrder.findFirst({
        where: {
          controllerId: controller.id,
          kind: 'set_clock',
          status: { in: ['pending', 'delivered'] },
          expiresAt: { gt: now },
        },
        select: { id: true },
      });
      if (live) return live.id;
      const order = await tx.accessOrder.create({
        data: {
          tenantId,
          controllerId: controller.id,
          kind: 'set_clock',
          expiresAt: new Date(now.getTime() + GATEWAY_SET_CLOCK_TTL_SECONDS * 1000),
        },
        select: { id: true },
      });
      return order.id;
    }, tenantId);
    this.signal.wake(tenantId);
    return { id };
  }

  /**
   * Avisa de las controladoras con la hora desajustada (más de 120 s), una vez por
   * controladora y día.
   */
  async notifyClock(
    gw: GatewayIdentity,
    controllers: { id: string; offset: number }[],
  ): Promise<void> {
    const off = controllers.filter((c) => Math.abs(c.offset) >= GATEWAY_CLOCK_ALERT_SECONDS);
    if (off.length === 0) return;
    try {
      const names = new Map(
        (
          await this.prisma.withTenant(
            (tx) =>
              tx.accessController.findMany({
                where: { id: { in: off.map((c) => c.id) }, gatewayId: gw.id },
                select: { id: true, name: true },
              }),
            gw.tenantId,
          )
        ).map((c) => [c.id, c.name]),
      );
      for (const c of off) {
        const name = names.get(c.id);
        if (!name) continue;
        if (!(await claimAlert(this.admin, 'gateway.controller_clock', c.id, DAILY_MINUTES))) {
          continue;
        }
        const minutes = Math.round(Math.abs(c.offset) / 60);
        await this.notifications.create(gw.tenantId, {
          type: 'access.controller_clock',
          title: `${name} tiene la hora desajustada`,
          body:
            `Va ${c.offset > 0 ? 'adelantada' : 'atrasada'} ` +
            `${minutes >= 2 ? `${minutes} minutos` : `${Math.abs(c.offset)} segundos`}. ` +
            'Con la hora mal, las franjas horarias y el toque de queda fallan. ' +
            'Pulsa «Poner en hora» en Accesos → Dispositivos.',
          link: '/access/devices',
          facilityId: gw.facilityId,
        });
      }
    } catch {
      // Es un aviso: el estado ya está guardado.
    }
  }
}
