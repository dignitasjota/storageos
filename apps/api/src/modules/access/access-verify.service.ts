import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { verify as argonVerify } from '@node-rs/argon2';
import { accessWindowsFrom, isValidTimeZone, isWithinAccessWindows } from '@storageos/shared';

import { isPassSpent, passVisitStart, withinPassVisit } from '../../common/access-pass';
import { CryptoService } from '../../common/crypto/crypto.service';
import { insensitiveEquals, sameText } from '../../common/insensitive-match';
import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import { isSafeOutboundUrl } from '../../common/security/safe-outbound-url';
import { DOMAIN_EVENTS, type CustomerNotifyPayload } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AccessAlertsService } from './access-alerts.service';
import { AccessRateLimitService } from './access-rate-limit.service';
import { apiKeyPreview } from './device-api-key';
import { LockProviderRegistry } from './providers/lock-provider.registry';
import { isUnconnectedDevice } from './unconnected-device';

import type { Env } from '../../config/env.schema';
import type {
  AccessCredential,
  AccessCredentialStatus,
  AccessDevice,
  AccessMethod,
  AccessResult,
  Customer,
  CustomerType,
  Prisma,
} from '@storageos/database';
import type {
  AccessMethodValue,
  AccessResultValue,
  PortalDoorDto,
  PortalOpenDoorResultDto,
  VerifyAccessResultDto,
} from '@storageos/shared';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Una zona que el sistema no reconoce no puede dejar a nadie en la puerta: un
 * error aquí tumba la verificación entera. Se usa la de España.
 */
function knownTimeZone(timezone: string): string {
  return isValidTimeZone(timezone) ? timezone : 'Europe/Madrid';
}

/** Minutos desde medianoche "ahora" en una zona horaria dada. */
function nowMinutesInTz(timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: knownTimeZone(timezone),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hh * 60 + mm;
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
}

/** Día de la semana "ahora" (0=domingo … 6=sábado) en una zona horaria. */
function nowWeekdayInTz(timezone: string): number {
  const short = new Intl.DateTimeFormat('en-US', {
    timeZone: knownTimeZone(timezone),
    weekday: 'short',
  }).format(new Date());
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[short] ?? new Date().getDay();
}

/**
 * Ventanas horarias por credencial: si la credencial define franjas
 * (`allowedHours.windows`) y "ahora" (en la TZ del local) no cae en ninguna,
 * se deniega. Sin ventanas → sin restricción. Independiente del toque de queda
 * del local (que aplica a todas las credenciales sin `bypassCurfew`).
 */
function checkAccessWindows(
  credential: { allowedHours: unknown },
  facility: { timezone: string } | null,
): { result: AccessResultValue; reason: string } | null {
  const windows = accessWindowsFrom(credential.allowedHours);
  if (windows.length === 0) return null;
  const tz = facility?.timezone ?? 'Europe/Madrid';
  const ok = isWithinAccessWindows(windows, nowWeekdayInTz(tz), nowMinutesInTz(tz));
  return ok
    ? null
    : {
        result: 'denied_outside_hours',
        reason: 'Fuera del horario permitido para esta credencial',
      };
}

/** ¿Es ahora dentro del toque de queda [start, end)? Soporta cruzar medianoche. */
function checkCurfew(
  facility: {
    timezone: string;
    accessCurfewEnabled: boolean;
    accessCurfewStart: string | null;
    accessCurfewEnd: string | null;
  } | null,
  credential: { bypassCurfew: boolean },
): { result: AccessResultValue; reason: string } | null {
  if (!facility?.accessCurfewEnabled || !facility.accessCurfewStart || !facility.accessCurfewEnd) {
    return null;
  }
  if (credential.bypassCurfew) return null; // acceso 24h (staff)
  const now = nowMinutesInTz(facility.timezone);
  const start = hhmmToMinutes(facility.accessCurfewStart);
  const end = hhmmToMinutes(facility.accessCurfewEnd);
  const inWindow =
    start === end ? false : start < end ? now >= start && now < end : now >= start || now < end;
  return inWindow
    ? { result: 'denied_outside_hours', reason: 'Acceso cerrado (toque de queda del local)' }
    : null;
}

interface VerifyArgs {
  tenantId: string;
  device: AccessDevice;
  method: AccessMethodValue;
  credential: string;
  ipAddress?: string | undefined;
}

interface ResolveDeviceArgs {
  /** Hardware ID o UUID. */
  deviceRef: string;
  /** API key en texto plano. */
  apiKey: string;
}

