import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type AdminGatewayDto,
  type ControllerVendor,
  type CreateControllerDoorInput,
  type CreateControllerInput,
  type CreateGatewayInput,
  GATEWAY_ENROL_CODE_DAYS,
  GATEWAY_OFFLINE_SECONDS,
  type GatewayConnectionMode,
  type GatewayEnrolCodeDto,
  type GatewayArch,
  type GatewayHealth,
  type GatewayLastUpdateDto,
  type GatewayUpdateChannel,
  type UpdateControllerDoorInput,
  type UpdateControllerInput,
  type UpdateGatewayInput,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import {
  AccessIntegrationsService,
  type ReplacedCodes,
} from '../access/access-integrations.service';
import { generateEnrolCode, hashEnrolCode } from '../access/gateway/gateway-code';
import { GatewayCodesService } from '../access/gateway/gateway-codes.service';
import { GatewayMaintenanceService } from '../access/gateway/gateway-maintenance.service';
import { GatewaySignalService } from '../access/gateway/gateway-signal.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { AccessDeviceType, Prisma } from '@storageos/database';

const INCLUDE = {
  facility: { select: { name: true } },
  controllers: {
    orderBy: { createdAt: 'asc' },
    include: {
      doors: {
        orderBy: { controllerDoor: 'asc' },
        include: { unit: { select: { code: true } } },
      },
    },
  },
} satisfies Prisma.GatewayInclude;
type GatewayRow = Prisma.GatewayGetPayload<{ include: typeof INCLUDE }>;

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && (err as { code?: string }).code === 'P2002';
}

