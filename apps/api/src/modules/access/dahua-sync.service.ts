import { Injectable, Logger } from '@nestjs/common';

import { CryptoService } from '../../common/crypto/crypto.service';
import { syncRowShouldExist } from '../../common/pending-access-revocation';
import { isSafeOutboundUrl } from '../../common/security/safe-outbound-url';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';

import { GatewaySignalService } from './gateway/gateway-signal.service';
import { type SyncDevice, type SyncState } from './providers/credential-sync-provider';
import { SyncProviderRegistry } from './providers/sync-provider.registry';

import type {
  AccessCredential,
  AccessDevice,
  AccessMethod,
  AccessResult,
} from '@storageos/database';
import type { AccessSyncDeviceDto } from '@storageos/shared';

/** Device con la timezone de su local (para las fechas de validez del terminal). */
type DeviceWithFacility = AccessDevice & { facility?: { timezone: string } | null };

/** Include común: la timezone del local viaja con el device a `toSyncDevice`. */
const DEVICE_FACILITY_INCLUDE = { facility: { select: { timezone: true } } } as const;

/** Estado de credencial → estado de sincronización (pending = no se sincroniza). */
function toSyncState(status: string): SyncState | null {
  if (status === 'active') return 'active';
  if (status === 'suspended') return 'suspended';
  if (status === 'revoked') return 'revoked';
  return null; // pending
}

/**
 * Orquestación del Patrón B (sincronización de credenciales a terminales
 * autónomos). Es la lógica NUESTRA (independiente del fabricante): decide qué
 * terminales tocar, propaga altas/estados y reconcilia los registros de acceso
 * hacia `access_logs`. El detalle del protocolo vive en el `CredentialSyncProvider`
 * (Dahua/stub). Todo best-effort: nunca rompe el flujo de credenciales.
 */
@Injectable()
export class DahuaSyncService {
  private readonly logger = new Logger(DahuaSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly registry: SyncProviderRegistry,
    private readonly files: FilesService,
    private readonly gateways: GatewaySignalService,
  ) {}

  private async toSyncDevice(d: DeviceWithFacility): Promise<SyncDevice> {
    // SSRF: `controlUrl` lo configura el tenant; el servidor cloud no tiene
    // acceso a la LAN real del cliente, así que una respuesta genuina de una
    // IP privada/loopback solo puede ser infraestructura de la propia
    // plataforma. Si no es segura, se anula (los providers ya tratan
    // `controlUrl: null` como "sin terminal configurado", sin intentar fetch).
    let controlUrl = d.controlUrl;
    if (controlUrl) {
      const check = await isSafeOutboundUrl(controlUrl);
      if (!check.safe) {
        this.logger.warn(
          `[dahua-sync] controlUrl no permitida (${check.reason}) para device ${d.id}`,
        );
        controlUrl = null;
      }
    }
    return {
      id: d.id,
      hardwareId: d.hardwareId,
      channel: Number((d.metadata as { channel?: number } | null)?.channel ?? 1),
      controlUrl,
      controlSecret: d.controlSecretEncrypted
        ? this.crypto.decryptString(d.controlSecretEncrypted, d.tenantId)
        : null,
      timezone: d.facility?.timezone ?? 'Europe/Madrid',
    };
  }

  /** Secreto en claro de la credencial (PIN/QR descifrado, o UID RFID). */
  private secretOf(cred: AccessCredential): string | null {
    if (cred.method === ('rfid' as AccessMethod)) return cred.rfidUid;
    if (cred.secretEncrypted) return this.crypto.decryptString(cred.secretEncrypted, cred.tenantId);
    return null;
  }

