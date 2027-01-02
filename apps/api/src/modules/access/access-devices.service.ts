import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hash as argonHash } from '@node-rs/argon2';
import { GATEWAY_OFFLINE_SECONDS } from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { assertFacilityAllowed, resolveFacilityFilter } from '../../common/facility-scope';
import { isSafeOutboundUrl } from '../../common/security/safe-outbound-url';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import { AccessAlertsService } from './access-alerts.service';
import { apiKeyPreview } from './device-api-key';
import { currentDoorState } from './door-state';
import { GatewaySignalService } from './gateway/gateway-signal.service';
import { GATEWAY_WATCH_OFFLINE_MINUTES } from './gateway/gateway-watch.service';
import { LockProviderRegistry } from './providers/lock-provider.registry';
import { isUnconnectedDevice } from './unconnected-device';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type {
  AccessDevice,
  AccessDeviceType,
  AccessMethod,
  AccessResult,
  Prisma,
} from '@storageos/database';
import type {
  AccessDeviceDto,
  AccessDeviceTypeValue,
  AccessDeviceWithKeyDto,
  CreateDeviceInput,
  UpdateDeviceInput,
  TestDeviceConnectionInput,
} from '@storageos/shared';

interface ListFilters {
  facilityId?: string;
  type?: AccessDeviceTypeValue;
  isOnline?: boolean;
  /** Permisos por local: si está, solo dispositivos de esos locales. */
  facilityScope?: string[] | null;
}

const INCLUDE = {
  facility: { select: { name: true } },
  unit: { select: { code: true } },
  controller: {
    select: { isOnline: true, lastSeenAt: true, gateway: { select: { lastSeenAt: true } } },
  },
} satisfies Prisma.AccessDeviceInclude;
type DeviceWithIncludes = Prisma.AccessDeviceGetPayload<{ include: typeof INCLUDE }>;

function generateApiKey(): string {
  return randomBytes(32).toString('base64url');
}

/** Sin señal en este tiempo, un equipo que se puede consultar cuenta como caído. */
const DEVICE_OFFLINE_MINUTES = 15;

@Injectable()
export class AccessDevicesService {
  private readonly logger = new Logger(AccessDevicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly locks: LockProviderRegistry,
    private readonly alerts: AccessAlertsService,
    private readonly admin: PrismaAdminService,
    private readonly gateways: GatewaySignalService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Prueba un equipo antes de guardarlo: nunca abre nada. */
  async testConnection(
    tenantId: string,
    input: TestDeviceConnectionInput,
  ): Promise<{ supported: boolean; online: boolean; message?: string }> {
    const check = await isSafeOutboundUrl(input.controlUrl);
    if (!check.safe) {
      return {
        supported: true,
        online: false,
        message: 'Esa dirección no se puede usar: tiene que alcanzarse desde internet.',
      };
    }
    return this.locks.resolve(input.provider).ping({
      tenantId,
      deviceId: 'test',
      controlUrl: input.controlUrl,
      controlSecret: input.controlSecret ?? null,
    });
  }

  /**
   * Repaso de la conexión. Solo se juzga lo que se puede saber: los equipos con
   * dirección se consultan y los que mandan latido se miden por él; del resto no
   * se sabe nada hasta que alguien pase por la puerta.
   */
  async checkAll(now = new Date()): Promise<{ online: number; offline: number }> {
    const devices = await this.admin.accessDevice.findMany({
      where: {
        isActive: true,
        facility: { deletedAt: null },
        OR: [{ controlUrl: { not: null } }, { lastHeartbeatAt: { not: null } }],
      },
      include: { controller: { select: { gateway: { select: { lastSeenAt: true } } } } },
    });
    const gatewayLimit = now.getTime() - GATEWAY_WATCH_OFFLINE_MINUTES * 60_000;
    const limit = now.getTime() - DEVICE_OFFLINE_MINUTES * 60_000;
    let online = 0;
    let offline = 0;
    for (const device of devices) {
      if (device.lastSeenAt && device.lastSeenAt.getTime() > limit) {
        online += 1;
        continue;
      }
      const safety = await this.assertControlUrlSafe(device);
      const res =
        device.controlUrl && safety.safe
          ? await this.locks.resolve(device.provider).ping({
              tenantId: device.tenantId,
              deviceId: device.id,
              ...this.controlArgs(device),
            })
          : { supported: !!device.lastHeartbeatAt, online: false };
      if (!res.supported) continue;
      if (res.online) {
        online += 1;
        await this.admin.accessDevice.update({
          where: { id: device.id },
          data: { isOnline: true, lastSeenAt: now, offlineNotifiedAt: null },
        });
        continue;
      }
      offline += 1;
      const claimed = await this.admin.accessDevice.updateMany({
        where: { id: device.id, offlineNotifiedAt: null },
        data: { isOnline: false, offlineNotifiedAt: now },
      });
      // Si se ha caído el gateway entero, ya se avisa una vez por él: no una por puerta.
      const gatewaySeen = device.controller?.gateway.lastSeenAt?.getTime();
      const gatewayDown = gatewaySeen !== undefined && gatewaySeen < gatewayLimit;
      if (claimed.count === 1 && !gatewayDown) {
        await this.alerts.notify(device.tenantId, 'deviceOffline', device.id, {
          type: 'access.device_offline',
          title: `${device.name} se ha quedado sin conexión`,
          body: 'No responde. Quien use el teclado o el lector puede no poder entrar.',
          link: '/access/devices',
          facilityId: device.facilityId,
        });
      }
    }
    return { online, offline };
  }

  private managedByGateway(): BadRequestException {
    return new BadRequestException({
      code: 'device_managed_by_gateway',
      message: 'Esta puerta la lleva el gateway del local: su conexión no se cambia aquí',
    });
  }

  private async assertFacility(tenantId: string, facilityId: string): Promise<void> {
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({ where: { id: facilityId, deletedAt: null }, select: { id: true } }),
      tenantId,
    );
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
  }