/** Alta y configuración de los gateways de un negocio. Solo el super admin. */
@Injectable()
export class AdminGatewaysService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly signal: GatewaySignalService,
    private readonly codes: GatewayCodesService,
    private readonly maintenance: GatewayMaintenanceService,
    private readonly access: AccessIntegrationsService,
  ) {}

  async list(tenantId: string): Promise<AdminGatewayDto[]> {
    const rows = await this.admin.gateway.findMany({
      where: { tenantId },
      include: INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    const counts = await this.codes.counts(tenantId);
    return rows.map((g) => this.toDto(g, counts));
  }

  async create(tenantId: string, input: CreateGatewayInput): Promise<GatewayEnrolCodeDto> {
    const facility = await this.admin.facility.findFirst({
      where: { id: input.facilityId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
    const code = this.newCode();
    try {
      const created = await this.admin.gateway.create({
        data: {
          tenantId,
          facilityId: input.facilityId,
          name: input.name,
          connectionMode: input.connectionMode,
          ...code.data,
        },
        select: { id: true },
      });
      return await this.withCode(tenantId, created.id, code);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'facility_has_gateway',
          message: 'Este local ya tiene un gateway. Para cambiar el equipo, pide un código nuevo',
        });
      }
      throw err;
    }
  }

  async update(tenantId: string, id: string, input: UpdateGatewayInput): Promise<AdminGatewayDto> {
    await this.findOrThrow(tenantId, id);
    await this.admin.gateway.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.connectionMode !== undefined ? { connectionMode: input.connectionMode } : {}),
        ...(input.updateChannel !== undefined ? { updateChannel: input.updateChannel } : {}),
        ...(input.retryFailedUpdates ? { failedVersions: [] } : {}),
      },
    });
    return this.changed(tenantId, id);
  }

  /**
   * Código para dar de alta un equipo (el primero o uno de repuesto). El que hubiera
   * sigue funcionando hasta que el nuevo lo use.
   */
  async renewCode(tenantId: string, id: string): Promise<GatewayEnrolCodeDto> {
    await this.findOrThrow(tenantId, id);
    const code = this.newCode();
    await this.admin.gateway.update({ where: { id }, data: code.data });
    return this.withCode(tenantId, id, code);
  }

  /** Equipo perdido o robado: deja de poder conectarse en el acto. */
  async disconnect(tenantId: string, id: string): Promise<AdminGatewayDto> {
    await this.findOrThrow(tenantId, id);
    await this.admin.gateway.update({
      where: { id },
      data: {
        publicKey: null,
        enrolledAt: null,
        enrolCodeHash: null,
        enrolCodeExpiresAt: null,
        enrolCodeUsedAt: null,
      },
    });
    await this.maintenance.closeForGateway(id);
    // Si estaba esperando órdenes, que deje de esperar: al despertar ya no le vale la clave.
    this.signal.wake(tenantId);
    return this.changed(tenantId, id);
  }

  /** Lo mismo y, además, los PIN que el equipo guardaba dejan de valer. */
  async lost(tenantId: string, id: string): Promise<ReplacedCodes> {
    const gateway = await this.findOrThrow(tenantId, id);
    await this.disconnect(tenantId, id);
    return this.access.replaceFacilityCodes(tenantId, gateway.facilityId);
  }

  async addController(
    tenantId: string,
    gatewayId: string,
    input: CreateControllerInput,
  ): Promise<AdminGatewayDto> {
    await this.findOrThrow(tenantId, gatewayId);
    const { password, ...rest } = input;
    await this.admin.accessController.create({
      data: {
        tenantId,
        gatewayId,
        ...rest,
        passwordEncrypted: this.crypto.encryptString(password, tenantId),
      },
    });
    return this.changed(tenantId, gatewayId);
  }

  async updateController(
    tenantId: string,
    gatewayId: string,
    id: string,
    input: UpdateControllerInput,
  ): Promise<AdminGatewayDto> {
    await this.controllerOrThrow(tenantId, gatewayId, id);
    await this.admin.accessController.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.password !== undefined
          ? { passwordEncrypted: this.crypto.encryptString(input.password, tenantId) }
          : {}),
      },
    });
    return this.changed(tenantId, gatewayId);
  }

  /**
   * Con códigos dentro no se borra: nadie podría quitarlos después y seguirían abriendo.
   * Primero se desactivan sus puertas y el gateway los retira.
   */
  async removeController(
    tenantId: string,
    gatewayId: string,
    id: string,
    force: boolean,
  ): Promise<AdminGatewayDto> {
    await this.controllerOrThrow(tenantId, gatewayId, id);
    const codes = await this.admin.accessCredentialSync.count({
      where: { tenantId, device: { controllerId: id }, hardwareRef: { not: '' } },
    });
    if (codes > 0 && !force) {
      throw new ConflictException({
        code: 'controller_has_codes',
        message:
          'La controladora aún tiene códigos guardados. Desactiva antes sus puertas y espera a que el gateway los quite',
        details: { codes },
      });
    }
    await this.admin.$transaction([
      this.admin.accessDevice.deleteMany({ where: { tenantId, controllerId: id } }),
      this.admin.accessController.delete({ where: { id } }),
    ]);
    return this.changed(tenantId, gatewayId);
  }

  async addDoor(
    tenantId: string,
    gatewayId: string,
    controllerId: string,
    input: CreateControllerDoorInput,
  ): Promise<AdminGatewayDto> {
    const gateway = await this.findOrThrow(tenantId, gatewayId);
    await this.controllerOrThrow(tenantId, gatewayId, controllerId);
    if (input.unitId) {
      const unit = await this.admin.unit.findFirst({
        where: { id: input.unitId, tenantId, facilityId: gateway.facilityId },
        select: { id: true },
      });
      if (!unit) {
        throw new BadRequestException({
          code: 'unit_not_in_facility',
          message: 'Ese trastero no es de este local',
        });
      }
    }
    try {
      await this.admin.accessDevice.create({
        data: {
          tenantId,
          facilityId: gateway.facilityId,
          unitId: input.unitId ?? null,
          type: input.type as AccessDeviceType,
          name: input.name,
          hardwareId: `gw:${controllerId}:${input.door}`,
          provider: 'gateway',
          controllerId,
          controllerDoor: input.door,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'door_already_added',
          message: 'Esa puerta de la controladora ya está dada de alta',
        });
      }
      throw err;
    }
    return this.changed(tenantId, gatewayId);
  }

  async updateDoor(
    tenantId: string,
    gatewayId: string,
    controllerId: string,
    deviceId: string,
    input: UpdateControllerDoorInput,
  ): Promise<AdminGatewayDto> {
    await this.doorOrThrow(tenantId, gatewayId, controllerId, deviceId);
    await this.admin.accessDevice.update({
      where: { id: deviceId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    return this.changed(tenantId, gatewayId);
  }

  /** Como la controladora: primero se desactiva y el gateway retira sus códigos. */
  async removeDoor(
    tenantId: string,
    gatewayId: string,
    controllerId: string,
    deviceId: string,
  ): Promise<AdminGatewayDto> {
    await this.doorOrThrow(tenantId, gatewayId, controllerId, deviceId);
    const codes = await this.admin.accessCredentialSync.count({
      where: { tenantId, deviceId, hardwareRef: { not: '' } },
    });
    if (codes > 0) {
      throw new ConflictException({
        code: 'door_has_codes',
        message:
          'La puerta aún tiene códigos guardados. Desactívala antes y espera a que el gateway los quite',
        details: { codes },
      });
    }
    await this.admin.accessDevice.delete({ where: { id: deviceId } });
    return this.changed(tenantId, gatewayId);
  }

  // ---------------------------------------------------------------------------

  private async doorOrThrow(
    tenantId: string,
    gatewayId: string,
    controllerId: string,
    deviceId: string,
  ): Promise<void> {
    const row = await this.admin.accessDevice.findFirst({
      where: { id: deviceId, tenantId, controllerId, controller: { gatewayId } },
      select: { id: true },
    });
    if (!row) {
      throw new NotFoundException({ code: 'door_not_found', message: 'Puerta no encontrada' });
    }
  }

  private newCode() {
    const code = generateEnrolCode();
    const expiresAt = new Date(Date.now() + GATEWAY_ENROL_CODE_DAYS * 24 * 60 * 60_000);
    return {
      code,
      expiresAt,
      data: {
        enrolCodeHash: hashEnrolCode(code),
        enrolCodeExpiresAt: expiresAt,
        enrolCodeUsedAt: null,
      },
    };
  }

  private async withCode(
    tenantId: string,
    id: string,
    code: { code: string; expiresAt: Date },
  ): Promise<GatewayEnrolCodeDto> {
    return {
      gateway: await this.get(tenantId, id),
      code: code.code,
      expiresAt: code.expiresAt.toISOString(),
    };
  }

  private async findOrThrow(tenantId: string, id: string) {
    const row = await this.admin.gateway.findFirst({
      where: { id, tenantId },
      select: { id: true, facilityId: true },
    });
    if (!row) {
      throw new NotFoundException({ code: 'gateway_not_found', message: 'Gateway no encontrado' });
    }
    return row;
  }

  private async controllerOrThrow(tenantId: string, gatewayId: string, id: string): Promise<void> {
    const row = await this.admin.accessController.findFirst({
      where: { id, gatewayId, tenantId },
      select: { id: true },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'controller_not_found',
        message: 'Controladora no encontrada',
      });
    }
  }

  /** El gateway vuelve a pedir su configuración en cuanto se le despierta. */
  private async changed(tenantId: string, id: string): Promise<AdminGatewayDto> {
    this.signal.wake(tenantId);
    return this.get(tenantId, id);
  }

  private async get(tenantId: string, id: string): Promise<AdminGatewayDto> {
    const row = await this.admin.gateway.findFirstOrThrow({
      where: { id, tenantId },
      include: INCLUDE,
    });
    return this.toDto(row, await this.codes.counts(tenantId));
  }

  private toDto(
    g: GatewayRow,
    counts: Map<string, { pending: number; failed: number }>,
  ): AdminGatewayDto {
    const online =
      !!g.publicKey &&
      !!g.lastSeenAt &&
      Date.now() - g.lastSeenAt.getTime() < GATEWAY_OFFLINE_SECONDS * 1000;
    const codePending = g.enrolCodeHash && !g.enrolCodeUsedAt;
    return {
      id: g.id,
      facilityId: g.facilityId,
      facilityName: g.facility.name,
      name: g.name,
      connectionMode: g.connectionMode as GatewayConnectionMode,
      enrolledAt: g.enrolledAt?.toISOString() ?? null,
      enrolCodeExpiresAt: codePending ? (g.enrolCodeExpiresAt?.toISOString() ?? null) : null,
      isOnline: online,
      lastSeenAt: g.lastSeenAt?.toISOString() ?? null,
      version: g.version,
      arch: (g.arch as GatewayArch | null) ?? null,
      health: (g.health ?? {}) as GatewayHealth,
      updateChannel: g.updateChannel as GatewayUpdateChannel,
      lastUpdate: (g.lastUpdate as GatewayLastUpdateDto | null) ?? null,
      failedVersions: g.failedVersions,
      // Sin gateway conectado no se sabe: el modo rescate solo se enseña si habla.
      rescueActive: online && g.rescueActive,
      commissionedAt: g.commissionedAt?.toISOString() ?? null,
      controllers: g.controllers.map((c) => ({
        id: c.id,
        vendor: c.vendor as ControllerVendor,
        name: c.name,
        address: c.address,
        username: c.username,
        // Sin gateway no se sabe nada de ella, diga lo que dijera la última vez.
        isOnline: online && c.isOnline,
        lastSeenAt: c.lastSeenAt?.toISOString() ?? null,
        lastError: c.lastError,
        model: c.model,
        serial: c.serial,
        firmware: c.firmware,
        doorCount: c.doorCount,
        foundAddress: c.foundAddress,
        certChanged: c.certChanged,
        certFingerprint: c.certChanged ? c.certFingerprint : null,
        doors: c.doors.map((d) => ({
          deviceId: d.id,
          door: d.controllerDoor ?? 0,
          name: d.name,
          isActive: d.isActive,
          unitCode: d.unit?.code ?? null,
        })),
        ordersPending: counts.get(c.id)?.pending ?? 0,
        ordersFailed: counts.get(c.id)?.failed ?? 0,
      })),
    };
  }
}