type CredentialWithCustomer = AccessCredential & {
  customer?: Pick<Customer, 'customerType' | 'firstName' | 'lastName' | 'companyName'> | null;
};

function customerDisplay(
  c: Pick<Customer, 'customerType' | 'firstName' | 'lastName' | 'companyName'> | null | undefined,
): string {
  if (!c) return 'Cliente';
  if (c.customerType === ('business' as CustomerType)) return c.companyName ?? 'Empresa sin nombre';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Sin nombre';
}

function sanitizeAttempted(method: AccessMethodValue, raw: string): string {
  if (method === 'pin') return '*'.repeat(raw.length);
  if (method === 'qr') return raw.slice(0, 8);
  return raw; // rfid UID no es secreto
}

/**
 * AccessVerifyService: corazon de la Fase 7.
 *
 *   1. Resuelve device por hardwareId/UUID + valida API key (argon2).
 *   2. Busca credencial activa que matchee el `credential` recibido.
 *   3. Valida estado, expiracion, facility/unit permitidos, horario.
 *   4. Si ok, dispara `LockProvider.open()` y loguea en `access_logs`.
 *   5. Cada intento (exitoso, denegado, error) deja una fila en
 *      `access_logs` via PrismaAdminService (no requiere RLS context).
 */
@Injectable()
export class AccessVerifyService {
  private readonly logger = new Logger(AccessVerifyService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly locks: LockProviderRegistry,
    private readonly rateLimit: AccessRateLimitService,
    private readonly alerts: AccessAlertsService,
    private readonly config: ConfigService<Env, true>,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Avisa al inquilino, si lo pidió, de que alguien ha usado un código que él
   * dio (acceso adicional o pase de visita). No frena la apertura.
   */
  async notifyCodeUse(
    tenantId: string,
    credential: { customerId: string | null; label: string | null; metadata: unknown },
    deviceName: string,
  ): Promise<void> {
    const source = (credential.metadata as { source?: unknown } | null)?.source;
    if (!credential.customerId) return;
    if (source !== 'portal_self_service' && source !== 'portal_visitor') return;
    try {
      const customer = await this.admin.customer.findFirst({
        where: { id: credential.customerId, tenantId, deletedAt: null, notifyAccessUse: true },
        select: { id: true },
      });
      if (!customer) return;
      const who = credential.label ?? 'un acceso tuyo';
      this.events.emit(DOMAIN_EVENTS.access_code_used, {
        tenantId,
        customerId: customer.id,
        title: 'Han usado un código tuyo',
        body: `${who}: ${deviceName}`,
        en: { title: 'One of your codes was used', body: `${who}: ${deviceName}` },
      } satisfies CustomerNotifyPayload);
    } catch (err) {
      this.logger.warn(`No se pudo avisar del uso del código: ${String(err)}`);
    }
  }

  /**
   * En producción, una puerta sin cerradura conectada (la simulada por
   * defecto) no abre nada: no se le ofrece al inquilino.
   */
  private isUnconnected(device: { provider: string | null }): boolean {
    return isUnconnectedDevice(
      device,
      this.config.get('LOCK_PROVIDER', { infer: true }),
      this.config.get('NODE_ENV', { infer: true }),
    );
  }

  /**
   * Gasta un uso del pase al empezar una visita; dentro de la visita en curso
   * no gasta nada. `claimed` dice si este intento ha gastado el uso.
   */
  private async claimPassUse(
    id: string,
    maxUses: number,
  ): Promise<{ ok: boolean; claimed: boolean }> {
    const now = new Date();
    const claim = await this.admin.accessCredential.updateMany({
      where: {
        id,
        usesCount: { lt: maxUses },
        OR: [{ firstUsedAt: null }, { firstUsedAt: { lte: passVisitStart(now) } }],
      },
      data: { usesCount: { increment: 1 }, firstUsedAt: now },
    });
    if (claim.count > 0) return { ok: true, claimed: true };
    const current = await this.admin.accessCredential.findUnique({
      where: { id },
      select: { maxUses: true, usesCount: true, firstUsedAt: true },
    });
    return { ok: !!current && withinPassVisit(current, now), claimed: false };
  }

  /** La cerradura no abrió: el uso que se gastó en este intento se devuelve. */
  private async returnPassUse(id: string): Promise<void> {
    await this.admin.accessCredential
      .updateMany({
        where: { id, usesCount: { gt: 0 } },
        data: { usesCount: { decrement: 1 }, firstUsedAt: null },
      })
      .catch((err) => this.logger.warn(`No se pudo devolver el uso del pase: ${String(err)}`));
  }

  /**
   * Aviso in-app al staff cuando el teclado de una puerta se bloquea por PIN
   * incorrectos seguidos (posible intento de adivinar PIN). Best-effort.
   */
  private async notifyDeviceLocked(tenantId: string, device: AccessDevice): Promise<void> {
    try {
      await this.alerts.notify(tenantId, 'repeatedFailures', device.id, {
        type: 'access.device_locked',
        title: `Teclado bloqueado: ${device.name}`,
        body:
          `Varios PIN incorrectos seguidos. El teclado queda bloqueado ${this.rateLimit.lockoutMinutes} min; ` +
          'los inquilinos pueden seguir abriendo desde el portal. Revisa el registro y las cámaras.',
        link: '/access/logs',
        facilityId: device.facilityId,
      });
    } catch (err) {
      this.logger.warn(`[access] aviso de bloqueo no enviado: ${String(err)}`);
    }
  }

  /**
   * Resuelve un device por hardwareId (o UUID) y valida la API key.
   * Devuelve null si no existe o la API key no matchea.
   */
  async authenticateDevice(args: ResolveDeviceArgs): Promise<AccessDevice | null> {
    // 1) intentar por UUID
    let device: AccessDevice | null = null;
    if (UUID_REGEX.test(args.deviceRef)) {
      device = await this.admin.accessDevice.findFirst({
        where: { id: args.deviceRef, isActive: true, facility: { deletedAt: null } },
      });
    }
    // 2) fallback por hardwareId, que solo es único dentro de cada tenant. No se
    // recorta la lista (otro negocio dejaría fuera a este lector): la vista
    // previa guardada de la clave deja como candidato, en la práctica, solo al
    // suyo, así que tampoco se encadenan verificaciones argon2.
    if (!device) {
      const candidates = await this.admin.accessDevice.findMany({
        where: {
          hardwareId: args.deviceRef,
          isActive: true,
          facility: { deletedAt: null },
          apiKeyHash: { not: null },
          OR: [{ apiKeyPreview: apiKeyPreview(args.apiKey) }, { apiKeyPreview: null }],
        },
      });
      for (const candidate of candidates) {
        if (!candidate.apiKeyHash) continue;
        try {
          if (await argonVerify(candidate.apiKeyHash, args.apiKey)) return candidate;
        } catch {
          // fallthrough
        }
      }
      return null;
    }
    // device por UUID: verificar API key
    if (!device.apiKeyHash) return null;
    try {
      if (await argonVerify(device.apiKeyHash, args.apiKey)) return device;
    } catch {
      return null;
    }
    return null;
  }

  async verify(args: VerifyArgs): Promise<VerifyAccessResultDto> {
    const { tenantId, device, method, credential, ipAddress } = args;
    const attemptedValue = sanitizeAttempted(method, credential);
    await this.markSeen(device);

    // Anti-fuerza-bruta: si el dispositivo está bloqueado por demasiados PINs
    // fallidos, deniega SIN mirar credenciales (frena el tecleo masivo).
    if (await this.rateLimit.isDeviceLocked(device.id)) {
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: null,
        customerId: null,
        method,
        result: 'denied_unknown',
        attemptedValue,
        reason: 'Dispositivo bloqueado temporalmente (demasiados intentos)',
        ipAddress,
      });
      return {
        result: 'denied_unknown',
        allowed: false,
        reason: 'Dispositivo bloqueado temporalmente',
      };
    }