  private async assertUnitInFacility(
    tenantId: string,
    unitId: string,
    facilityId: string,
  ): Promise<void> {
    const unit = await this.prisma.withTenant(
      (tx) => tx.unit.findFirst({ where: { id: unitId, facilityId }, select: { id: true } }),
      tenantId,
    );
    if (!unit) {
      throw new BadRequestException({
        code: 'unit_not_in_facility',
        message: 'Ese trastero no es de este local',
      });
    }
  }

  async list(tenantId: string, filters: ListFilters): Promise<AccessDeviceDto[]> {
    const where: Prisma.AccessDeviceWhereInput = {};
    const facFilter = resolveFacilityFilter(filters.facilityScope, filters.facilityId);
    if (facFilter === null) return []; // local pedido fuera del scope del usuario
    if (facFilter) where.facilityId = { in: facFilter };
    if (filters.type) where.type = filters.type as AccessDeviceType;
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.findMany({
          where,
          include: INCLUDE,
          orderBy: [{ facilityId: 'asc' }, { name: 'asc' }],
        }),
      tenantId,
    );
    const devices = rows.map((r) => this.toDto(r));
    return filters.isOnline === undefined
      ? devices
      : devices.filter((d) => d.isOnline === filters.isOnline);
  }

  async detail(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<AccessDeviceDto> {
    return this.toDto(await this.findOrThrow(tenantId, id, facilityScope));
  }

  private assertConnected(device: { provider: string | null }): void {
    const lock = this.config.get('LOCK_PROVIDER', { infer: true });
    const env = this.config.get('NODE_ENV', { infer: true });
    if (!isUnconnectedDevice(device, lock, env)) return;
    throw new ConflictException({
      code: 'device_unconnected',
      message: 'Esta puerta no tiene cerradura conectada',
    });
  }

  /**
   * Con gateway, los PIN son de 4 cifras y se teclean con el número de usuario delante: una
   * cerradura que abre con el PIN solo no los entiende. Se avisa antes de darla de alta.
   */
  private async assertNoKeypadPins(tenantId: string): Promise<void> {
    const short = await this.prisma.withTenant(async (tx) => {
      if ((await tx.gateway.count()) === 0) return 0;
      const [row] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM access_credentials
        WHERE method = 'pin' AND status IN ('active', 'suspended', 'pending')
          AND length(coalesce(secret_preview, '')) < 4`;
      return row?.n ?? 0;
    }, tenantId);
    if (short === 0) return;
    throw new ConflictException({
      code: 'keypad_pins_exist',
      message:
        `Hay ${short === 1 ? 'un PIN' : `${short} PIN`} de 4 cifras con número de usuario (puertas con gateway). ` +
        'Esta cerradura lee el PIN solo y no los aceptará: a quien tenga que abrirla habrá que cambiarle el PIN. ' +
        'Los códigos nuevos serán de 6 a 8 cifras. Confirma para darla de alta igualmente.',
      details: { shortPins: short },
    });
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateDeviceInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<AccessDeviceWithKeyDto> {
    await this.assertFacility(args.tenantId, args.input.facilityId);
    if (args.input.unitId) {
      await this.assertUnitInFacility(args.tenantId, args.input.unitId, args.input.facilityId);
    }
    if (!args.input.acceptKeypadPins) await this.assertNoKeypadPins(args.tenantId);
    const apiKey = generateApiKey();
    const apiKeyHash = await argonHash(apiKey);
    const preview = apiKeyPreview(apiKey);

    const data: Prisma.AccessDeviceUncheckedCreateInput = {
      tenantId: args.tenantId,
      facilityId: args.input.facilityId,
      unitId: args.input.unitId ?? null,
      type: args.input.type as AccessDeviceType,
      name: args.input.name,
      hardwareId: args.input.hardwareId,
      apiKeyHash,
      apiKeyPreview: preview,
      mqttTopic: args.input.mqttTopic?.trim() || null,
      provider: args.input.provider ?? null,
      controlUrl: args.input.controlUrl?.trim() || null,
      controlSecretEncrypted: args.input.controlSecret
        ? this.crypto.encryptString(args.input.controlSecret, args.tenantId)
        : null,
      metadata: args.input.metadata as Prisma.InputJsonValue,
    };
    let created;
    try {
      created = await this.prisma.withTenant(
        (tx) => tx.accessDevice.create({ data, include: INCLUDE }),
        args.tenantId,
      );
    } catch (err) {
      if (err instanceof Error && 'code' in err && (err as { code?: string }).code === 'P2002') {
        throw new ConflictException({
          code: 'device_hardware_id_taken',
          message: 'Ya existe un device con ese hardwareId',
        });
      }
      throw err;
    }
    await this.writeAudit('access.device_created', args, created.id);
    return { ...this.toDto(created), revealedApiKey: apiKey };
  }

  async update(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UpdateDeviceInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<AccessDeviceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    const data: Prisma.AccessDeviceUncheckedUpdateInput = {};
    const input = args.input;
    // Al reactivar una cerradura de solo PIN, el mismo aviso que al darla de alta.
    if (input.isActive === true && !existing.isActive && !existing.controllerId) {
      if (!input.acceptKeypadPins) await this.assertNoKeypadPins(args.tenantId);
    }
    if (
      existing.controllerId &&
      (
        [
          'facilityId',
          'provider',
          'hardwareId',
          'controlUrl',
          'controlSecret',
          'mqttTopic',
        ] as const
      ).some(
        (k) => input[k] !== undefined && input[k] !== null && input[k] !== existing[k as 'name'],
      )
    ) {
      throw this.managedByGateway();
    }
    if (input.facilityId !== undefined) {
      assertFacilityAllowed(args.facilityScope, input.facilityId);
      await this.assertFacility(args.tenantId, input.facilityId);
    }
    const unitId = input.unitId === undefined ? existing.unitId : input.unitId;
    if (unitId) {
      await this.assertUnitInFacility(
        args.tenantId,
        unitId,
        input.facilityId ?? existing.facilityId,
      );
    }
    if (input.doorContact !== undefined) {
      if (input.doorContact && !existing.controllerId) {
        throw new BadRequestException({
          code: 'door_contact_needs_gateway',
          message: 'Solo las puertas de un gateway pueden decir si están abiertas',
        });
      }
      data.doorContact = input.doorContact;
      data.doorState = null;
      data.doorStateAt = null;
    }
    if (input.name !== undefined) data.name = input.name;
    if (input.facilityId !== undefined) data.facilityId = input.facilityId;
    if (input.unitId !== undefined) data.unitId = input.unitId ?? null;
    if (input.type !== undefined) data.type = input.type as AccessDeviceType;
    if (input.hardwareId !== undefined) data.hardwareId = input.hardwareId;
    if (input.mqttTopic !== undefined) data.mqttTopic = input.mqttTopic?.trim() || null;
    if (input.provider !== undefined) data.provider = input.provider ?? null;
    if (input.controlUrl !== undefined) data.controlUrl = input.controlUrl?.trim() || null;
    if (input.controlSecret !== undefined)
      data.controlSecretEncrypted = input.controlSecret
        ? this.crypto.encryptString(input.controlSecret, args.tenantId)
        : null;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.metadata !== undefined) data.metadata = input.metadata as Prisma.InputJsonValue;

    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.update({
          where: { id: args.id },
          data,
          include: INCLUDE,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.device_updated', args, args.id);
    if (existing.controllerId) this.gateways.wake(args.tenantId);
    return this.toDto(updated);
  }

  async regenerateApiKey(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<AccessDeviceWithKeyDto> {
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    if (existing.controllerId) throw this.managedByGateway();
    const apiKey = generateApiKey();
    const apiKeyHash = await argonHash(apiKey);
    const preview = apiKeyPreview(apiKey);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.update({
          where: { id: args.id },
          data: { apiKeyHash, apiKeyPreview: preview },
          include: INCLUDE,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.device_api_key_regenerated', args, args.id);
    return { ...this.toDto(updated), revealedApiKey: apiKey };
  }

  async remove(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<void> {
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    if (existing.controllerId) throw this.managedByGateway();
    await this.prisma.withTenant(
      (tx) => tx.accessDevice.delete({ where: { id: args.id } }),
      args.tenantId,
    );
    await this.writeAudit('access.device_deleted', args, args.id);
  }

  async ping(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<{ supported: boolean; online: boolean }> {
    const device = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertConnected(device);
    const safety = await this.assertControlUrlSafe(device);
    const result = safety.safe
      ? await this.locks.resolve(device.provider).ping({
          tenantId: args.tenantId,
          deviceId: device.id,
          mqttTopic: device.mqttTopic,
          ...this.controlArgs(device),
        })
      : { supported: true, online: false };
    if (result.supported) {
      await this.prisma.withTenant(
        (tx) =>
          tx.accessDevice.update({
            where: { id: device.id },
            data: {
              isOnline: result.online,
              ...(result.online ? { lastSeenAt: new Date() } : {}),
            },
          }),
        args.tenantId,
      );
    }
    await this.writeAudit('access.device_pinged', args, device.id);
    return result;
  }

  /**
   * Apertura remota disparada por el staff (no por un device en la puerta).
   * Llama al `LockProvider` y registra el intento en `access_logs`.
   */
  async remoteOpen(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<{ dispatched: boolean; message?: string }> {
    const device = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertConnected(device);
    // Desactivado también queda el de un local borrado: de ahí no se abre nada.
    if (!device.isActive) {
      throw new ConflictException({
        code: 'device_inactive',
        message: 'Este dispositivo está desactivado',
      });
    }
    const safety = await this.assertControlUrlSafe(device);
    const result = safety.safe
      ? await this.locks.resolve(device.provider).open({
          tenantId: args.tenantId,
          deviceId: device.id,
          mqttTopic: device.mqttTopic,
          ...this.controlArgs(device),
        })
      : { dispatched: false, message: safety.message };
    await this.prisma.withTenant(
      (tx) =>
        tx.accessLog.create({
          data: {
            tenantId: args.tenantId,
            deviceId: device.id,
            // No hay método de credencial en una apertura remota; usamos 'pin'
            // como placeholder del enum y `metadata.remote` lo identifica.
            method: 'pin' as AccessMethod,
            result: (result.dispatched ? 'allowed' : 'error') as AccessResult,
            reason: result.dispatched ? 'remote_open_by_staff' : (result.message ?? 'lock_error'),
            metadata: { remote: true, userId: args.userId },
          },
        }),
      args.tenantId,
    );
    if (result.dispatched) {
      await this.prisma.withTenant(
        (tx) =>
          tx.accessDevice.update({
            where: { id: device.id },
            data: { isOnline: true, lastSeenAt: new Date() },
          }),
        args.tenantId,
      );
    }
    await this.writeAudit('access.device_remote_open', args, device.id);
    return {
      dispatched: result.dispatched,
      ...(result.message ? { message: result.message } : {}),
    };
  }

  /** Cierre remoto / lockdown del device (echa el cerrojo). */
  async remoteClose(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<{ dispatched: boolean; message?: string }> {
    const device = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertConnected(device);
    const safety = await this.assertControlUrlSafe(device);
    const result = safety.safe
      ? await this.locks.resolve(device.provider).close({
          tenantId: args.tenantId,
          deviceId: device.id,
          mqttTopic: device.mqttTopic,
          ...this.controlArgs(device),
        })
      : { dispatched: false, message: safety.message };
    await this.prisma.withTenant(
      (tx) =>
        tx.accessLog.create({
          data: {
            tenantId: args.tenantId,
            deviceId: device.id,
            method: 'pin' as AccessMethod,
            result: (result.dispatched ? 'allowed' : 'error') as AccessResult,
            reason: result.dispatched ? 'remote_close_by_staff' : (result.message ?? 'lock_error'),
            metadata: { remote: true, action: 'close', userId: args.userId },
          },
        }),
      args.tenantId,
    );
    await this.writeAudit('access.device_remote_close', args, device.id);
    return {
      dispatched: result.dispatched,
      ...(result.message ? { message: result.message } : {}),
    };
  }

  /**
   * SSRF: el `controlUrl` lo configura el propio tenant y solo el provider
   * `http` lo usa para un fetch real saliente (los demás lo ignoran, no hace
   * falta validarlo para ellos). El servidor cloud no tiene
   * acceso a la LAN real del cliente, así que una respuesta genuina de una
   * IP privada/loopback solo puede venir de infraestructura de la propia
   * plataforma (red interna de Docker, metadata cloud) — se corta ANTES de
   * intentar el fetch, sin llegar a tocar el provider.
   */
  private async assertControlUrlSafe(
    device: AccessDevice,
  ): Promise<{ safe: boolean; message?: string }> {
    // Cuenta el provider que se va a usar: sin uno propio es el global.
    if (this.locks.resolve(device.provider).name === 'http' && device.controlUrl) {
      const check = await isSafeOutboundUrl(device.controlUrl);
      if (!check.safe) {
        this.logger.warn(
          `[access-devices] controlUrl no permitida (${check.reason}) para device ${device.id}`,
        );
        return { safe: false, message: 'control_url_unsafe' };
      }
    }
    return { safe: true };
  }

  /** Descifra el secreto HMAC del device y lo pasa al provider HTTP. */
  private controlArgs(device: AccessDevice): {
    controlUrl: string | null;
    controlSecret: string | null;
  } {
    return {
      controlUrl: device.controlUrl,
      controlSecret: device.controlSecretEncrypted
        ? this.crypto.decryptString(device.controlSecretEncrypted, device.tenantId)
        : null,
    };
  }

  private async findOrThrow(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<DeviceWithIncludes> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.findFirst({
          where: { id },
          include: INCLUDE,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'device_not_found',
        message: 'Dispositivo no encontrado',
      });
    }
    assertFacilityAllowed(facilityScope, row.facilityId);
    return row as DeviceWithIncludes;
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string; meta: RequestMeta },
    entityId: string,
  ): Promise<void> {
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action,
      entityType: 'AccessDevice',
      entityId,
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  private toDto(d: DeviceWithIncludes): AccessDeviceDto {
    // De una puerta de gateway se sabe lo que diga él, y solo mientras tenga conexión.
    const seen = d.controller?.gateway.lastSeenAt;
    const gatewayOnline = !!seen && Date.now() - seen.getTime() < GATEWAY_OFFLINE_SECONDS * 1000;
    const lastSeenAt = d.controller ? d.controller.lastSeenAt : d.lastSeenAt;
    return {
      id: d.id,
      facilityId: d.facilityId,
      facilityName: d.facility?.name ?? '',
      unitId: d.unitId,
      unitCode: d.unit?.code ?? null,
      type: d.type as AccessDeviceTypeValue,
      name: d.name,
      hardwareId: d.hardwareId,
      apiKeyPreview: d.apiKeyPreview,
      mqttTopic: d.mqttTopic,
      provider: d.provider,
      controlUrl: d.controlUrl,
      hasControlSecret: d.controlSecretEncrypted !== null,
      isOnline: d.controller ? gatewayOnline && d.controller.isOnline : d.isOnline,
      lastSeenAt: lastSeenAt?.toISOString() ?? null,
      isActive: d.isActive,
      gatewayDoor: d.controllerId !== null,
      doorContact: d.doorContact,
      doorState: currentDoorState(d),
      metadata: (d.metadata ?? {}) as Record<string, unknown>,
      createdAt: d.createdAt.toISOString(),
    };
  }
}
