import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type AccessOrderStatus,
  type AdminGatewaySupportOrderDto,
  GATEWAY_SUPPORT_ORDER_KINDS,
  GATEWAY_SUPPORT_ORDER_TTL_SECONDS,
  type GatewaySupportLogsInput,
  type GatewaySupportOrderKind,
  type SupportOrderInput,
} from '@storageos/shared';

import { assertFacilityAllowed } from '../../../common/facility-scope';
import { assertRecoveryWriteAllowed } from '../../../common/recovery/recovery-charge-guard';
import { claimAlert } from '../../admin/alert-state';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';

import { desiredCodes, PLAN_CREDENTIAL_SELECT } from './gateway-plan';
import { GatewaySignalService } from './gateway-signal.service';
import { GatewayWatchService } from './gateway-watch.service';
import { KeypadNumbersService } from './keypad-numbers.service';

import type { GatewayIdentity } from './gateway.guard';
import type { Prisma } from '@storageos/database';

/** Órdenes que se enseñan en el panel. */
const RECENT_ORDERS = 20;
/** Una vez al día por controladora. */
const DAILY_MINUTES = 24 * 60;

const SUPPORT_KINDS: string[] = [...GATEWAY_SUPPORT_ORDER_KINDS];

/**
 * Quita de los registros lo que parezca un secreto, aunque el gateway ya lo haya hecho:
 * el texto lo ve el superadmin y se guarda siete días.
 */