  /** Terminales Patrón B en el scope de la credencial (o todos si scope vacío). */
  private async syncableDevices(
    tenantId: string,
    allowedFacilityIds: string[],
  ): Promise<DeviceWithFacility[]> {
    const devices = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.findMany({
          where: {
            isActive: true,
            ...(allowedFacilityIds.length > 0 ? { facilityId: { in: allowedFacilityIds } } : {}),
          },
          include: DEVICE_FACILITY_INCLUDE,
        }),
      tenantId,
    );
    return devices.filter((d) => this.registry.isSyncable(d.provider));
  }

  /** Propaga una credencial a los terminales de su scope (alta/actualización). */
  async syncCredential(tenantId: string, credentialId: string): Promise<void> {
    this.gateways.wake(tenantId);
    try {
      const cred = await this.prisma.withTenant(
        (tx) => tx.accessCredential.findFirst({ where: { id: credentialId } }),
        tenantId,
      );
      if (!cred) return;
      const state = toSyncState(cred.status);
      if (!state) return; // pending: aún no se sincroniza
      const isFace = cred.method === ('face' as AccessMethod);
      const secret = this.secretOf(cred);
      // Facial: el "secreto" es la foto (bucket privado), no un PIN/UID.
      let photoBase64: string | undefined;
      if (isFace) {
        if (!cred.facePhotoKey) return;
        try {
          photoBase64 = (
            await this.files.getObject({ bucket: 'uploads', key: cred.facePhotoKey })
          ).toString('base64');
        } catch {
          return; // sin la foto no hay nada que sincronizar
        }
      } else if (!secret) {
        return;
      }

      const unrestricted = cred.allowedFacilityIds.length === 0 && cred.allowedUnitIds.length === 0;
      const devices = (await this.syncableDevices(tenantId, cred.allowedFacilityIds)).filter(
        // Igual que al verificar: la cerradura de un trastero, solo para quien lo tiene.
        (d) => !d.unitId || unrestricted || cred.allowedUnitIds.includes(d.unitId),
      );
      const previous = await this.prisma.withTenant(
        (tx) =>
          tx.accessCredentialSync.findMany({
            // Las controladoras con gateway van por sus órdenes: solo él confirma.
            where: { credentialId: cred.id, device: { controllerId: null } },
            include: { device: { include: DEVICE_FACILITY_INCLUDE } },
          }),
        tenantId,
      );
      for (const device of devices) {
        const provider = this.registry.resolve(device.provider);
        if (!provider) continue;
        try {
          const syncDevice = await this.toSyncDevice(device);
          const { ref } = await provider.pushCredential(syncDevice, {
            credentialId: cred.id,
            customerId: cred.customerId,
            method: cred.method as 'pin' | 'qr' | 'rfid' | 'face',
            secret: secret ?? '',
            ...(photoBase64 ? { photoBase64, photoMimeType: 'image/jpeg' } : {}),
            label: cred.label,
            state,
            // Caducidad + límite de usos: sin ellos, un pase nocturno synced a un
            // terminal Patrón B validaría offline PARA SIEMPRE.
            validUntil: cred.expiresAt,
            validFrom: cred.validFrom,
            maxUses: cred.maxUses,
          });
          // Una tarjeta o un QR nuevos son otro registro en el terminal: el
          // anterior se borra para que deje de abrir.
          const before = previous.find((p) => p.deviceId === device.id);
          if (before?.hardwareRef && before.hardwareRef !== ref) {
            await provider.remove(syncDevice, before.hardwareRef);
          }
          await this.prisma.withTenant(
            (tx) =>
              tx.accessCredentialSync.upsert({
                where: { credentialId_deviceId: { credentialId: cred.id, deviceId: device.id } },
                create: {
                  tenantId,
                  credentialId: cred.id,
                  deviceId: device.id,
                  hardwareRef: ref,
                  state,
                },
                update: { lastError: null, hardwareRef: ref, state, syncedAt: new Date() },
              }),
            tenantId,
          );
        } catch (err) {
          this.logger.warn(
            `[sync] push credencial ${cred.id} → device ${device.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          await this.recordError(tenantId, cred.id, device.id, err);
        }
      }
      // Terminales que ya no le tocan (un traslado, un local quitado).
      const inScope = new Set(devices.map((d) => d.id));
      for (const row of previous.filter((p) => !inScope.has(p.deviceId))) {
        await this.removeFromDevice(tenantId, row);
      }
    } catch (err) {
      this.logger.warn(
        `[sync] syncCredential ${credentialId} falló: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async removeFromDevice(
    tenantId: string,
    row: { id: string; hardwareRef: string; device: DeviceWithFacility },
  ): Promise<void> {
    const provider = this.registry.resolve(row.device.provider);
    try {
      if (provider && row.hardwareRef) {
        await provider.remove(await this.toSyncDevice(row.device), row.hardwareRef);
      }
      await this.prisma.withTenant(
        (tx) => tx.accessCredentialSync.delete({ where: { id: row.id } }),
        tenantId,
      );
    } catch (err) {
      this.logger.warn(
        `[sync] quitar de ${row.device.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      // Queda constancia: el acceso sigue en el terminal hasta que se quite.
      await this.recordErrorById(tenantId, row.id, err);
    }
  }

  private async recordErrorById(tenantId: string, syncId: string, err: unknown): Promise<void> {
    const lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await this.prisma
      .withTenant(
        (tx) => tx.accessCredentialSync.updateMany({ where: { id: syncId }, data: { lastError } }),
        tenantId,
      )
      .catch((e) => this.logger.warn(`[sync] no se pudo anotar el fallo: ${String(e)}`));
  }

  /** Deja constancia del fallo: se ve en el estado de la sincronización. */
  private async recordError(
    tenantId: string,
    credentialId: string,
    deviceId: string,
    err: unknown,
  ): Promise<void> {
    const lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await this.prisma
      .withTenant(
        (tx) =>
          tx.accessCredentialSync.upsert({
            where: { credentialId_deviceId: { credentialId, deviceId } },
            create: { tenantId, credentialId, deviceId, hardwareRef: '', lastError },
            update: { lastError },
          }),
        tenantId,
      )
      .catch((e) => this.logger.warn(`[sync] no se pudo anotar el fallo: ${String(e)}`));
  }

  /** Cómo va cada terminal: qué debería tener, qué tiene y qué ha fallado. */
  async status(tenantId: string, facilityIds: string[] | null): Promise<AccessSyncDeviceDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const devices = (
        await tx.accessDevice.findMany({
          where: { isActive: true, ...(facilityIds ? { facilityId: { in: facilityIds } } : {}) },
          include: { facility: { select: { name: true } } },
          orderBy: { name: 'asc' },
        })
      ).filter((d) => this.registry.isSyncable(d.provider) && d.provider);
      if (devices.length === 0) return [];
      const creds = await tx.accessCredential.findMany({
        where: { status: { in: ['active', 'suspended'] } },
        select: { allowedFacilityIds: true, allowedUnitIds: true },
      });
      const rows = await tx.accessCredentialSync.findMany({
        where: { deviceId: { in: devices.map((d) => d.id) } },
        select: {
          deviceId: true,
          credentialId: true,
          lastError: true,
          credential: {
            select: {
              holderName: true,
              label: true,
              customer: { select: { firstName: true, lastName: true, companyName: true } },
            },
          },
        },
      });
      return devices.map((d) => {
        const own = rows.filter((r) => r.deviceId === d.id);
        const failed = own.filter((r) => r.lastError);
        return {
          deviceId: d.id,
          deviceName: d.name,
          facilityName: d.facility.name,
          expected: creds.filter((c) => {
            const everywhere = c.allowedFacilityIds.length === 0 && c.allowedUnitIds.length === 0;
            if (everywhere) return true;
            if (!c.allowedFacilityIds.includes(d.facilityId)) return false;
            return !d.unitId || c.allowedUnitIds.includes(d.unitId);
          }).length,
          synced: own.length - failed.length,
          failed: failed.length,
          errors: failed.slice(0, 20).map((r) => ({
            credentialId: r.credentialId,
            holderName:
              r.credential.holderName ??
              (r.credential.customer
                ? (r.credential.customer.companyName ??
                  `${r.credential.customer.firstName ?? ''} ${r.credential.customer.lastName ?? ''}`.trim())
                : (r.credential.label ?? 'Sin nombre')),
            error: r.lastError as string,
          })),
        };
      });
    }, tenantId);
  }

  /** Terminal nuevo: recibe las credenciales vivas que abren su local. */
  async syncDevice(tenantId: string, deviceId: string): Promise<number> {
    const device = await this.prisma.withTenant(
      (tx) => tx.accessDevice.findFirst({ where: { id: deviceId } }),
      tenantId,
    );
    if (!device?.isActive || !this.registry.isSyncable(device.provider)) return 0;
    const creds = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            status: { in: ['active', 'suspended'] },
            OR: [
              { allowedFacilityIds: { isEmpty: true } },
              { allowedFacilityIds: { has: device.facilityId } },
            ],
          },
          select: { id: true },
        }),
      tenantId,
    );
    for (const c of creds) await this.syncCredential(tenantId, c.id);
    return creds.length;
  }

  /** Propaga un cambio de estado (suspender/reactivar/revocar) a los terminales. */
  async applyState(tenantId: string, credentialId: string, state: SyncState): Promise<void> {
    this.gateways.wake(tenantId);
    try {
      const rows = await this.prisma.withTenant(
        (tx) =>
          tx.accessCredentialSync.findMany({
            where: { credentialId, device: { controllerId: null } },
            include: { device: { include: DEVICE_FACILITY_INCLUDE } },
          }),
        tenantId,
      );
      for (const row of rows) {
        const provider = this.registry.resolve(row.device.provider);
        if (!provider) continue;
        const dev = await this.toSyncDevice(row.device);
        try {
          if (state === 'revoked') {
            if (row.hardwareRef) await provider.remove(dev, row.hardwareRef);
            await this.prisma.withTenant(
              (tx) => tx.accessCredentialSync.delete({ where: { id: row.id } }),
              tenantId,
            );
          } else {
            if (!row.hardwareRef) continue;
            await provider.setState(dev, row.hardwareRef, state);
            await this.prisma.withTenant(
              (tx) =>
                tx.accessCredentialSync.update({
                  where: { id: row.id },
                  data: { state, lastError: null },
                }),
              tenantId,
            );
          }
        } catch (err) {
          this.logger.warn(
            `[sync] applyState ${credentialId}/${row.device.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          await this.recordError(tenantId, credentialId, row.deviceId, err);
        }
      }
    } catch (err) {
      this.logger.warn(
        `[sync] applyState ${credentialId} falló: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Vuelve a intentar quitar lo que debería haberse quitado de un terminal y
   * sigue en él (el terminal no respondía al revocar, caducar o cambiar el
   * alcance). Credencial viva → se vuelve a sincronizar (quita los terminales
   * que ya no le tocan); revocada o caducada → se quita de todos.
   */
  async retryCredentialRemoval(
    tenantId: string,
    credentialId: string,
    status: string,
  ): Promise<void> {
    if (status === 'active' || status === 'suspended') {
      await this.syncCredential(tenantId, credentialId);
    } else {
      await this.applyState(tenantId, credentialId, 'revoked');
    }
  }

  /** Repaso cross-tenant de lo pendiente de quitar (lo llama `access.sweep`). */
  async retryPendingRemovals(): Promise<number> {
    const rows = await this.admin.accessCredentialSync.findMany({
      where: { hardwareRef: { not: '' }, device: { isActive: true, controllerId: null } },
      select: {
        tenantId: true,
        credentialId: true,
        device: { select: { facilityId: true, unitId: true } },
        credential: {
          select: { status: true, allowedFacilityIds: true, allowedUnitIds: true },
        },
      },
      take: 5000,
    });
    const due = new Map<string, { tenantId: string; status: string }>();
    for (const r of rows) {
      if (!syncRowShouldExist(r.credential, r.device)) {
        due.set(r.credentialId, { tenantId: r.tenantId, status: r.credential.status });
      }
    }
    for (const [credentialId, c] of due) {
      try {
        await this.retryCredentialRemoval(c.tenantId, credentialId, c.status);
      } catch (err) {
        this.logger.warn(
          `[sync] reintento ${credentialId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return due.size;
  }

  /** ¿Sigue en el terminal esta fila de sincronización? */
  async syncRowExists(tenantId: string, syncId: string): Promise<boolean> {
    const row = await this.prisma.withTenant(
      (tx) => tx.accessCredentialSync.findFirst({ where: { id: syncId }, select: { id: true } }),
      tenantId,
    );
    return !!row;
  }

  /** Reconcilia los registros de acceso de un terminal → `access_logs`. */
  async reconcileDevice(tenantId: string, deviceId: string): Promise<{ imported: number }> {
    const device = await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.findFirst({ where: { id: deviceId }, include: DEVICE_FACILITY_INCLUDE }),
      tenantId,
    );
    if (!device) return { imported: 0 };
    const provider = this.registry.resolve(device.provider);
    if (!provider) return { imported: 0 };

    const events = await provider.pullEvents(
      await this.toSyncDevice(device),
      device.lastReconciledAt,
    );
    let imported = 0;
    let maxTs = device.lastReconciledAt?.getTime() ?? 0;
    for (const ev of events) {
      // Resuelve la credencial por el ref del hardware (best-effort).
      const sync = ev.credentialRef
        ? await this.prisma.withTenant(
            (tx) =>
              tx.accessCredentialSync.findFirst({
                where: { deviceId, hardwareRef: ev.credentialRef as string },
                select: {
                  credentialId: true,
                  credential: { select: { customerId: true } },
                },
              }),
            tenantId,
          )
        : null;
      await this.prisma.withTenant(
        (tx) =>
          tx.accessLog.create({
            data: {
              tenantId,
              deviceId,
              credentialId: sync?.credentialId ?? null,
              customerId: sync?.credential.customerId ?? null,
              method: ev.method as AccessMethod,
              result: (ev.allowed ? 'allowed' : 'denied_invalid_credential') as AccessResult,
              reason: 'reconciled_from_device',
              metadata: { offline: true, ...(ev.raw ?? {}) },
              occurredAt: ev.occurredAt,
            },
          }),
        tenantId,
      );
      if (ev.allowed && sync) {
        await this.prisma.withTenant(
          (tx) =>
            tx.accessCredential.updateMany({
              where: {
                id: sync.credentialId,
                OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: ev.occurredAt } }],
              },
              data: { lastUsedAt: ev.occurredAt },
            }),
          tenantId,
        );
      }
      imported += 1;
      maxTs = Math.max(maxTs, ev.occurredAt.getTime());
    }
    await this.prisma.withTenant(
      (tx) =>
        tx.accessDevice.update({
          where: { id: deviceId },
          data: {
            lastReconciledAt: new Date(Math.max(maxTs, Date.now() - 1)),
            ...(events.length > 0 ? { isOnline: true, lastSeenAt: new Date() } : {}),
          },
        }),
      tenantId,
    );
    return { imported };
  }

  /** Cron cross-tenant: reconcilia todos los terminales Patrón B. */
  async reconcileAllDue(): Promise<{ devices: number; imported: number }> {
    const devices = await this.admin.accessDevice.findMany({
      where: { isActive: true, provider: { in: ['dahua', 'stub'] } },
      select: { id: true, tenantId: true },
      take: 2000,
    });
    let imported = 0;
    for (const d of devices) {
      try {
        const r = await this.reconcileDevice(d.tenantId, d.id);
        imported += r.imported;
      } catch (err) {
        this.logger.warn(
          `[sync] reconcile device ${d.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { devices: devices.length, imported };
  }
}