    const credentialRow = await this.findCredential(tenantId, method, credential);
    if (!credentialRow) {
      // PIN/QR no reconocido: cuenta para el lockout del dispositivo.
      const justLocked = await this.rateLimit.recordDeviceFailure(device.id);
      if (justLocked) await this.notifyDeviceLocked(tenantId, device);
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: null,
        customerId: null,
        method,
        result: 'denied_invalid_credential',
        attemptedValue,
        reason: 'Credencial no encontrada',
        ipAddress,
      });
      return {
        result: 'denied_invalid_credential',
        allowed: false,
        reason: 'Credencial no valida',
      };
    }

    // Lockout por credencial: si esta credencial concreta está bloqueada (se
    // martilleó fuera de sitio/horario), deniega sin procesar.
    if (await this.rateLimit.isCredentialLocked(credentialRow.id)) {
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: credentialRow.id,
        customerId: credentialRow.customerId,
        method,
        result: 'denied_unknown',
        attemptedValue,
        reason: 'Credencial bloqueada temporalmente (demasiados intentos)',
        ipAddress,
      });
      return {
        result: 'denied_unknown',
        allowed: false,
        customerName: customerDisplay(credentialRow.customer),
        reason: 'Credencial bloqueada temporalmente',
      };
    }

    // Toque de queda del local (zona horaria del facility del device).
    const facility = await this.admin.facility.findUnique({
      where: { id: device.facilityId },
      select: {
        timezone: true,
        accessCurfewEnabled: true,
        accessCurfewStart: true,
        accessCurfewEnd: true,
      },
    });
    const denied =
      this.evaluateCredential(credentialRow, device) ??
      checkAccessWindows(credentialRow, facility) ??
      checkCurfew(facility, credentialRow);
    if (denied) {
      // Cuenta para el lockout de la credencial salvo si es una suspensión/
      // revocación (`denied_inactive_credential`): esas son estados legítimos
      // (p. ej. impago) que se limpian al pagar → bloquearlas dejaría fuera a
      // quien acaba de regularizar.
      if (denied.result !== 'denied_inactive_credential' && denied.result !== 'denied_dunning') {
        await this.rateLimit.recordCredentialFailure(credentialRow.id);
      }
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: credentialRow.id,
        customerId: credentialRow.customerId,
        method,
        result: denied.result,
        attemptedValue,
        reason: denied.reason,
        ipAddress,
      });
      await this.alertDenied(tenantId, device, credentialRow, denied.result);
      // Si esta expired, mover a estado expired (best-effort).
      if (
        denied.result === 'denied_invalid_credential' &&
        credentialRow.expiresAt &&
        credentialRow.expiresAt.getTime() <= Date.now() &&
        credentialRow.status !== ('expired' as AccessCredentialStatus)
      ) {
        await this.admin.accessCredential
          .update({
            where: { id: credentialRow.id },
            data: { status: 'expired' as AccessCredentialStatus },
          })
          .catch((err) => this.logger.warn(`No se pudo marcar expired: ${String(err)}`));
      }
      return {
        result: denied.result,
        allowed: false,
        customerName: customerDisplay(credentialRow.customer),
        reason: denied.reason,
      };
    }

    // OK (pasó todas las validaciones). Los pases de usos limitados gastan el
    // uso ANTES de abrir, de forma atómica (dos a la vez = una sola visita).
    let passClaimed = false;
    if (credentialRow.maxUses != null) {
      const claim = await this.claimPassUse(credentialRow.id, credentialRow.maxUses);
      passClaimed = claim.claimed;
      if (!claim.ok) {
        await this.log({
          tenantId,
          deviceId: device.id,
          credentialId: credentialRow.id,
          customerId: credentialRow.customerId,
          method,
          result: 'denied_inactive_credential',
          attemptedValue,
          reason: 'Pase ya utilizado',
          ipAddress,
        });
        return {
          result: 'denied_inactive_credential',
          allowed: false,
          customerName: customerDisplay(credentialRow.customer),
          reason: 'Pase ya utilizado',
        };
      }
    }

    const controlUrlSafety = await this.assertControlUrlSafe(device);
    const openResult = controlUrlSafety.safe
      ? await this.locks.resolve(device.provider).open({
          tenantId,
          deviceId: device.id,
          mqttTopic: device.mqttTopic,
          controlUrl: device.controlUrl,
          controlSecret: device.controlSecretEncrypted
            ? this.crypto.decryptString(device.controlSecretEncrypted, tenantId)
            : null,
          ...(credentialRow.customerId ? { customerId: credentialRow.customerId } : {}),
        })
      : { dispatched: false, message: controlUrlSafety.message };

    if (!openResult.dispatched) {
      // La cerradura NO abrió (device offline / timeout): el inquilino no debe
      // perder el pase (que pagó) por un fallo del hardware.
      if (passClaimed) await this.returnPassUse(credentialRow.id);
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: credentialRow.id,
        customerId: credentialRow.customerId,
        method,
        result: 'error',
        attemptedValue,
        reason: openResult.message ?? 'Lock dispatch fallido',
        ipAddress,
      });
      return {
        result: 'error',
        allowed: false,
        customerName: customerDisplay(credentialRow.customer),
        reason: openResult.message ?? 'Fallo de dispositivo',
      };
    }

    // Un pase agotado se marca caducado al acabar la visita (repaso periódico).
    await this.admin.accessCredential
      .update({ where: { id: credentialRow.id }, data: { lastUsedAt: new Date() } })
      .catch((err) => this.logger.warn(`No se pudo actualizar lastUsedAt: ${String(err)}`));

    // Acceso permitido → limpia los contadores/bloqueos del device y la credencial.
    await this.rateLimit.reset(device.id, credentialRow.id);
    await this.notifyCodeUse(tenantId, credentialRow, device.name);

    await this.log({
      tenantId,
      deviceId: device.id,
      credentialId: credentialRow.id,
      customerId: credentialRow.customerId,
      method,
      result: 'allowed',
      attemptedValue,
      reason: null,
      ipAddress,
    });

    return {
      result: 'allowed',
      allowed: true,
      customerName: customerDisplay(credentialRow.customer),
    };
  }

  // -------------------------------------------------------------------------
  // Apertura desde el PORTAL del inquilino («tu móvil es la llave»). Reusa el
  // pipeline del verify (credencial del cliente + curfew/ventanas/suspensión +
  // LockProvider + access_logs), pero identificado por el customer del token de
  // portal en vez de por un secreto presentado.
  // -------------------------------------------------------------------------

  /** Puertas que el inquilino puede intentar abrir: dispositivos de los locales donde tiene contrato vivo. */
  async listDoorsForCustomer(tenantId: string, customerId: string): Promise<PortalDoorDto[]> {
    const contracts = await this.admin.contract.findMany({
      where: {
        tenantId,
        customerId,
        status: { in: ['active', 'ending'] },
        ...STARTED_CONTRACT_WHERE,
        deletedAt: null,
      },
      select: { unitId: true, unit: { select: { facilityId: true } } },
    });
    const facilityIds = [...new Set(contracts.map((c) => c.unit.facilityId))];
    if (facilityIds.length === 0) return [];
    const devices = await this.admin.accessDevice.findMany({
      where: {
        tenantId,
        facilityId: { in: facilityIds },
        isActive: true,
        // La cerradura de un trastero solo es una puerta para quien lo alquila.
        OR: [{ unitId: null }, { unitId: { in: contracts.map((c) => c.unitId) } }],
      },
      select: {
        id: true,
        name: true,
        provider: true,
        facilityId: true,
        facility: { select: { name: true } },
      },
      orderBy: [{ name: 'asc' }],
    });
    return devices
      .filter((d) => !this.isUnconnected(d))
      .map((d) => ({
        id: d.id,
        name: d.name,
        facilityId: d.facilityId,
        facilityName: d.facility.name,
      }));
  }

  /** El inquilino abre una puerta desde el portal (con sus credenciales activas). */
  async openForCustomer(args: {
    tenantId: string;
    customerId: string;
    deviceId: string;
    ipAddress?: string | undefined;
  }): Promise<PortalOpenDoorResultDto> {
    const { tenantId, customerId, deviceId, ipAddress } = args;
    const device = await this.admin.accessDevice.findFirst({
      where: { id: deviceId, tenantId },
    });
    if (!device || !device.isActive || this.isUnconnected(device)) {
      return { opened: false, message: 'Puerta no disponible.' };
    }
    // El inquilino solo puede abrir puertas de los locales donde tiene contrato vivo.
    const hasContract = await this.admin.contract.count({
      where: {
        tenantId,
        customerId,
        status: { in: ['active', 'ending'] },
        ...STARTED_CONTRACT_WHERE,
        deletedAt: null,
        unit: device.unitId ? { id: device.unitId } : { facilityId: device.facilityId },
      },
    });
    if (hasContract === 0) {
      return { opened: false, message: 'No tienes un contrato en este local.' };
    }
    // A propósito NO se consulta el bloqueo del teclado (`isDeviceLocked`): ese
    // bloqueo frena a quien teclea PIN al azar, pero afecta a la puerta entera
    // → cualquiera con 10 PIN falsos dejaba fuera a TODOS los inquilinos. Aquí
    // el inquilino ya está autenticado por su sesión del portal (no adivina
    // nada) y el endpoint tiene su propio throttle: el móvil siempre abre.
    const facility = await this.admin.facility.findUnique({
      where: { id: device.facilityId },
      select: {
        timezone: true,
        accessCurfewEnabled: true,
        accessCurfewStart: true,
        accessCurfewEnd: true,
      },
    });

    const creds = (await this.admin.accessCredential.findMany({
      where: {
        tenantId,
        customerId,
        status: 'active' as AccessCredentialStatus,
      },
      include: {
        customer: {
          select: { customerType: true, firstName: true, lastName: true, companyName: true },
        },
      },
    })) as CredentialWithCustomer[];

    // Los pases que dio a sus visitas son para ellas: abrir desde el móvil no los gasta.
    const own = creds.filter((c) => {
      const source = (c.metadata as { source?: string } | null)?.source;
      return source !== 'portal_visitor' && source !== 'visitor';
    });

    if (own.length === 0) {
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: null,
        customerId,
        method: 'pin',
        result: 'denied_inactive_credential',
        attemptedValue: null,
        reason: 'portal: sin credencial activa',
        ipAddress,
      });
      return {
        opened: false,
        message:
          'No tienes acceso activo. Si tienes un pago pendiente, tu acceso puede estar suspendido.',
      };
    }

    // Elige la 1ª credencial que pase TODAS las validaciones; prefiere las que NO
    // son de un solo uso (para no gastar un pase nocturno si hay una normal).
    const ordered = [...own].sort(
      (a, b) => (a.maxUses == null ? 0 : 1) - (b.maxUses == null ? 0 : 1),
    );
    let chosen: CredentialWithCustomer | null = null;
    let lastDenied: { result: AccessResultValue; reason: string } | null = null;
    for (const c of ordered) {
      const denied =
        this.evaluateCredential(c, device) ??
        checkAccessWindows(c, facility) ??
        checkCurfew(facility, c);
      if (!denied) {
        chosen = c;
        break;
      }
      lastDenied = denied;
    }
    if (!chosen) {
      const d = lastDenied ?? {
        result: 'denied_unknown' as AccessResultValue,
        reason: 'No permitido',
      };
      await this.log({
        tenantId,
        deviceId: device.id,
        credentialId: null,
        customerId,
        method: 'pin',
        result: d.result,
        attemptedValue: null,
        reason: `portal: ${d.reason}`,
        ipAddress,
      });
      return { opened: false, message: d.reason };
    }

    let passClaimed = false;
    if (chosen.maxUses != null) {
      const claim = await this.claimPassUse(chosen.id, chosen.maxUses);
      passClaimed = claim.claimed;
      if (!claim.ok) return { opened: false, message: 'Ese pase ya se ha utilizado.' };
    }

    const controlUrlSafety = await this.assertControlUrlSafe(device);
    const openResult = controlUrlSafety.safe
      ? await this.locks.resolve(device.provider).open({
          tenantId,
          deviceId: device.id,
          mqttTopic: device.mqttTopic,
          controlUrl: device.controlUrl,
          controlSecret: device.controlSecretEncrypted
            ? this.crypto.decryptString(device.controlSecretEncrypted, tenantId)
            : null,
          customerId,
        })
      : { dispatched: false, message: controlUrlSafety.message };
    if (!openResult.dispatched && passClaimed) await this.returnPassUse(chosen.id);
    await this.log({
      tenantId,
      deviceId: device.id,
      credentialId: chosen.id,
      customerId,
      method: chosen.method as AccessMethodValue,
      result: (openResult.dispatched ? 'allowed' : 'error') as AccessResultValue,
      attemptedValue: null,
      reason: openResult.dispatched
        ? 'portal_open_by_customer'
        : (openResult.message ?? 'lock_error'),
      ipAddress,
    });
    if (openResult.dispatched) {
      await this.rateLimit.reset(device.id, chosen.id);
      await this.notifyCodeUse(tenantId, chosen, device.name);
      await this.admin.accessCredential
        .update({ where: { id: chosen.id }, data: { lastUsedAt: new Date() } })
        .catch((err) => this.logger.warn(`No se pudo actualizar lastUsedAt: ${String(err)}`));
      await this.admin.accessDevice
        .update({
          where: { id: device.id },
          data: { isOnline: true, lastSeenAt: new Date(), offlineNotifiedAt: null },
        })
        .catch(() => undefined);
      return { opened: true, message: 'Abriendo la puerta…' };
    }
    return {
      opened: false,
      message: 'No se pudo abrir la puerta ahora mismo. Vuelve a intentarlo.',
    };
  }

  /** Quien está cortado o llega fuera de horario: que lo sepa el equipo. */
  private async alertDenied(
    tenantId: string,
    device: AccessDevice,
    credential: CredentialWithCustomer,
    result: AccessResultValue,
  ): Promise<void> {
    const who = credential.holderName ?? customerDisplay(credential.customer) ?? 'Alguien';
    const link = credential.customerId
      ? `/customers/${credential.customerId}?tab=access`
      : '/access/logs';
    if (result === 'denied_dunning') {
      await this.alerts.notify(tenantId, 'cutAttempt', credential.id, {
        type: 'access.cut_attempt',
        title: `${who} ha intentado entrar con el acceso cortado`,
        body: `En ${device.name}. Tiene el acceso cortado por una factura sin pagar.`,
        link,
        facilityId: device.facilityId,
      });
    }
    if (result === 'denied_outside_hours') {
      await this.alerts.notify(tenantId, 'nightAttempt', credential.id, {
        type: 'access.night_attempt',
        title: `${who} ha intentado entrar fuera de horario`,
        body: `En ${device.name}.`,
        link,
        facilityId: device.facilityId,
      });
    }
  }

  /** Latido de un equipo que no se puede consultar desde fuera. */
  async heartbeat(device: AccessDevice): Promise<void> {
    await this.admin.accessDevice.update({
      where: { id: device.id },
      data: {
        isOnline: true,
        lastSeenAt: new Date(),
        lastHeartbeatAt: new Date(),
        offlineNotifiedAt: null,
      },
    });
  }

  /** El equipo acaba de llamar: está vivo (se anota como mucho una vez por minuto). */
  private async markSeen(device: AccessDevice): Promise<void> {
    const recent = device.lastSeenAt && Date.now() - device.lastSeenAt.getTime() < 60_000;
    if (recent && device.isOnline) return;
    await this.admin.accessDevice
      .update({ where: { id: device.id }, data: { isOnline: true, lastSeenAt: new Date() } })
      .catch((err) => this.logger.warn(`No se pudo anotar la conexión: ${String(err)}`));
  }

  /**
   * SSRF: `controlUrl` lo configura el tenant y solo lo usa de verdad el
   * provider `http`. El servidor cloud no tiene acceso a la LAN del
   * cliente, así que una respuesta genuina de una IP privada/loopback solo
   * puede ser infraestructura de la propia plataforma — se corta antes del
   * fetch. Mismo helper que `AccessDevicesService`.
   */
  private async assertControlUrlSafe(
    device: AccessDevice,
  ): Promise<{ safe: boolean; message?: string }> {
    // Cuenta el provider que se va a usar: sin uno propio es el global.
    if (this.locks.resolve(device.provider).name === 'http' && device.controlUrl) {
      const check = await isSafeOutboundUrl(device.controlUrl);
      if (!check.safe) {
        this.logger.warn(
          `[access-verify] controlUrl no permitida (${check.reason}) para device ${device.id}`,
        );
        return { safe: false, message: 'control_url_unsafe' };
      }
    }
    return { safe: true };
  }

  /**
   * Busca la credencial que matchea con `credential`. Para PIN/QR itera
   * candidatos del tenant con el mismo `secretPreview` (prefiltro barato)
   * y verifica argon2; para RFID hace un lookup directo por `rfidUid`.
   */
  private async findCredential(
    tenantId: string,
    method: AccessMethodValue,
    credential: string,
  ): Promise<CredentialWithCustomer | null> {
    const include = {
      customer: {
        select: {
          customerType: true,
          firstName: true,
          lastName: true,
          companyName: true,
        },
      },
    } satisfies Prisma.AccessCredentialInclude;

    // Las vivas primero: un PIN o una tarjeta que se reutilizan tras revocar el
    // anterior deben dar con la credencial nueva, no con la revocada.
    const LIVE = ['active', 'suspended', 'pending'] as AccessCredentialStatus[];
    const byStatus = (a: { status: string }, b: { status: string }) =>
      Number(LIVE.includes(b.status as AccessCredentialStatus)) -
      Number(LIVE.includes(a.status as AccessCredentialStatus));

    if (method === 'rfid') {
      const rows = await this.admin.accessCredential.findMany({
        where: {
          tenantId,
          method: 'rfid' as AccessMethod,
          // Esa tarjeta exacta (sin distinguir mayúsculas), nunca un patrón: con
          // `ILIKE`, un lector que mandara `%` daba con cualquier tarjeta.
          rfidUid: insensitiveEquals(credential),
        },
        include,
        orderBy: { createdAt: 'desc' },
        take: 25,
      });
      const same = rows.filter((r) => sameText(r.rfidUid, credential));
      return (same.sort(byStatus)[0] ?? null) as CredentialWithCustomer | null;
    }

    // pin/qr: prefiltrar por secretPreview. `AccessCredentialsService` limita
    // a `MAX_CREDENTIALS_PER_PREVIEW` (20) las credenciales vivas que pueden
    // compartir un mismo preview dentro de un tenant+método — el `take` de
    // aquí abajo es solo una defensa adicional (nunca debería alcanzarse en
    // condiciones normales), no la protección principal contra el coste de
    // este bucle de verificaciones argon2 por request.
    const preview = method === 'pin' ? credential.slice(-4) : credential.slice(0, 4);
    const live = await this.admin.accessCredential.findMany({
      where: {
        tenantId,
        method: method as AccessMethod,
        secretPreview: preview,
        status: { in: LIVE },
      },
      include,
      take: 25,
    });
    const dead = await this.admin.accessCredential.findMany({
      where: {
        tenantId,
        method: method as AccessMethod,
        secretPreview: preview,
        status: { notIn: LIVE },
      },
      include,
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    for (const candidate of [...live, ...dead]) {
      if (!candidate.secretHash) continue;
      try {
        if (await argonVerify(candidate.secretHash, credential)) {
          return candidate as CredentialWithCustomer;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  private evaluateCredential(
    credential: AccessCredential,
    device: AccessDevice,
  ): { result: AccessResultValue; reason: string } | null {
    if (credential.validFrom && credential.validFrom.getTime() > Date.now()) {
      return { result: 'denied_outside_hours', reason: 'Este acceso aún no ha empezado' };
    }
    if (credential.status === ('suspended' as AccessCredentialStatus)) {
      if (credential.suspendReason?.startsWith('dunning:')) {
        return { result: 'denied_dunning', reason: 'Acceso cortado por impago' };
      }
      return {
        result: 'denied_inactive_credential',
        reason: 'Credencial suspendida',
      };
    }
    const inactive: Record<string, string> = {
      revoked: 'Credencial revocada',
      expired: 'Credencial caducada',
      pending: 'Credencial pendiente de activar',
    };
    const inactiveReason = inactive[credential.status];
    if (inactiveReason) return { result: 'denied_inactive_credential', reason: inactiveReason };
    if (credential.expiresAt && credential.expiresAt.getTime() <= Date.now()) {
      return {
        result: 'denied_invalid_credential',
        reason: 'Credencial caducada',
      };
    }
    // Pase ya gastado (fuera de la visita en curso).
    if (isPassSpent(credential)) {
      return {
        result: 'denied_inactive_credential',
        reason: 'Pase ya utilizado',
      };
    }
    if (
      credential.allowedFacilityIds.length > 0 &&
      !credential.allowedFacilityIds.includes(device.facilityId)
    ) {
      return {
        result: 'denied_wrong_facility',
        reason: 'No abre este local',
      };
    }
    // Cerradura de un trastero: solo quien lo tiene. Una credencial limitada a
    // unos locales no abre los trasteros de otros; sin ningún límite, abre todo.
    const unrestricted =
      credential.allowedFacilityIds.length === 0 && credential.allowedUnitIds.length === 0;
    if (device.unitId && !unrestricted && !credential.allowedUnitIds.includes(device.unitId)) {
      return {
        result: 'denied_wrong_facility',
        reason: 'No abre este trastero',
      };
    }
    // Las ventanas horarias (allowedHours.windows) se evalúan aparte en
    // `checkAccessWindows` (necesita la TZ del local).
    return null;
  }

  private async log(entry: {
    tenantId: string;
    deviceId: string | null;
    credentialId: string | null;
    customerId: string | null;
    method: AccessMethodValue;
    result: AccessResultValue;
    attemptedValue: string | null;
    reason: string | null;
    ipAddress?: string | undefined;
  }): Promise<void> {
    try {
      await this.admin.accessLog.create({
        data: {
          tenantId: entry.tenantId,
          deviceId: entry.deviceId,
          credentialId: entry.credentialId,
          customerId: entry.customerId,
          method: entry.method as AccessMethod,
          result: entry.result as AccessResult,
          attemptedValue: entry.attemptedValue,
          reason: entry.reason,
          ipAddress: entry.ipAddress ?? null,
        },
      });
    } catch (err) {
      this.logger.error(
        `No se pudo escribir access_log: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Helper para logear un error de device unknown (sin device row). */
  async logDeviceUnknown(args: {
    method: AccessMethodValue;
    credential: string;
    deviceRef: string;
    ipAddress?: string | undefined;
  }): Promise<void> {
    this.logger.warn(
      `[access.verify] device desconocido o api key invalida: deviceRef=${args.deviceRef}`,
    );
    // No persistimos en access_logs porque no tenemos tenantId resuelto.
  }
}