export function redactLogs(text: string): string {
  return (
    text
      // Caracteres de control salvo salto de línea y tabulador.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\b(Bearer|Digest|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***')
      .replace(
        /\b(pin|password|passwd|pwd|passphrase|token|secret|api[_-]?key|authorization|nonce|response)(["']?\s*[:=]\s*)(["']?)[^\s"',;}&]+/gi,
        '$1$2$3***',
      )
      // Número de usuario seguido de PIN: `12#1234#`.
      .replace(/\b(\d{1,5})#\d{3,8}#/g, '$1#***#')
  );
}

type OrderRow = Prisma.AccessOrderGetPayload<{
  include: { controller: { select: { name: true } }; supportLog: { select: { text: true } } };
}>;

/** Soporte sin túnel: órdenes que el gateway recoge, sus resultados y los registros. */
@Injectable()
export class GatewaySupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly signal: GatewaySignalService,
    private readonly keypad: KeypadNumbersService,
    private readonly notifications: NotificationsService,
    private readonly watch: GatewayWatchService,
  ) {}

  // --------------------------------------------------------------------------
  // Superadmin
  // --------------------------------------------------------------------------

  /** Reiniciar, pedir registros o probar una controladora. */
  async request(
    tenantId: string,
    gatewayId: string,
    input: SupportOrderInput,
  ): Promise<AdminGatewaySupportOrderDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId);
    if (input.kind === 'support_probe') {
      if (!input.controllerId) {
        throw new BadRequestException({
          code: 'controller_required',
          message: 'Elige la controladora que quieres probar',
        });
      }
      await this.controllerOrThrow(tenantId, gateway.id, input.controllerId);
    }
    const controllerId = input.kind === 'support_probe' ? (input.controllerId ?? null) : null;
    return this.create(tenantId, gateway.id, input.kind, controllerId, null);
  }

  /** «Aceptar el certificado nuevo»: solo si la huella es la que se ha enseñado. */
  async acceptCert(
    tenantId: string,
    gatewayId: string,
    controllerId: string,
    fingerprint: string,
  ): Promise<AdminGatewaySupportOrderDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId);
    const controller = await this.controllerOrThrow(tenantId, gateway.id, controllerId);
    if (!controller.certChanged || controller.certFingerprint !== fingerprint.toLowerCase()) {
      throw new ConflictException({
        code: 'cert_fingerprint_changed',
        message: 'El certificado ya no es el que has comprobado: vuelve a mirar la huella',
      });
    }
    return this.create(
      tenantId,
      gateway.id,
      'accept_cert',
      controller.id,
      fingerprint.toLowerCase(),
    );
  }

  /** Las últimas órdenes de soporte del gateway, con su resultado y los registros. */
  async list(tenantId: string, gatewayId: string): Promise<AdminGatewaySupportOrderDto[]> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId);
    const rows = await this.admin.accessOrder.findMany({
      where: { gatewayId: gateway.id, kind: { in: SUPPORT_KINDS } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RECENT_ORDERS,
      include: { controller: { select: { name: true } }, supportLog: { select: { text: true } } },
    });
    return rows.map((r) => this.toDto(r));
  }

  // --------------------------------------------------------------------------
  // Negocio
  // --------------------------------------------------------------------------

  /**
   * «Levantar bloqueo»: le pide a la controladora que reponga ese código si el gateway lo
   * había quitado por PIN equivocados seguidos. Una orden por cada controladora que lo tiene.
   */
  async unlockCredential(
    tenantId: string,
    credentialId: string,
    facilityScope: string[] | null,
  ): Promise<{ queued: number }> {
    // Desbloquear un código es reactivarlo: no durante la recuperación.
    assertRecoveryWriteAllowed('desbloquear un código en los terminales');
    const now = new Date();
    const created = await this.prisma.withTenant(async (tx) => {
      const credential = await tx.accessCredential.findFirst({
        where: { id: credentialId },
        select: PLAN_CREDENTIAL_SELECT,
      });
      if (!credential) {
        throw new NotFoundException({
          code: 'credential_not_found',
          message: 'Credencial no encontrada',
        });
      }
      if (credential.method !== 'pin') {
        throw new BadRequestException({
          code: 'not_a_pin',
          message: 'Solo los códigos PIN se bloquean por fallos',
        });
      }
      const gateways = await tx.gateway.findMany({
        where: {
          publicKey: { not: null },
          facility: { deletedAt: null },
          ...(credential.allowedFacilityIds.length > 0
            ? { facilityId: { in: credential.allowedFacilityIds } }
            : {}),
        },
        select: {
          id: true,
          facilityId: true,
          controllers: {
            select: {
              id: true,
              doors: {
                where: { isActive: true, controllerDoor: { not: null } },
                select: { controllerDoor: true, facilityId: true, unitId: true },
              },
            },
          },
        },
      });
      let queued = 0;
      let carriers = 0;
      for (const g of gateways) {
        assertFacilityAllowed(facilityScope, g.facilityId);
        const numbers = (await this.keypad.lookupMany(tx, [g.facilityId], [credential])).get(
          g.facilityId,
        );
        for (const c of g.controllers) {
          const codes = desiredCodes(
            [credential],
            c.doors.map((d) => ({
              door: d.controllerDoor as number,
              facilityId: d.facilityId,
              unitId: d.unitId,
            })),
            now,
            numbers,
          );
          const code = [...codes.values()][0];
          if (!code) continue;
          carriers += 1;
          const live = await tx.accessOrder.findFirst({
            where: {
              controllerId: c.id,
              kind: 'unlock_user',
              ref: code.ref,
              status: { in: ['pending', 'delivered'] },
              expiresAt: { gt: now },
            },
            select: { id: true },
          });
          if (live) continue;
          await tx.accessOrder.create({
            data: {
              tenantId,
              gatewayId: g.id,
              controllerId: c.id,
              kind: 'unlock_user',
              ref: code.ref,
              credentialId: credential.id,
              expiresAt: new Date(now.getTime() + GATEWAY_SUPPORT_ORDER_TTL_SECONDS * 1000),
            },
          });
          queued += 1;
        }
      }
      return { queued, carriers };
    }, tenantId);
    if (created.carriers === 0) {
      throw new ConflictException({
        code: 'no_gateway_for_code',
        message: 'Ese código no está en ninguna puerta con gateway',
      });
    }
    this.signal.wake(tenantId);
    return { queued: created.queued };
  }

  /** «Usar esta»: la controladora pasa a la dirección donde el gateway la ha encontrado. */
  async useFoundAddress(
    tenantId: string,
    controllerId: string,
    facilityScope: string[] | null,
  ): Promise<{ address: string }> {
    const address = await this.prisma.withTenant(async (tx) => {
      const controller = await tx.accessController.findFirst({
        where: { id: controllerId, gateway: { facility: { deletedAt: null } } },
        select: { id: true, foundAddress: true, gateway: { select: { facilityId: true } } },
      });
      if (!controller) {
        throw new NotFoundException({
          code: 'controller_not_found',
          message: 'Controladora no encontrada',
        });
      }
      assertFacilityAllowed(facilityScope, controller.gateway.facilityId);
      if (!controller.foundAddress) {
        throw new ConflictException({
          code: 'no_found_address',
          message: 'El gateway ya no ha encontrado la controladora en otra dirección',
        });
      }
      await tx.accessController.update({
        where: { id: controller.id },
        data: { address: controller.foundAddress, foundAddress: null },
      });
      return controller.foundAddress;
    }, tenantId);
    // El gateway vuelve a pedir su configuración con la dirección nueva.
    this.signal.wake(tenantId);
    return { address };
  }

  // --------------------------------------------------------------------------
  // Gateway
  // --------------------------------------------------------------------------

  /** Los registros que pidió una orden `support_logs`. */
  async storeLogs(gw: GatewayIdentity, input: GatewaySupportLogsInput): Promise<{ ok: true }> {
    const order = await this.admin.accessOrder.findFirst({
      where: { id: input.orderId, gatewayId: gw.id, kind: 'support_logs' },
      select: { id: true },
    });
    if (!order) {
      throw new BadRequestException({
        code: 'order_not_found',
        message: 'Esa orden no es de este gateway',
      });
    }
    const text = redactLogs(input.text);
    await this.admin.gatewaySupportLog.upsert({
      where: { orderId: order.id },
      create: { orderId: order.id, gatewayId: gw.id, tenantId: gw.tenantId, text },
      update: { text, createdAt: new Date() },
    });
    return { ok: true };
  }

  /**
   * La controladora se ha encontrado en otra dirección: aviso al equipo, una vez por
   * controladora y día. Y el certificado nuevo, al equipo y a TrasterOS.
   */
  async notifyDiscoveries(
    gw: GatewayIdentity,
    controllers: {
      id: string;
      foundAddress?: string;
      certChanged?: boolean;
      fingerprint?: string;
    }[],
  ): Promise<void> {
    const relevant = controllers.filter((c) => c.foundAddress || c.certChanged);
    if (relevant.length === 0) return;
    try {
      const rows = await this.admin.accessController.findMany({
        where: { id: { in: relevant.map((c) => c.id) }, gatewayId: gw.id },
        select: {
          id: true,
          name: true,
          gateway: { select: { name: true, tenant: { select: { name: true } } } },
        },
      });
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const c of relevant) {
        const row = byId.get(c.id);
        if (!row) continue;
        if (
          c.foundAddress &&
          (await claimAlert(this.admin, 'gateway.controller_found', c.id, DAILY_MINUTES))
        ) {
          await this.notifications.create(gw.tenantId, {
            type: 'access.controller_found',
            title: `${row.name} ha cambiado de dirección`,
            body:
              `Ya no responde donde está configurada, pero el gateway la ha encontrado en ${c.foundAddress}. ` +
              'Pulsa «Usar esta» en Accesos → Dispositivos para dejarla configurada ahí.',
            link: '/access/devices',
            facilityId: gw.facilityId,
          });
        }
        if (
          c.certChanged &&
          (await claimAlert(this.admin, 'gateway.controller_cert', c.id, DAILY_MINUTES))
        ) {
          await this.notifications.create(gw.tenantId, {
            type: 'access.controller_cert_changed',
            title: `${row.name} presenta un certificado nuevo`,
            body:
              'El gateway no se conecta a ella hasta que alguien de TrasterOS lo compruebe. ' +
              'Avisa a soporte si no has sustituido ni reiniciado la controladora.',
            link: '/access/devices',
            facilityId: gw.facilityId,
          });
          await this.watch.superAdmin({
            type: 'gateway.cert_changed',
            title: `${row.name} (${row.gateway.tenant.name}) presenta un certificado nuevo`,
            body: 'Comprueba la huella con el cliente antes de aceptarla en la ficha del gateway.',
            link: `/admin/tenants/${gw.tenantId}?tab=gateways`,
          });
        }
      }
    } catch {
      // Es un aviso: el estado ya está guardado.
    }
  }

  // --------------------------------------------------------------------------

  private async create(
    tenantId: string,
    gatewayId: string,
    kind: GatewaySupportOrderKind,
    controllerId: string | null,
    ref: string | null,
  ): Promise<AdminGatewaySupportOrderDto> {
    const now = new Date();
    const live = await this.admin.accessOrder.findFirst({
      where: {
        gatewayId,
        kind,
        controllerId,
        ref,
        status: { in: ['pending', 'delivered'] },
        expiresAt: { gt: now },
      },
      include: { controller: { select: { name: true } }, supportLog: { select: { text: true } } },
    });
    if (live) return this.toDto(live);
    const row = await this.admin.accessOrder.create({
      data: {
        tenantId,
        gatewayId,
        kind,
        controllerId,
        ref,
        expiresAt: new Date(now.getTime() + GATEWAY_SUPPORT_ORDER_TTL_SECONDS * 1000),
      },
      include: { controller: { select: { name: true } }, supportLog: { select: { text: true } } },
    });
    this.signal.wake(tenantId);
    return this.toDto(row);
  }

  private toDto(r: OrderRow): AdminGatewaySupportOrderDto {
    // Una orden que nadie ha recogido a tiempo se ve como caducada.
    const expired =
      r.status === 'pending' && r.expiresAt !== null && r.expiresAt.getTime() <= Date.now();
    return {
      id: r.id,
      kind: r.kind as GatewaySupportOrderKind,
      controllerId: r.controllerId,
      controllerName: r.controller?.name ?? null,
      ref: r.ref,
      status: (expired ? 'expired' : r.status) as AccessOrderStatus,
      error: r.error,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      logs: r.supportLog?.text ?? null,
    };
  }

  private async gatewayOrThrow(tenantId: string, id: string) {
    const gateway = await this.admin.gateway.findFirst({
      where: { id, tenantId },
      select: { id: true, publicKey: true },
    });
    if (!gateway) {
      throw new NotFoundException({ code: 'gateway_not_found', message: 'Gateway no encontrado' });
    }
    if (!gateway.publicKey) {
      throw new ConflictException({
        code: 'gateway_not_enrolled',
        message: 'El gateway aún no tiene equipo dado de alta',
      });
    }
    return gateway;
  }

  private async controllerOrThrow(tenantId: string, gatewayId: string, id: string) {
    const controller = await this.admin.accessController.findFirst({
      where: { id, gatewayId, tenantId },
      select: { id: true, certChanged: true, certFingerprint: true },
    });
    if (!controller) {
      throw new NotFoundException({
        code: 'controller_not_found',
        message: 'Controladora no encontrada',
      });
    }
    return controller;
  }
}
