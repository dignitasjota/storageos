import { randomBytes, randomInt, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import {
  accessWindowsFrom,
  isKeypadNumberLike,
  zonedWallTimeToIso,
  type AccessWindow,
} from '@storageos/shared';

import { ACCESS_CUT_APPLIED_WHERE } from '../../common/access-cut';
import { isPassSpent, passVisitStart } from '../../common/access-pass';
import { CryptoService } from '../../common/crypto/crypto.service';
import { assertFacilityAllowed, resolveFacilityFilter } from '../../common/facility-scope';
import { todayInTimezone, zonedDayStart, zonedNextDayStart } from '../../common/format';
import { gatewayCutPendingSince } from '../../common/gateway-cut';
import { insensitiveContains, insensitiveEquals } from '../../common/insensitive-match';
import { pageArgs, type PageRequest } from '../../common/pagination';
import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import {
  assertRecoveryChargeAllowed,
  assertRecoveryWriteAllowed,
} from '../../common/recovery/recovery-charge-guard';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';

import { GatewayCodesService } from './gateway/gateway-codes.service';
import { GatewaySignalService } from './gateway/gateway-signal.service';
import { type KeypadCredential, KeypadNumbersService } from './gateway/keypad-numbers.service';

import type { RequestMeta } from '../auth/auth.service';
import type {
  AccessCredential,
  AccessCredentialStatus,
  AccessMethod,
  Customer,
  CustomerType,
  Prisma,
} from '@storageos/database';
import type {
  AccessCredentialDto,
  AccessKeypadNumberDto,
  AccessCredentialStatusValue,
  AccessCredentialWithSecretDto,
  AccessMethodValue,
  CreateCredentialInput,
  CreateFacialCredentialInput,
  NightPassListDto,
  PortalAccessCredentialDto,
  PortalAccessLogDto,
  RotateCredentialInput,
  SuspendCredentialInput,
  UpdateCredentialInput,
  VisitorPinDto,
  AccessLogDto,
  CreateTemporaryAccessInput,
  CustomerAccessSummaryDto,
} from '@storageos/shared';

interface ListFilters {
  /** live = lo que puede abrir algo (activas, suspendidas y pendientes). */
  status?: AccessCredentialStatusValue | 'live';
  customerId?: string;
  method?: AccessMethodValue;
  /** Búsqueda por nombre del inquilino. */
  search?: string;
  /** El local elegido en la cabecera. */
  facilityId?: string;
  page?: PageRequest;
  /** Permisos por local: si está, solo credenciales de clientes con contrato en esos locales. */
  facilityScope?: string[] | null;
}

type CredentialWithCustomer = AccessCredential & {
  customer?: Pick<Customer, 'customerType' | 'firstName' | 'lastName' | 'companyName'> | null;
};

const CUSTOMER_SELECT = {
  customer: {
    select: {
      customerType: true,
      firstName: true,
      lastName: true,
      companyName: true,
    },
  },
} satisfies Prisma.AccessCredentialInclude;

function customerDisplay(
  c: Pick<Customer, 'customerType' | 'firstName' | 'lastName' | 'companyName'> | null | undefined,
): string {
  if (!c) return 'Cliente';
  if (c.customerType === ('business' as CustomerType)) return c.companyName ?? 'Empresa sin nombre';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Sin nombre';
}

/**
 * Tope de credenciales VIVAS que pueden compartir el mismo `secretPreview`
 * dentro de un tenant+método. `/access/verify` prefiltra por `secretPreview`
 * (4 caracteres) y verifica argon2 contra cada candidato hasta encontrar el
 * que casa — sin este tope, un tenant podía crear cientos de PIN/QR elegidos
 * para compartir preview y convertir una request HTTP de verificación en
 * cientos de verificaciones argon2 (amplificación de coste en un proceso
 * compartido por todos los tenants). Con el tope, el peor caso de ese bucle
 * queda acotado aquí mismo, en el momento de CREAR la credencial, en vez de
 * depender solo de reducir el límite de lectura en el propio verify.
 */
const MAX_CREDENTIALS_PER_PREVIEW = 20;

function generateRandomPin(): string {
  // 6 digitos: [100000, 999999]
  return randomInt(100000, 1000000).toString();
}

/** PIN de 4 cifras para teclear tras el número de usuario, sin los demasiado fáciles. */
function generateKeypadPin(): string {
  for (;;) {
    const pin = randomInt(1000, 10000).toString();
    if (!isTrivialPin(pin)) return pin;
  }
}

/** 1111, 1234, 4321…: lo primero que probaría alguien. */
function isTrivialPin(pin: string): boolean {
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((n, i) => n - (d[i] as number));
  return steps.every((x) => x === 0) || steps.every((x) => x === 1) || steps.every((x) => x === -1);
}

/**
 * Lo que se guarda sin cifrar para reconocer un PIN. De uno corto (número + PIN) solo dos
 * cifras: cuatro serían el PIN entero.
 */
function pinPreview(pin: string): string {
  return pin.length >= 6 ? pin.slice(-4) : pin.slice(-2);
}

function generateQrToken(): string {
  // 24 chars base64url ~ 18 bytes
  return randomBytes(18).toString('base64url');
}

/** Próximas 08:00 en la hora del local, como ISO (caducidad del pase nocturno). */
function nextMorningIso(timeZone: string, hour = 8): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  let deltaMin = hour * 60 - (h * 60 + m);
  if (deltaMin <= 0) deltaMin += 1440; // ya pasó hoy → mañana
  return new Date(now.getTime() + deltaMin * 60_000).toISOString();
}

/**
 * Hasta cuándo vale un pase nocturno: el final del toque de queda en curso o,
 * comprado de día, el del siguiente.
 */
export function nightPassExpiry(
  timeZone: string,
  curfew: { start: string; end: string },
  now = new Date(),
): Date {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const current =
    (Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24) * 60 +
    Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const start = toMinutes(curfew.start);
  const end = toMinutes(curfew.end);
  const inCurfew =
    start < end ? current >= start && current < end : current >= start || current < end;
  const until = (from: number, to: number) => (to - from + 1440) % 1440 || 1440;
  const minutes = inCurfew ? until(current, end) : until(current, start) + until(start, end);
  return new Date(now.getTime() + minutes * 60_000);
}

/** Lo que un inquilino puede quitar desde su área de clientes. */
const REMOVABLE_SOURCES = ['portal_self_service', 'portal_visitor'];

const sourceOf = (metadata: unknown): string | null =>
  (metadata as { source?: string } | null)?.source ?? null;

const metadataFacility = (metadata: unknown): string | null =>
  (metadata as { facilityId?: string } | null)?.facilityId ?? null;

/** Pases nocturnos que se listan; las cifras de la página cuentan todos. */
const NIGHT_PASS_LIST_LIMIT = 500;

/** Accesos que el inquilino se da a sí mismo o a otros, además del suyo. */
const EXTRA_SOURCES = ['portal_self_service', 'portal_visitor', 'visitor', 'night_pass'];

/** Origen (`metadata.source`) del acceso de un trastero cedido. */
export const UNIT_CESSION_SOURCE = 'unit_cession';

/** Accesos temporales que se listan (los últimos). */
const MAX_TEMPORARY_LIST = 200;

/** Pases de visita que puede crear un inquilino al día desde su área de clientes. */
const VISITOR_PASSES_PER_DAY = 3;
const VISITOR_PASS_MAX_DAYS_AHEAD = 14;

interface VisitorPassArgs {
  label: string;
  facilityId?: string | undefined;
  authorizedPersonId?: string | null;
  date?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

@Injectable()
export class AccessCredentialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly gateways: GatewaySignalService,
    private readonly codes: GatewayCodesService,
    private readonly files: FilesService,
    private readonly admin: PrismaAdminService,
    private readonly keypad: KeypadNumbersService,
  ) {}

  /** Cola por inquilino: los topes (adicionales, visitas) se cuentan de uno en uno. */
  private readonly queues = new Map<string, Promise<unknown>>();

  private serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  /** ¿Tiene el inquilino el acceso cortado por una factura sin pagar? */
  async isCutForDebt(tenantId: string, customerId: string): Promise<boolean> {
    return this.prisma.withTenant(async (tx) => {
      const [credentials, actions] = await Promise.all([
        tx.accessCredential.count({
          where: {
            customerId,
            status: 'suspended' as AccessCredentialStatus,
            suspendReason: { startsWith: 'dunning:' },
          },
        }),
        tx.dunningAction.count({
          where: {
            ...ACCESS_CUT_APPLIED_WHERE,
            invoice: { customerId, status: { in: ['issued', 'overdue'] }, deletedAt: null },
          },
        }),
      ]);
      return credentials + actions > 0;
    }, tenantId);
  }

  /** Quien tiene el acceso cortado no se da otro desde su área de clientes. */
  private async assertNotCutForDebt(tenantId: string, customerId: string): Promise<void> {
    if (await this.isCutForDebt(tenantId, customerId)) {
      throw new ConflictException({
        code: 'access_cut_for_debt',
        message: 'Tu acceso está cortado por un pago pendiente. Págalo para recuperarlo.',
      });
    }
  }

  /** Una misma tarjeta no puede estar viva en dos credenciales. */
  private async assertRfidFree(
    tenantId: string,
    rfidUid: string,
    exceptId?: string,
  ): Promise<void> {
    // En las puertas con gateway, «4001» también es un número de usuario: chocarían.
    if (isKeypadNumberLike(rfidUid)) {
      throw new BadRequestException({
        code: 'rfid_like_keypad_number',
        message:
          'Ese número de tarjeta coincide con un número de usuario del teclado (4001-9999 o 40000-49999). Usa el número completo de la tarjeta.',
      });
    }
    const taken = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.count({
          where: {
            method: 'rfid' as AccessMethod,
            rfidUid: insensitiveEquals(rfidUid),
            status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
            ...(exceptId ? { id: { not: exceptId } } : {}),
          },
        }),
      tenantId,
    );
    if (taken > 0) {
      throw new ConflictException({
        code: 'rfid_in_use',
        message: 'Esa tarjeta ya la tiene otra credencial activa',
      });
    }
  }

  /**
   * Hasta dónde abre una credencial creada a mano. Lo normal son los trasteros
   * en uso del inquilino; abrirlo todo hay que pedirlo y no puede hacerlo quien
   * solo ve algunos locales.
   */
  private async resolveManualScope(args: {
    tenantId: string;
    customerId: string;
    allFacilities: boolean;
    allowedFacilityIds: string[];
    allowedUnitIds: string[];
    facilityScope: string[] | null | undefined;
  }): Promise<{ allowedFacilityIds: string[]; allowedUnitIds: string[] }> {
    if (args.allFacilities) {
      if (args.facilityScope) {
        throw new ForbiddenException({
          code: 'facility_not_in_scope',
          message: 'Solo puedes dar acceso a tus locales',
        });
      }
      return { allowedFacilityIds: [], allowedUnitIds: [] };
    }
    if (args.allowedFacilityIds.length > 0 || args.allowedUnitIds.length > 0) {
      for (const id of args.allowedFacilityIds) assertFacilityAllowed(args.facilityScope, id);
      const units = await this.prisma.withTenant(
        (tx) =>
          tx.unit.findMany({
            where: { id: { in: args.allowedUnitIds } },
            select: { facilityId: true },
          }),
        args.tenantId,
      );
      for (const u of units) assertFacilityAllowed(args.facilityScope, u.facilityId);
      return {
        // Un trastero suelto también abre la puerta de su local.
        allowedFacilityIds: [
          ...new Set([...args.allowedFacilityIds, ...units.map((u) => u.facilityId)]),
        ],
        allowedUnitIds: args.allowedUnitIds,
      };
    }
    const own = await this.customerScope(args.tenantId, args.customerId);
    if (own.allowedFacilityIds.length === 0) {
      throw new BadRequestException({
        code: 'credential_scope_required',
        message: 'Este inquilino no tiene trasteros en uso: elige qué locales abre',
      });
    }
    return own;
  }

  /**
   * ¿El PIN colisiona con otra credencial VIVA del mismo tenant? Como el verify
   * devuelve la PRIMERA credencial cuyo hash argon2 casa, dos credenciales con
   * el mismo PIN abrirían con la credencial (y restricciones) equivocada. Se
   * prefiltra por `secretPreview` (mismo prefijo) y se verifica argon2.
   */
  private async pinCollides(tenantId: string, pin: string): Promise<boolean> {
    const candidates = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            tenantId,
            method: 'pin' as AccessMethod,
            secretPreview: pinPreview(pin),
            status: {
              in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[],
            },
          },
          select: { secretHash: true },
        }),
      tenantId,
    );
    for (const c of candidates) {
      if (c.secretHash && (await argonVerify(c.secretHash, pin))) return true;
    }
    return false;
  }

  /** Cuántas credenciales vivas del tenant comparten ya este `secretPreview`. */
  private async countActiveByPreview(
    tenantId: string,
    method: 'pin' | 'qr',
    preview: string,
  ): Promise<number> {
    return this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.count({
          where: {
            tenantId,
            method: method as AccessMethod,
            secretPreview: preview,
            status: {
              in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[],
            },
          },
        }),
      tenantId,
    );
  }

  /**
   * Resuelve el PIN a usar garantizando que NO colisione con otra credencial
   * viva del tenant, y que su `secretPreview` no esté ya saturado (ver
   * `MAX_CREDENTIALS_PER_PREVIEW`). Si el staff pasa un PIN concreto: 409 si
   * colisiona exactamente, 409 si el preview está saturado (caso extremo,
   * astronómicamente improbable con PINs elegidos de forma independiente).
   * Si no, genera uno aleatorio único (reintenta ante colisión o saturación).
   */
  private async resolveUniquePin(
    tenantId: string,
    providedPin: string | undefined,
  ): Promise<string> {
    // Puertas con gateway: se teclea el número de usuario y el PIN, que no tiene que ser único.
    if (await this.keypadMode(tenantId)) {
      return providedPin ?? generateKeypadPin();
    }
    if (providedPin !== undefined && providedPin.length < 6) {
      throw new BadRequestException({
        code: 'pin_too_short',
        message: 'El PIN debe tener entre 6 y 8 dígitos',
      });
    }
    if (providedPin !== undefined) {
      if (await this.pinCollides(tenantId, providedPin)) {
        throw new ConflictException({
          code: 'pin_collision',
          message: 'Ese PIN ya está en uso por otra credencial',
        });
      }
      const count = await this.countActiveByPreview(tenantId, 'pin', providedPin.slice(-4));
      if (count >= MAX_CREDENTIALS_PER_PREVIEW) {
        throw new ConflictException({
          code: 'pin_preview_saturated',
          message: 'Hay demasiadas credenciales con esos últimos dígitos; elige otro PIN',
        });
      }
      return providedPin;
    }
    for (let i = 0; i < 8; i++) {
      const pin = generateRandomPin();
      if (await this.pinCollides(tenantId, pin)) continue;
      const count = await this.countActiveByPreview(tenantId, 'pin', pin.slice(-4));
      if (count >= MAX_CREDENTIALS_PER_PREVIEW) continue;
      return pin;
    }
    return generateRandomPin(); // improbable tras 8 intentos; no bloquear el alta
  }

  /**
   * ¿Los PIN del negocio se teclean con número de usuario delante? Sí si tiene gateway y
   * ninguna cerradura que abra con el PIN solo (esas necesitan PIN largo y único).
   */
  private async keypadMode(tenantId: string): Promise<boolean> {
    return this.prisma.withTenant(async (tx) => {
      const gateways = await tx.gateway.count();
      if (gateways === 0) return false;
      const pinOnly = await tx.accessDevice.count({
        where: { isActive: true, controllerId: null },
      });
      return pinOnly === 0;
    }, tenantId);
  }

  /** Igual que `resolveUniquePin` pero para el token de QR (siempre auto-generado). */
  private async resolveUniqueQrToken(tenantId: string): Promise<string> {
    for (let i = 0; i < 8; i++) {
      const token = generateQrToken();
      const count = await this.countActiveByPreview(tenantId, 'qr', token.slice(0, 4));
      if (count < MAX_CREDENTIALS_PER_PREVIEW) return token;
    }
    return generateQrToken(); // improbable tras 8 intentos; no bloquear el alta
  }

  async list(tenantId: string, filters: ListFilters): Promise<AccessCredentialDto[]> {
    const facilities = resolveFacilityFilter(filters.facilityScope, filters.facilityId);
    if (facilities === null) return [];
    const where: Prisma.AccessCredentialWhereInput = {};
    if (filters.status === 'live') {
      where.status = { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] };
      // Lo vencido que el repaso aún no ha marcado tampoco está vigente.
      where.OR = [{ expiresAt: null }, { expiresAt: { gt: new Date() } }];
    } else if (filters.status) {
      where.status = filters.status as AccessCredentialStatus;
    }
    if (filters.method) where.method = filters.method as AccessMethod;
    // Los accesos temporales van en su pestaña.
    where.customerId = filters.customerId ?? { not: null };
    const customer: Prisma.CustomerWhereInput = {};
    if (facilities) {
      customer.contracts = { some: { unit: { facilityId: { in: facilities } } } };
    }
    const words = filters.search?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (words.length > 0) {
      customer.AND = words.map((w) => ({
        OR: [
          { firstName: insensitiveContains(w) },
          { lastName: insensitiveContains(w) },
          { companyName: insensitiveContains(w) },
        ],
      }));
    }
    if (Object.keys(customer).length > 0) where.customer = customer;
    return this.prisma.withTenant(async (tx) => {
      const rows = await tx.accessCredential.findMany({
        where,
        include: CUSTOMER_SELECT,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
        ...pageArgs(filters.page),
      });
      const keypad = await this.keypad.forCredentials(tx, tenantId, rows);
      return rows.map((r) => ({ ...this.toDto(r), keypad: keypad.get(r.id) ?? [] }));
    }, tenantId);
  }

  /** Pases nocturnos del tenant (credenciales `metadata.source='night_pass'`) + ingresos. */
  async listNightPasses(
    tenantId: string,
    facilityScope?: string[] | null,
    facilityId?: string,
  ): Promise<NightPassListDto> {
    const facilities = resolveFacilityFilter(facilityScope, facilityId);
    return this.prisma.withTenant(async (tx) => {
      const rows =
        facilities === null
          ? []
          : await tx.accessCredential.findMany({
              where: {
                tenantId,
                metadata: { path: ['source'], equals: 'night_pass' },
                ...(facilities ? { allowedFacilityIds: { hasSome: facilities } } : {}),
              },
              include: CUSTOMER_SELECT,
              orderBy: { createdAt: 'desc' },
            });
      const now = new Date();
      const passes: NightPassListDto['passes'] = rows.map((r) => {
        let status: 'active' | 'used' | 'expired';
        if (r.usesCount >= 1) status = 'used';
        else if (
          r.status === 'revoked' ||
          r.status === 'expired' ||
          (r.expiresAt !== null && r.expiresAt < now)
        ) {
          status = 'expired';
        } else {
          status = 'active';
        }
        return {
          id: r.id,
          customerId: r.customerId as string,
          customerName: customerDisplay(r.customer),
          status,
          createdAt: r.createdAt.toISOString(),
          expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
        };
      });
      // Ingresos: suma de las líneas de factura «Pase nocturno» (excluye draft/cancelled).
      const items = await tx.invoiceItem.findMany({
        where: {
          invoice: {
            tenantId,
            status: { notIn: ['draft', 'cancelled'] },
            ...(facilities ? { facilityId: { in: facilities } } : {}),
          },
          description: insensitiveContains('Pase nocturno'),
        },
        select: { total: true },
      });
      const revenue = items.reduce((sum, it) => sum + Number(it.total), 0);
      return {
        // La tabla enseña los últimos; las cifras cuentan todos.
        passes: passes.slice(0, NIGHT_PASS_LIST_LIMIT),
        total: passes.length,
        active: passes.filter((p) => p.status === 'active').length,
        used: passes.filter((p) => p.status === 'used').length,
        expired: passes.filter((p) => p.status === 'expired').length,
        revenue: Math.round(revenue * 100) / 100,
      };
    }, tenantId);
  }

  async detail(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<AccessCredentialDto> {
    const row = await this.findOrThrow(tenantId, id, facilityScope);
    return { ...this.toDto(row), keypad: await this.keypadOf(tenantId, row) };
  }

  /** Número que se teclea delante del PIN en cada local con gateway al que llega. */
  async keypadOf(
    tenantId: string,
    row: KeypadCredential & { allowedFacilityIds: string[] },
  ): Promise<AccessKeypadNumberDto[]> {
    if (row.method !== 'pin') return [];
    return this.prisma.withTenant(
      async (tx) => (await this.keypad.forCredentials(tx, tenantId, [row])).get(row.id) ?? [],
      tenantId,
    );
  }

  async create(args: {
    tenantId: string;
    userId: string | null;
    input: CreateCredentialInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
    /** Acceso de un contrato que aún no ha empezado. */
    validFrom?: Date | null;
  }): Promise<AccessCredentialWithSecretDto> {
    assertRecoveryWriteAllowed('crear una credencial de acceso');
    const input = args.input;
    await this.assertCustomerInScope(args.tenantId, input.customerId, args.facilityScope);
    const isInternal = args.userId === null;
    const access = isInternal
      ? { allowedFacilityIds: input.allowedFacilityIds, allowedUnitIds: input.allowedUnitIds }
      : await this.resolveManualScope({
          tenantId: args.tenantId,
          customerId: input.customerId,
          allFacilities: input.allFacilities ?? false,
          allowedFacilityIds: input.allowedFacilityIds,
          allowedUnitIds: input.allowedUnitIds,
          facilityScope: args.facilityScope,
        });
    let secretHash: string | null = null;
    let secretPreview: string | null = null;
    let rfidUid: string | null = null;
    let revealedSecret: string | null = null;

    let secretEncrypted: string | null = null;
    if (input.method === 'pin') {
      const pin = await this.resolveUniquePin(args.tenantId, input.pin);
      secretHash = await argonHash(pin);
      secretPreview = pinPreview(pin);
      secretEncrypted = this.crypto.encryptString(pin, args.tenantId);
      revealedSecret = pin;
    } else if (input.method === 'qr') {
      const token = await this.resolveUniqueQrToken(args.tenantId);
      secretHash = await argonHash(token);
      secretPreview = token.slice(0, 4);
      secretEncrypted = this.crypto.encryptString(token, args.tenantId);
      revealedSecret = token;
    } else {
      // rfid (schema garantiza rfidUid presente)
      if (!input.rfidUid) {
        throw new ConflictException({
          code: 'rfid_uid_required',
          message: 'rfidUid requerido cuando method=rfid',
        });
      }
      await this.assertRfidFree(args.tenantId, input.rfidUid);
      rfidUid = input.rfidUid;
    }

    const now = new Date();
    const data: Prisma.AccessCredentialUncheckedCreateInput = {
      tenantId: args.tenantId,
      customerId: input.customerId,
      method: input.method as AccessMethod,
      status: 'active' as AccessCredentialStatus,
      label: input.label?.trim() || null,
      secretHash,
      secretPreview,
      secretEncrypted,
      rfidUid,
      allowedFacilityIds: access.allowedFacilityIds,
      allowedUnitIds: access.allowedUnitIds,
      allowedHours: input.allowedHours as Prisma.InputJsonValue,
      bypassCurfew: input.bypassCurfew,
      maxUses: input.maxUses ?? null,
      validFrom: args.validFrom ?? null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      contractId: input.contractId ?? null,
      metadata: input.metadata as Prisma.InputJsonValue,
      activatedAt: now,
    };
    const created = await this.prisma.withTenant(
      (tx) => tx.accessCredential.create({ data, include: CUSTOMER_SELECT }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_created', args, created.id);
    // Patrón B: propaga la credencial a los terminales autónomos del scope (best-effort).
    this.gateways.wake(args.tenantId);
    return {
      ...this.toDto(created),
      revealedSecret,
      keypad: await this.keypadOf(args.tenantId, created),
    };
  }

  /**
   * Alta de una credencial FACIAL («tu cara es la llave»). La foto se guarda en
   * MinIO (bucket privado); el terminal (Patrón B) hace el matching offline con
   * la plantilla que le sincronizamos. Feature `facial_access` (add-on). Sin
   * scope explícito, se acota a los contratos vivos del inquilino (como el resto
   * de auto-emitidas — evita el bug de scope vacío = acceso a todo).
   */
  async createFacial(args: {
    tenantId: string;
    userId: string | null;
    input: CreateFacialCredentialInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<AccessCredentialDto> {
    assertRecoveryWriteAllowed('crear una credencial facial');
    const input = args.input;
    await this.assertCustomerInScope(args.tenantId, input.customerId, args.facilityScope);
    const scope =
      input.allowedFacilityIds || input.allowedUnitIds
        ? {
            allowedFacilityIds: input.allowedFacilityIds ?? [],
            allowedUnitIds: input.allowedUnitIds ?? [],
          }
        : await this.customerScope(args.tenantId, input.customerId);

    // Guarda la foto en MinIO (bucket privado); en BD solo la key.
    const ext = input.photoMimeType === 'image/png' ? 'png' : 'jpg';
    const key = `${args.tenantId}/customers/${input.customerId}/face/${randomUUID()}.${ext}`;
    await this.files.putObject({
      bucket: 'uploads',
      key,
      body: Buffer.from(input.photoBase64, 'base64'),
      contentType: input.photoMimeType,
    });

    const data: Prisma.AccessCredentialUncheckedCreateInput = {
      tenantId: args.tenantId,
      customerId: input.customerId,
      method: 'face' as AccessMethod,
      status: 'active' as AccessCredentialStatus,
      label: input.label?.trim() || 'Reconocimiento facial',
      facePhotoKey: key,
      allowedFacilityIds: scope.allowedFacilityIds,
      allowedUnitIds: scope.allowedUnitIds,
      activatedAt: new Date(),
    };
    const created = await this.prisma.withTenant(
      (tx) => tx.accessCredential.create({ data, include: CUSTOMER_SELECT }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_created', args, created.id);
    this.gateways.wake(args.tenantId);
    return this.toDto(created);
  }

  async update(args: {
    tenantId: string;
    userId: string | null;
    id: string;
    input: UpdateCredentialInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
    /** Uso interno: lo pide la cesión del trastero (su acceso). */
    fromCession?: boolean;
  }): Promise<AccessCredentialDto> {
    // Renombrar sí; ampliar alcance, horario o caducidad no.
    if (Object.entries(args.input).some(([key, v]) => key !== 'label' && v !== undefined)) {
      assertRecoveryWriteAllowed('cambiar el alcance o la caducidad de una credencial');
    }
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertNotCession(existing, args.fromCession);
    const data: Prisma.AccessCredentialUncheckedUpdateInput = {};
    const input = args.input;
    if (input.label !== undefined) data.label = input.label?.trim() || null;
    const scopeChanged =
      input.allFacilities !== undefined ||
      input.allowedFacilityIds !== undefined ||
      input.allowedUnitIds !== undefined;
    if (scopeChanged) {
      const access = existing.customerId
        ? await this.resolveManualScope({
            tenantId: args.tenantId,
            customerId: existing.customerId,
            allFacilities: input.allFacilities ?? false,
            allowedFacilityIds: input.allowedFacilityIds ?? [],
            allowedUnitIds: input.allowedUnitIds ?? [],
            facilityScope: args.facilityScope,
          })
        : {
            // Un acceso temporal nunca abre «todo»: siempre tiene sus locales.
            allowedFacilityIds: input.allowedFacilityIds?.length
              ? input.allowedFacilityIds
              : existing.allowedFacilityIds,
            allowedUnitIds: input.allowedUnitIds ?? existing.allowedUnitIds,
          };
      data.allowedFacilityIds = { set: access.allowedFacilityIds };
      data.allowedUnitIds = { set: access.allowedUnitIds };
    }
    if (input.bypassCurfew !== undefined) data.bypassCurfew = input.bypassCurfew;
    if (input.allowedHours !== undefined)
      data.allowedHours = input.allowedHours as Prisma.InputJsonValue;
    if (input.expiresAt !== undefined)
      data.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (input.metadata !== undefined) data.metadata = input.metadata as Prisma.InputJsonValue;
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.update({
          where: { id: args.id },
          data,
          include: CUSTOMER_SELECT,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_updated', args, args.id);
    this.gateways.wake(args.tenantId);
    return this.toDto(updated);
  }

  async rotate(args: {
    tenantId: string;
    userId: string | null;
    id: string;
    input: RotateCredentialInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
    /** Uso interno: lo pide la cesión del trastero (su acceso). */
    fromCession?: boolean;
  }): Promise<AccessCredentialWithSecretDto> {
    assertRecoveryWriteAllowed('rotar una credencial de acceso');
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertNotCession(existing, args.fromCession);
    if (existing.status === ('revoked' as AccessCredentialStatus)) {
      throw new ConflictException({
        code: 'credential_revoked',
        message: 'No se puede rotar una credencial revocada',
      });
    }
    const data: Prisma.AccessCredentialUncheckedUpdateInput = {};
    let revealedSecret: string | null = null;

    if (existing.method === ('pin' as AccessMethod)) {
      const pin = await this.resolveUniquePin(args.tenantId, args.input.pin);
      data.secretHash = await argonHash(pin);
      data.secretPreview = pinPreview(pin);
      data.secretEncrypted = this.crypto.encryptString(pin, args.tenantId);
      revealedSecret = pin;
    } else if (existing.method === ('qr' as AccessMethod)) {
      const token = await this.resolveUniqueQrToken(args.tenantId);
      data.secretHash = await argonHash(token);
      data.secretPreview = token.slice(0, 4);
      data.secretEncrypted = this.crypto.encryptString(token, args.tenantId);
      revealedSecret = token;
    } else {
      // rfid
      if (!args.input.rfidUid) {
        throw new ConflictException({
          code: 'rfid_uid_required',
          message: 'rfidUid requerido para rotar credencial rfid',
        });
      }
      await this.assertRfidFree(args.tenantId, args.input.rfidUid, args.id);
      data.rfidUid = args.input.rfidUid;
      revealedSecret = null;
    }

    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.update({
          where: { id: args.id },
          data,
          include: CUSTOMER_SELECT,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_rotated', args, args.id);
    this.gateways.wake(args.tenantId);
    return {
      ...this.toDto(updated),
      revealedSecret,
      keypad: await this.keypadOf(args.tenantId, updated),
    };
  }

  async suspend(args: {
    tenantId: string;
    userId: string | null;
    id?: string;
    customerId?: string;
    input: SuspendCredentialInput;
    meta: RequestMeta;
    /**
     * Solo se aplica cuando se suspende por `id` (path HTTP del staff). El
     * path por `customerId` lo usan integraciones internas (dunning) sin
     * contexto de usuario, así que nunca llega con `facilityScope`.
     */
    facilityScope?: string[] | null;
    /** Path automático: si no hay nada que suspender no es un error. */
    allowNone?: boolean;
    /** Uso interno: lo pide la cesión del trastero (su acceso). */
    fromCession?: boolean;
  }): Promise<AccessCredentialDto[]> {
    if (!args.id && !args.customerId) {
      throw new ConflictException({
        code: 'suspend_target_required',
        message: 'Debes indicar id o customerId',
      });
    }
    if (args.id) {
      const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
      this.assertNotCession(existing, args.fromCession);
    }
    const where: Prisma.AccessCredentialWhereInput = {
      status: 'active' as AccessCredentialStatus,
    };
    if (args.id) where.id = args.id;
    if (args.customerId) where.customerId = args.customerId;

    const now = new Date();
    const rows = await this.prisma.withTenant(async (tx) => {
      const result = await tx.accessCredential.updateMany({
        where,
        data: {
          status: 'suspended' as AccessCredentialStatus,
          suspendedAt: now,
          suspendReason: args.input.reason,
        },
      });
      if (result.count === 0) return [];
      const target: Prisma.AccessCredentialWhereInput = {
        status: 'suspended' as AccessCredentialStatus,
      };
      if (args.id) target.id = args.id;
      if (args.customerId) target.customerId = args.customerId;
      return tx.accessCredential.findMany({
        where: target,
        include: CUSTOMER_SELECT,
      });
    }, args.tenantId);

    if (rows.length === 0) {
      if (args.allowNone) return [];
      throw new NotFoundException({
        code: 'credential_not_found',
        message: 'No se encontraron credenciales para suspender',
      });
    }
    for (const r of rows) {
      await this.writeAudit('access.credential_suspended', args, r.id);
      this.gateways.wake(args.tenantId);
    }
    return rows.map((r) => this.toDto(r));
  }

  async resume(args: {
    tenantId: string;
    userId: string | null;
    id?: string;
    customerId?: string;
    /**
     * Si se indica, SOLO reactiva las credenciales cuyo `suspendReason` empieza
     * por este prefijo (p. ej. `dunning:`). Sin esto, pagar una factura
     * reactivaría también credenciales que el staff suspendió por OTRO motivo
     * (tarjeta perdida, incidencia de seguridad). Cuando se filtra por motivo,
     * el método es **idempotente**: si no hay nada que reactivar devuelve `[]`
     * (no lanza), porque es un path automático (integración de pago/dunning).
     */
    onlyIfReasonStartsWith?: string;
    meta: RequestMeta;
    /** Igual que en `suspend`: solo aplica cuando se reactiva por `id` (path HTTP). */
    facilityScope?: string[] | null;
    /** Uso interno: lo pide la cesión del trastero (su acceso). */
    fromCession?: boolean;
  }): Promise<AccessCredentialDto[]> {
    assertRecoveryWriteAllowed('reactivar una credencial de acceso');
    if (!args.id && !args.customerId) {
      throw new ConflictException({
        code: 'resume_target_required',
        message: 'Debes indicar id o customerId',
      });
    }
    if (args.id) {
      const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
      this.assertNotCession(existing, args.fromCession);
    }
    const reasonPrefix = args.onlyIfReasonStartsWith;
    const filtered = reasonPrefix !== undefined;
    const where: Prisma.AccessCredentialWhereInput = {
      status: 'suspended' as AccessCredentialStatus,
    };
    if (args.id) where.id = args.id;
    if (args.customerId) where.customerId = args.customerId;
    if (reasonPrefix !== undefined) where.suspendReason = { startsWith: reasonPrefix };

    const rows = await this.prisma.withTenant(async (tx) => {
      // IDs concretos a reactivar (los que casan el filtro) — así el `findMany`
      // posterior solo devuelve estos y no otras credenciales ya activas.
      const toResume = await tx.accessCredential.findMany({
        where,
        select: { id: true },
      });
      if (toResume.length === 0) return [];
      const ids = toResume.map((r) => r.id);
      await tx.accessCredential.updateMany({
        where: { id: { in: ids } },
        data: {
          status: 'active' as AccessCredentialStatus,
          suspendedAt: null,
          suspendReason: null,
        },
      });
      return tx.accessCredential.findMany({
        where: { id: { in: ids } },
        include: CUSTOMER_SELECT,
      });
    }, args.tenantId);

    if (rows.length === 0) {
      // Con filtro por motivo (path automático) es idempotente: no hay nada
      // suspendido por ese motivo → no es un error.
      if (filtered) return [];
      throw new NotFoundException({
        code: 'credential_not_found',
        message: 'No se encontraron credenciales suspendidas',
      });
    }
    for (const r of rows) {
      await this.writeAudit('access.credential_resumed', args, r.id);
      this.gateways.wake(args.tenantId);
    }
    // Reactivado a mano: si no queda nada cortado por impago, el corte deja de
    // contar aunque la deuda siga (si no, se le seguiría dando por cortado).
    if (!filtered) {
      const customers = new Set(rows.map((r) => r.customerId).filter((c) => c !== null));
      for (const customerId of customers) await this.clearDebtCut(args.tenantId, customerId);
    }
    return rows.map((r) => this.toDto(r));
  }

  private async clearDebtCut(tenantId: string, customerId: string): Promise<void> {
    await this.prisma.withTenant(async (tx) => {
      const stillCut = await tx.accessCredential.count({
        where: {
          customerId,
          status: 'suspended' as AccessCredentialStatus,
          suspendReason: { startsWith: 'dunning:' },
        },
      });
      if (stillCut > 0) return;
      await tx.dunningAction.updateMany({
        where: {
          ...ACCESS_CUT_APPLIED_WHERE,
          invoice: { customerId, status: { in: ['issued', 'overdue'] } },
        },
        data: { supersededAt: new Date(), notes: 'Acceso reactivado a mano' },
      });
    }, tenantId);
  }

  async revoke(args: {
    tenantId: string;
    userId: string | null;
    id: string;
    meta: RequestMeta;
    facilityScope?: string[] | null;
    /** Uso interno: lo pide la cesión del trastero (su acceso). */
    fromCession?: boolean;
  }): Promise<AccessCredentialDto> {
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    this.assertNotCession(existing, args.fromCession);
    if (existing.status === ('revoked' as AccessCredentialStatus)) {
      throw new ConflictException({
        code: 'credential_already_revoked',
        message: 'La credencial ya esta revocada',
      });
    }
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.update({
          where: { id: args.id },
          data: {
            status: 'revoked' as AccessCredentialStatus,
            revokedAt: new Date(),
            facePhotoKey: null,
          },
          include: CUSTOMER_SELECT,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_revoked', args, args.id);
    this.gateways.wake(args.tenantId);
    // La foto de una cara ya no hace falta: es un dato biométrico.
    if (existing.facePhotoKey) {
      await this.files.deleteObjects('uploads', [existing.facePhotoKey]).catch(() => undefined);
    }
    return this.toDto(updated);
  }

  /**
   * Revoca todo lo que abre algo a nombre del inquilino: PIN, QR, tarjetas y
   * caras, activas o suspendidas. Es lo que pasa al irse del todo.
   */
  async revokeAllForCustomer(tenantId: string, customerId: string): Promise<number> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId,
            status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
          },
          select: { id: true },
        }),
      tenantId,
    );
    for (const row of rows) {
      await this.revoke({ tenantId, userId: null, id: row.id, meta: {} });
    }
    return rows.length;
  }

  /** Todo el acceso de un inquilino, para atenderle desde su ficha. */
  async customerSummary(
    tenantId: string,
    customerId: string,
    facilityScope: string[] | null,
  ): Promise<CustomerAccessSummaryDto> {
    await this.assertCustomerInScope(tenantId, customerId, facilityScope);
    const credentials = await this.list(tenantId, { customerId });
    return this.prisma.withTenant(async (tx) => {
      const [actions, lastAllowed, lastDenied, recent] = await Promise.all([
        tx.dunningAction.findMany({
          where: {
            ...ACCESS_CUT_APPLIED_WHERE,
            invoice: { customerId, status: { in: ['issued', 'overdue'] }, deletedAt: null },
          },
          select: {
            invoice: {
              select: {
                id: true,
                invoiceNumber: true,
                total: true,
                amountPaid: true,
                amountRefunded: true,
              },
            },
          },
        }),
        tx.accessLog.findFirst({
          where: { customerId, result: 'allowed' },
          orderBy: { occurredAt: 'desc' },
          select: { occurredAt: true },
        }),
        tx.accessLog.findFirst({
          where: { customerId, result: { not: 'allowed' } },
          orderBy: { occurredAt: 'desc' },
          select: { occurredAt: true },
        }),
        tx.accessLog.findMany({
          where: { customerId },
          orderBy: { occurredAt: 'desc' },
          take: 10,
          include: { device: { select: { name: true } } },
        }),
      ]);
      const cutByCredential = credentials.some(
        (c) => c.status === 'suspended' && c.suspendReason?.startsWith('dunning:'),
      );
      const pendingSince = (await gatewayCutPendingSince(tx, [customerId])).get(customerId);
      return {
        credentials,
        cutForDebt: cutByCredential || actions.length > 0,
        cutPendingSince: pendingSince?.toISOString() ?? null,
        debtInvoices: actions.map(({ invoice: i }) => ({
          id: i.id,
          invoiceNumber: i.invoiceNumber,
          amountPending: Number(i.total) - Number(i.amountPaid) + Number(i.amountRefunded),
        })),
        lastAllowedAt: lastAllowed?.occurredAt.toISOString() ?? null,
        lastDeniedAt: lastDenied?.occurredAt.toISOString() ?? null,
        recent: recent.map((l) => ({
          id: l.id,
          deviceId: l.deviceId,
          deviceName: l.device?.name ?? null,
          credentialId: l.credentialId,
          customerId: l.customerId,
          customerName: null,
          method: l.method as AccessMethodValue,
          result: l.result as AccessLogDto['result'],
          attemptedValue: null,
          reason: l.reason,
          ipAddress: null,
          metadata: {},
          occurredAt: l.occurredAt.toISOString(),
          staffName: null,
        })),
      };
    }, tenantId);
  }

  async suspendAllForCustomer(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    reason: string;
    facilityScope: string[] | null;
    meta: RequestMeta;
  }): Promise<{ changed: number }> {
    await this.assertCustomerInScope(args.tenantId, args.customerId, args.facilityScope);
    const rows = await this.suspend({
      tenantId: args.tenantId,
      userId: args.userId,
      customerId: args.customerId,
      input: { reason: args.reason },
      meta: args.meta,
    });
    return { changed: rows.length };
  }

  /** Con la política «solo los adicionales», el acceso principal sigue abriendo. */
  async suspendExtras(tenantId: string, customerId: string, reason: string): Promise<number> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId,
            status: 'active' as AccessCredentialStatus,
            OR: EXTRA_SOURCES.map((source) => ({
              metadata: { path: ['source'], equals: source },
            })),
          },
          select: { id: true },
        }),
      tenantId,
    );
    for (const row of rows) {
      await this.suspend({ tenantId, userId: null, id: row.id, input: { reason }, meta: {} });
    }
    return rows.length;
  }

  /** Cuántas credenciales cortaría a cada inquilino la política del negocio. */
  async cuttableByCustomer(
    tenantId: string,
    customerIds: string[],
    extrasOnly: boolean,
  ): Promise<Map<string, number>> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId: { in: customerIds },
            status: 'active' as AccessCredentialStatus,
            ...(extrasOnly
              ? {
                  OR: EXTRA_SOURCES.map((source) => ({
                    metadata: { path: ['source'], equals: source },
                  })),
                }
              : {}),
          },
          select: { customerId: true },
        }),
      tenantId,
    );
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (r.customerId) counts.set(r.customerId, (counts.get(r.customerId) ?? 0) + 1);
    }
    return counts;
  }

  async assertCustomerAllowed(
    tenantId: string,
    customerId: string,
    facilityScope: string[] | null,
  ): Promise<void> {
    await this.assertCustomerInScope(tenantId, customerId, facilityScope);
  }

  /** Lo que el equipo reactiva a mano, también lo cortado por impago. */
  async resumeAllForCustomer(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    facilityScope: string[] | null;
    meta: RequestMeta;
  }): Promise<{ changed: number }> {
    await this.assertCustomerInScope(args.tenantId, args.customerId, args.facilityScope);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId: args.customerId,
            status: 'suspended' as AccessCredentialStatus,
          },
          select: { id: true },
        }),
      args.tenantId,
    );
    for (const row of rows) {
      await this.resume({
        tenantId: args.tenantId,
        userId: args.userId,
        id: row.id,
        meta: args.meta,
      });
    }
    return { changed: rows.length };
  }

  /** Accesos temporales de proveedores y equipo. */
  /**
   * El acceso de una cesión se gestiona desde la ficha del trastero (solo el
   * propietario): desde Accesos no se cambia, para que la cesión y su código
   * no se separen.
   */
  private assertNotCession(row: AccessCredential, fromCession?: boolean): void {
    if (fromCession) return;
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    if (meta.source === UNIT_CESSION_SOURCE) {
      throw new ConflictException({
        code: 'credential_managed_by_cession',
        message: 'Este acceso es de un trastero cedido: gestiónalo desde la ficha del trastero',
      });
    }
  }

  /**
   * Acceso de una cesión: un PIN solo para el local y el trastero cedidos, sin
   * caducidad (sigue aunque venza la cesión, hasta que se termine) y sin
   * inquilino (no sale en su área de clientes ni en sus correos). El código no
   * se envía a nadie: se ve en la ficha del trastero.
   */
  async createForCession(args: {
    tenantId: string;
    userId: string;
    holderName: string;
    facilityId: string;
    unitId: string;
    cessionId: string;
    meta: RequestMeta;
    /** Nombre del código (otro código de la misma cesión). Por defecto «Cesión». */
    label?: string;
    /** Acceso 24 h: salta el toque de queda del local. */
    bypassCurfew?: boolean;
  }): Promise<AccessCredentialWithSecretDto> {
    assertRecoveryWriteAllowed('crear el acceso de una cesión');
    const pin = await this.resolveUniquePin(args.tenantId, undefined);
    const secretHash = await argonHash(pin);
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.create({
          data: {
            tenantId: args.tenantId,
            customerId: null,
            holderName: args.holderName,
            holderKind: 'other',
            method: 'pin' as AccessMethod,
            status: 'active' as AccessCredentialStatus,
            label: args.label?.trim() || 'Cesión',
            bypassCurfew: args.bypassCurfew ?? false,
            secretHash,
            secretPreview: pinPreview(pin),
            secretEncrypted: this.crypto.encryptString(pin, args.tenantId),
            allowedFacilityIds: [args.facilityId],
            allowedUnitIds: [args.unitId],
            expiresAt: null,
            activatedAt: new Date(),
            // Todos los códigos de la cesión llevan su id: así se revocan juntos
            // al terminarla y el repaso de huérfanos los encuentra.
            metadata: { source: UNIT_CESSION_SOURCE, cessionId: args.cessionId },
          },
          include: CUSTOMER_SELECT,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_created', args, created.id);
    this.gateways.wake(args.tenantId);
    return { ...this.toDto(created), revealedSecret: pin };
  }

  /** Código de una credencial PIN/QR descifrado (para el acceso de una cesión). */
  async revealSecret(tenantId: string, id: string): Promise<string | null> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findFirst({
          where: { id },
          select: { secretEncrypted: true },
        }),
      tenantId,
    );
    if (!row?.secretEncrypted) return null;
    return this.crypto.decryptString(row.secretEncrypted, tenantId);
  }

  /** Cambia el nombre del titular del acceso (al editar la cesión). */
  async renameHolder(tenantId: string, id: string, holderName: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) => tx.accessCredential.update({ where: { id }, data: { holderName } }),
      tenantId,
    );
  }

  async listTemporary(
    tenantId: string,
    facilityScope: string[] | null,
    facilityId?: string,
  ): Promise<AccessCredentialDto[]> {
    const facilities = resolveFacilityFilter(facilityScope, facilityId);
    if (facilities === null) return [];
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId: null,
            ...(facilities ? { allowedFacilityIds: { hasSome: facilities } } : {}),
          },
          include: CUSTOMER_SELECT,
          orderBy: [{ status: 'asc' }, { expiresAt: 'desc' }],
          take: MAX_TEMPORARY_LIST,
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async createTemporary(args: {
    tenantId: string;
    userId: string;
    input: CreateTemporaryAccessInput;
    facilityScope: string[] | null;
    meta: RequestMeta;
    /** Uso interno: veces que abre (la cita para retirar bienes, una). */
    maxUses?: number;
    /** Uso interno: de dónde sale (queda en `metadata.source`). */
    source?: string;
  }): Promise<AccessCredentialWithSecretDto> {
    assertRecoveryWriteAllowed('crear un acceso temporal');
    const { input } = args;
    for (const id of input.allowedFacilityIds) assertFacilityAllowed(args.facilityScope, id);
    let secret: Pick<
      Prisma.AccessCredentialUncheckedCreateInput,
      'secretHash' | 'secretPreview' | 'secretEncrypted' | 'rfidUid'
    >;
    let revealedSecret: string | null = null;
    if (input.method === 'pin') {
      const pin = await this.resolveUniquePin(args.tenantId, input.pin);
      revealedSecret = pin;
      secret = {
        secretHash: await argonHash(pin),
        secretPreview: pinPreview(pin),
        secretEncrypted: this.crypto.encryptString(pin, args.tenantId),
      };
    } else {
      await this.assertRfidFree(args.tenantId, input.rfidUid as string);
      secret = { rfidUid: input.rfidUid as string };
    }
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.create({
          data: {
            tenantId: args.tenantId,
            customerId: null,
            holderName: input.holderName,
            holderKind: input.holderKind,
            method: input.method as AccessMethod,
            status: 'active' as AccessCredentialStatus,
            ...secret,
            allowedFacilityIds: input.allowedFacilityIds,
            allowedUnitIds: input.allowedUnitIds,
            allowedHours: input.allowedHours as Prisma.InputJsonValue,
            bypassCurfew: input.bypassCurfew,
            validFrom: input.validFrom ? new Date(input.validFrom) : null,
            expiresAt: new Date(input.expiresAt),
            activatedAt: new Date(),
            ...(args.maxUses ? { maxUses: args.maxUses } : {}),
            metadata: { source: args.source ?? 'temporary' },
          },
          include: CUSTOMER_SELECT,
        }),
      args.tenantId,
    );
    await this.writeAudit('access.credential_created', args, created.id);
    this.gateways.wake(args.tenantId);
    return {
      ...this.toDto(created),
      revealedSecret,
      keypad: await this.keypadOf(args.tenantId, created),
    };
  }

  /**
   * Repaso periódico: marca lo caducado o gastado (el gateway lo saca de las puertas)
   * y revoca lo que le quede a quien ya no tiene ningún contrato.
   */
  async sweep(now = new Date()): Promise<{ expired: number; revoked: number }> {
    // Recuperación: no caduca, revoca ni modifica credenciales. La validez se
    // sigue comprobando al verificar (expiresAt pasado = denegado).
    if (recoveryBlocksExternal()) return { expired: 0, revoked: 0 };
    const due = await this.admin.accessCredential.findMany({
      where: {
        status: 'active' as AccessCredentialStatus,
        expiresAt: { lte: now },
      },
      select: { id: true, tenantId: true },
      take: 2000,
    });
    for (const c of due) {
      await this.admin.accessCredential.updateMany({
        where: { id: c.id, status: 'active' as AccessCredentialStatus },
        data: { status: 'expired' as AccessCredentialStatus },
      });
      this.gateways.wake(c.tenantId);
    }

    // Pases de usos limitados cuya última visita ya acabó.
    const visited = await this.admin.accessCredential.findMany({
      where: {
        status: 'active' as AccessCredentialStatus,
        maxUses: { not: null },
        firstUsedAt: { lte: passVisitStart(now) },
      },
      select: { id: true, tenantId: true, maxUses: true, usesCount: true, firstUsedAt: true },
      take: 2000,
    });
    for (const pass of visited.filter((c) => isPassSpent(c, now))) {
      await this.admin.accessCredential.updateMany({
        where: { id: pass.id, status: 'active' as AccessCredentialStatus },
        data: { status: 'expired' as AccessCredentialStatus },
      });
      this.gateways.wake(pass.tenantId);
    }

    // Quien tuvo contrato y ya no tiene ninguno. Sin contrato nunca (equipo,
    // proveedores) no se toca: no se ha ido de ningún sitio.
    const gone = await this.admin.customer.findMany({
      where: {
        credentials: {
          some: {
            status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
          },
        },
        contracts: {
          some: { status: { in: ['ended', 'cancelled'] } },
          none: { status: { in: ['draft', 'active', 'ending'] }, deletedAt: null },
        },
      },
      select: { id: true, tenantId: true },
      take: 500,
    });
    let revoked = 0;
    for (const c of gone) revoked += await this.revokeAllForCustomer(c.tenantId, c.id);
    revoked += await this.revokeOrphanCessionCredentials(now);
    return { expired: due.length, revoked };
  }

  /**
   * Códigos de cesiones que ya no están vivas (terminadas o borradas): si al
   * terminar la cesión falló la retirada, se revocan aquí. Los de una cesión
   * viva, aunque haya vencido, no se tocan.
   */
  private async revokeOrphanCessionCredentials(now: Date): Promise<number> {
    const rows = await this.admin.accessCredential.findMany({
      where: {
        status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
        metadata: { path: ['source'], equals: UNIT_CESSION_SOURCE },
      },
      select: { id: true, tenantId: true, metadata: true },
      take: 1000,
    });
    if (rows.length === 0) return 0;
    const cessionIdOf = (m: unknown): string | null => {
      const id = (m as { cessionId?: unknown } | null)?.cessionId;
      return typeof id === 'string' ? id : null;
    };
    const ids = rows.map((r) => cessionIdOf(r.metadata)).filter((id): id is string => !!id);
    const live = new Set(
      (
        await this.admin.unitCession.findMany({
          where: { id: { in: ids }, endedAt: null },
          select: { id: true },
        })
      ).map((c) => c.id),
    );
    let revoked = 0;
    for (const r of rows) {
      const cessionId = cessionIdOf(r.metadata);
      if (cessionId && live.has(cessionId)) continue;
      const claimed = await this.admin.accessCredential.updateMany({
        where: {
          id: r.id,
          status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
        },
        data: { status: 'revoked' as AccessCredentialStatus, revokedAt: now },
      });
      if (claimed.count === 0) continue;
      this.gateways.wake(r.tenantId);
      revoked += 1;
    }
    return revoked;
  }

  // ===================== portal del inquilino =============================

  /**
   * Credenciales pin/qr ACTIVAS del inquilino, con el valor descifrado para
   * que pueda mostrarlas/presentarlas en el lector. RFID excluido (es física).
   */
  async listForCustomer(
    tenantId: string,
    customerId: string,
  ): Promise<(PortalAccessCredentialDto & { method: 'pin' | 'qr' })[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: {
            customerId,
            status: 'active' as AccessCredentialStatus,
            method: { in: ['pin', 'qr'] as AccessMethod[] },
          },
          orderBy: { createdAt: 'desc' },
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      method: r.method as 'pin' | 'qr',
      label: r.label,
      status: r.status,
      value: r.secretEncrypted ? this.crypto.decryptString(r.secretEncrypted, tenantId) : null,
      expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
      lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    }));
  }

  /**
   * Accesos del inquilino para su portal: los activos con su código y los
   * suspendidos con el motivo (si es un impago, las facturas y lo pendiente),
   * para que sepa por qué no entra y cómo recuperarlo. Las tarjetas y caras
   * salen sin valor: se presentan en el lector.
   */
  async listForPortal(tenantId: string, customerId: string): Promise<PortalAccessCredentialDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const rows = await tx.accessCredential.findMany({
        where: {
          customerId,
          status: { in: ['active', 'suspended'] as AccessCredentialStatus[] },
          // Un pase caducado sin usar no se marca solo: no se enseña.
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        orderBy: { createdAt: 'desc' },
      });
      const live = rows.filter((r) => !isPassSpent(r));
      const debt = live.some((r) => r.suspendReason?.startsWith('dunning:'))
        ? await this.cutInvoices(tx, customerId, live)
        : [];
      const doors = await this.codes.doorsOf(tx, live);
      const keypad = await this.keypad.forCredentials(tx, tenantId, live);
      return live.map((r) => {
        const own = doors.get(r.id) ?? [];
        return {
          ...this.portalDto(tenantId, r, debt),
          keypad: keypad.get(r.id) ?? [],
          activating:
            own.some((d) => d.state === 'waiting' || d.state === 'failed') &&
            !own.some((d) => d.state === 'active' || d.state === 'scheduled'),
        };
      });
    }, tenantId);
  }

  /** Las facturas sin pagar por las que tiene el acceso cortado. */
  private async cutInvoices(
    tx: Prisma.TransactionClient,
    customerId: string,
    credentials: { suspendReason: string | null }[],
  ): Promise<{ id: string; invoiceNumber: string; pending: number }[]> {
    const reasonIds = credentials
      .map((r) => /^dunning:invoice-([0-9a-f-]{36})$/.exec(r.suspendReason ?? '')?.[1])
      .filter((id): id is string => !!id);
    const actions = await tx.dunningAction.findMany({
      where: {
        ...ACCESS_CUT_APPLIED_WHERE,
        invoice: { customerId, status: { in: ['issued', 'overdue'] }, deletedAt: null },
      },
      select: { invoiceId: true },
    });
    const ids = [...new Set([...reasonIds, ...actions.map((a) => a.invoiceId)])];
    if (ids.length === 0) return [];
    const invoices = await tx.invoice.findMany({
      where: { id: { in: ids }, customerId, status: { in: ['issued', 'overdue'] } },
      select: { id: true, invoiceNumber: true, total: true, amountPaid: true },
      orderBy: { dueDate: 'asc' },
    });
    return invoices.map((i) => ({
      id: i.id,
      invoiceNumber: i.invoiceNumber,
      pending: Math.round(Math.max(0, Number(i.total) - Number(i.amountPaid)) * 100) / 100,
    }));
  }

  private portalDto(
    tenantId: string,
    r: AccessCredential,
    debt: { id: string; invoiceNumber: string; pending: number }[] = [],
  ): PortalAccessCredentialDto {
    const suspended = r.status === 'suspended';
    const unpaid = !!r.suspendReason?.startsWith('dunning:');
    const first = debt[0];
    const source = sourceOf(r.metadata);
    const readable = r.method === 'pin' || r.method === 'qr';
    return {
      id: r.id,
      method: r.method as PortalAccessCredentialDto['method'],
      label: r.label,
      status: r.status,
      // Un acceso suspendido no abre: no se enseña el código.
      value:
        readable && !suspended && r.secretEncrypted
          ? this.crypto.decryptString(r.secretEncrypted, tenantId)
          : null,
      validFrom: r.validFrom && r.validFrom > new Date() ? r.validFrom.toISOString() : null,
      expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
      lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
      extra: source === 'portal_self_service',
      removable: !!source && REMOVABLE_SOURCES.includes(source),
      suspension: suspended
        ? {
            unpaid,
            invoiceId: unpaid ? (first?.id ?? null) : null,
            invoiceNumber: unpaid ? (first?.invoiceNumber ?? null) : null,
            invoiceCount: unpaid ? debt.length : 0,
            pending:
              unpaid && debt.length
                ? Math.round(debt.reduce((sum, i) => sum + i.pending, 0) * 100) / 100
                : null,
          }
        : null,
    };
  }

  /** El inquilino quita un acceso adicional o anula un pase de visita suyo. */
  async removeForCustomer(
    tenantId: string,
    customerId: string,
    credentialId: string,
  ): Promise<void> {
    const existing = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findFirst({
          where: {
            id: credentialId,
            customerId,
            status: { in: ['active', 'suspended', 'pending'] as AccessCredentialStatus[] },
          },
          select: { metadata: true },
        }),
      tenantId,
    );
    if (!existing || !REMOVABLE_SOURCES.includes(sourceOf(existing.metadata) ?? '')) {
      throw new NotFoundException({
        code: 'credential_not_found',
        message: 'Acceso no encontrado',
      });
    }
    await this.revoke({ tenantId, userId: null, id: credentialId, meta: {} });
  }

  /**
   * Historial de accesos del inquilino (sus entradas, para transparencia y
   * seguridad). Devuelve un DTO slim: NO expone valores intentados ni IPs.
   */
  async listLogsForCustomer(tenantId: string, customerId: string): Promise<PortalAccessLogDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessLog.findMany({
          where: { customerId },
          orderBy: { occurredAt: 'desc' },
          take: 50,
          include: {
            device: { select: { name: true } },
            credential: { select: { label: true } },
          },
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      deviceName: r.device?.name ?? null,
      credentialLabel: r.credential?.label ?? null,
      fromPhone: r.reason === 'portal_open_by_customer',
      method: r.method as PortalAccessLogDto['method'],
      result: r.result as PortalAccessLogDto['result'],
      occurredAt: r.occurredAt.toISOString(),
    }));
  }

  /**
   * El inquilino regenera el secreto de SU credencial (p. ej. si lo cree
   * comprometido, o para obtener un valor visible en una credencial antigua).
   * Verifica la propiedad por `customerId` antes de rotar.
   */
  async regenerateForCustomer(
    tenantId: string,
    customerId: string,
    credentialId: string,
  ): Promise<PortalAccessCredentialDto> {
    assertRecoveryChargeAllowed('regenerar un código de acceso');
    const existing = await this.prisma.withTenant(
      (tx) => tx.accessCredential.findFirst({ where: { id: credentialId, customerId } }),
      tenantId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'credential_not_found',
        message: 'Credencial no encontrada',
      });
    }
    if (existing.status !== ('active' as AccessCredentialStatus)) {
      throw new ConflictException({
        code: 'credential_not_active',
        message: 'Solo se puede regenerar una credencial activa',
      });
    }
    if (existing.method !== ('pin' as AccessMethod) && existing.method !== ('qr' as AccessMethod)) {
      throw new ConflictException({
        code: 'credential_not_regenerable',
        message: 'Solo PIN o QR son regenerables desde el portal',
      });
    }

    const data: Prisma.AccessCredentialUncheckedUpdateInput = {};
    if (existing.method === ('pin' as AccessMethod)) {
      const pin = await this.resolveUniquePin(tenantId, undefined);
      data.secretHash = await argonHash(pin);
      data.secretPreview = pinPreview(pin);
      data.secretEncrypted = this.crypto.encryptString(pin, tenantId);
    } else {
      const token = await this.resolveUniqueQrToken(tenantId);
      data.secretHash = await argonHash(token);
      data.secretPreview = token.slice(0, 4);
      data.secretEncrypted = this.crypto.encryptString(token, tenantId);
    }
    const updated = await this.prisma.withTenant(
      (tx) => tx.accessCredential.update({ where: { id: credentialId }, data }),
      tenantId,
    );
    this.gateways.wake(tenantId);
    await this.writeAudit(
      'access.credential_regenerated_by_customer',
      { tenantId, userId: null, meta: {} },
      credentialId,
    );
    return this.portalDto(tenantId, updated);
  }

  /**
   * Locales/trasteros de los contratos vivos del inquilino — el alcance físico
   * al que debe limitarse una credencial emitida para él (sin esto, un array
   * vacío = acceso a TODO el tenant).
   */
  private async customerScope(
    tenantId: string,
    customerId: string,
    facilityId?: string,
  ): Promise<{ allowedFacilityIds: string[]; allowedUnitIds: string[] }> {
    const contracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.findMany({
          where: {
            customerId,
            status: { in: ['active', 'ending'] },
            deletedAt: null,
            ...STARTED_CONTRACT_WHERE,
            ...(facilityId ? { unit: { facilityId } } : {}),
          },
          select: { unitId: true, unit: { select: { facilityId: true } } },
        }),
      tenantId,
    );
    return {
      allowedFacilityIds: [
        ...new Set(contracts.map((c) => c.unit?.facilityId).filter((x): x is string => !!x)),
      ],
      allowedUnitIds: [...new Set(contracts.map((c) => c.unitId).filter((x): x is string => !!x))],
    };
  }

  /**
   * Alcance de un acceso que pide el propio inquilino. Sin contratos en marcha
   * el alcance saldría vacío, y un alcance vacío abre todos los locales: se
   * rechaza (ex-inquilino con la sesión aún viva, reserva antes de la apertura).
   */
  private async requireCustomerScope(
    tenantId: string,
    customerId: string,
    facilityId?: string,
  ): Promise<{ allowedFacilityIds: string[]; allowedUnitIds: string[] }> {
    const scope = await this.customerScope(tenantId, customerId, facilityId);
    if (scope.allowedFacilityIds.length === 0) {
      throw new ConflictException({
        code: 'no_active_contract',
        message: 'Necesitas un trastero en uso para crear accesos',
      });
    }
    return scope;
  }

  /**
   * El inquilino se crea un **acceso adicional** (p. ej. para un familiar)
   * desde el portal, hasta el máximo configurado por el tenant
   * (`tenants.extra_access_limit`). Solo PIN (con etiqueta).
   */
  createExtraForCustomer(
    tenantId: string,
    customerId: string,
    input: { label: string; expiresOn?: string | undefined; window?: AccessWindow | undefined },
  ): Promise<PortalAccessCredentialDto> {
    assertRecoveryChargeAllowed('crear un acceso adicional');
    return this.serialized(customerId, () => this.addExtra(tenantId, customerId, input));
  }

  /** Zona horaria del local (para las fechas y horas que elige el inquilino). */
  private async facilityTimezone(tenantId: string, facilityId: string): Promise<string> {
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: facilityId, deletedAt: null },
          select: { timezone: true },
        }),
      tenantId,
    );
    return facility?.timezone ?? 'Europe/Madrid';
  }

  private async addExtra(
    tenantId: string,
    customerId: string,
    input: { label: string; expiresOn?: string | undefined; window?: AccessWindow | undefined },
  ): Promise<PortalAccessCredentialDto> {
    await this.assertNotCutForDebt(tenantId, customerId);
    const limit = await this.prisma.withTenant(
      (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { extraAccessLimit: true } }),
      tenantId,
    );
    const max = limit?.extraAccessLimit ?? 2;
    const used = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.count({
          where: {
            customerId,
            status: { in: ['active', 'suspended'] as AccessCredentialStatus[] },
            metadata: { path: ['source'], equals: 'portal_self_service' },
          },
        }),
      tenantId,
    );
    if (used >= max) {
      throw new ConflictException({
        code: 'extra_access_limit_reached',
        message: `Has alcanzado el máximo de accesos adicionales (${max})`,
      });
    }
    const scope = await this.requireCustomerScope(tenantId, customerId);
    let expiresAt: string | undefined;
    if (input.expiresOn) {
      const tz = await this.facilityTimezone(tenantId, scope.allowedFacilityIds[0]!);
      const end = zonedNextDayStart(input.expiresOn, tz);
      if (!(end.getTime() > Date.now())) {
        throw new BadRequestException({
          code: 'expiry_in_past',
          message: 'La fecha de caducidad no puede haber pasado',
        });
      }
      expiresAt = end.toISOString();
    }
    const created = await this.create({
      tenantId,
      userId: null,
      input: {
        customerId,
        method: 'pin',
        label: input.label.trim() || 'Acceso adicional',
        allowedFacilityIds: scope.allowedFacilityIds,
        allowedUnitIds: scope.allowedUnitIds,
        allowedHours: { windows: input.window ? [input.window] : [] },
        ...(expiresAt ? { expiresAt } : {}),
        bypassCurfew: false,
        metadata: { source: 'portal_self_service' },
      } as CreateCredentialInput,
      meta: {},
    });
    return {
      id: created.id,
      method: 'pin',
      label: created.label,
      status: created.status,
      value: created.revealedSecret,
      expiresAt: created.expiresAt,
      lastUsedAt: null,
      extra: true,
      removable: true,
    };
  }

  /**
   * Pase de visita que crea el propio inquilino (mudanza, un familiar, un
   * transportista): PIN de un solo uso, válido hasta el final del día en la
   * hora del local y solo en ese local. Como mucho `VISITOR_PASSES_PER_DAY`
   * al día.
   */
  async createVisitorPassForCustomer(
    tenantId: string,
    customerId: string,
    args: VisitorPassArgs,
  ): Promise<PortalAccessCredentialDto & { facilityId: string }> {
    // Recuperación: no se crea ninguna credencial (ni PIN) antes de decidirlo.
    assertRecoveryWriteAllowed('crear un pase de visita');
    return this.serialized(customerId, () => this.addVisitorPass(tenantId, customerId, args));
  }

  private async addVisitorPass(
    tenantId: string,
    customerId: string,
    args: VisitorPassArgs,
  ): Promise<PortalAccessCredentialDto & { facilityId: string }> {
    await this.assertNotCutForDebt(tenantId, customerId);
    const all = await this.requireCustomerScope(tenantId, customerId);
    let facilityId = args.facilityId;
    if (facilityId && !all.allowedFacilityIds.includes(facilityId)) {
      throw new BadRequestException({
        code: 'facility_not_allowed',
        message: 'Solo puedes crear pases para un local donde tengas trastero',
      });
    }
    if (!facilityId) {
      if (all.allowedFacilityIds.length > 1) {
        throw new BadRequestException({
          code: 'facility_required',
          message: 'Elige el local de la visita',
        });
      }
      facilityId = all.allowedFacilityIds[0]!;
    }
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: facilityId, deletedAt: null },
          select: { timezone: true },
        }),
      tenantId,
    );
    const tz = facility?.timezone ?? 'Europe/Madrid';
    const today = todayInTimezone(tz).toISOString().slice(0, 10);
    const dayStart = zonedDayStart(today, tz);
    const used = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.count({
          where: {
            customerId,
            createdAt: { gte: dayStart },
            metadata: { path: ['source'], equals: 'portal_visitor' },
          },
        }),
      tenantId,
    );
    if (used >= VISITOR_PASSES_PER_DAY) {
      throw new ConflictException({
        code: 'visitor_pass_limit_reached',
        message: `Puedes crear como mucho ${VISITOR_PASSES_PER_DAY} pases de visita al día`,
      });
    }
    const day = args.date ?? today;
    const last = new Date(`${today}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() + VISITOR_PASS_MAX_DAYS_AHEAD);
    if (day < today || day > last.toISOString().slice(0, 10)) {
      throw new BadRequestException({
        code: 'visit_date_not_allowed',
        message: `El pase puede ser para hoy o para los próximos ${VISITOR_PASS_MAX_DAYS_AHEAD} días`,
      });
    }
    const validFrom = args.from
      ? new Date(zonedWallTimeToIso(day, args.from, tz))
      : day > today
        ? zonedDayStart(day, tz)
        : null;
    const validUntil = args.to
      ? new Date(zonedWallTimeToIso(day, args.to, tz))
      : zonedNextDayStart(day, tz);
    if (!(validUntil.getTime() > Date.now())) {
      throw new BadRequestException({
        code: 'visit_in_past',
        message: 'Esa hora ya ha pasado',
      });
    }
    const scope = await this.requireCustomerScope(tenantId, customerId, facilityId);
    const created = await this.create({
      ...(validFrom ? { validFrom } : {}),
      tenantId,
      userId: null,
      input: {
        customerId,
        method: 'pin',
        label: `Visita: ${args.label.trim()}`.slice(0, 120),
        allowedFacilityIds: scope.allowedFacilityIds,
        allowedUnitIds: scope.allowedUnitIds,
        allowedHours: { windows: [] },
        bypassCurfew: false,
        maxUses: 1,
        expiresAt: validUntil.toISOString(),
        metadata: {
          source: 'portal_visitor',
          facilityId,
          ...(args.authorizedPersonId ? { authorizedPersonId: args.authorizedPersonId } : {}),
        },
      } as CreateCredentialInput,
      meta: {},
    });
    return {
      id: created.id,
      method: 'pin',
      label: created.label,
      status: created.status,
      value: created.revealedSecret,
      expiresAt: created.expiresAt,
      lastUsedAt: null,
      removable: true,
      facilityId,
    };
  }

  /**
   * Pase nocturno: PIN de **un solo uso** que **salta el toque de queda** y
   * caduca a la mañana siguiente (08:00 Europe/Madrid). El cobro lo orquesta
   * quien llama (NightPassService) — esto solo emite el código.
   */
  /**
   * Pase nocturno: con `facilityId` el PIN solo abre ese local (y los trasteros
   * del inquilino en él); sin él, todos sus locales con contrato vivo.
   */
  async createNightPassForCustomer(
    tenantId: string,
    customerId: string,
    facilityId?: string,
  ): Promise<PortalAccessCredentialDto> {
    assertRecoveryChargeAllowed('emitir un pase nocturno');
    await this.assertNotCutForDebt(tenantId, customerId);
    const scope = await this.requireCustomerScope(tenantId, customerId, facilityId);
    const passFacilityId = facilityId ?? (scope.allowedFacilityIds[0] as string);
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: passFacilityId },
          select: {
            timezone: true,
            accessCurfewEnabled: true,
            accessCurfewStart: true,
            accessCurfewEnd: true,
          },
        }),
      tenantId,
    );
    const timezone = facility?.timezone ?? 'Europe/Madrid';
    const expiresAt =
      facility?.accessCurfewEnabled && facility.accessCurfewStart && facility.accessCurfewEnd
        ? nightPassExpiry(timezone, {
            start: facility.accessCurfewStart,
            end: facility.accessCurfewEnd,
          }).toISOString()
        : nextMorningIso(timezone);
    const created = await this.create({
      tenantId,
      userId: null,
      input: {
        customerId,
        method: 'pin',
        label: 'Pase nocturno',
        allowedFacilityIds: scope.allowedFacilityIds,
        allowedUnitIds: scope.allowedUnitIds,
        allowedHours: { windows: [] },
        bypassCurfew: true,
        maxUses: 1,
        expiresAt,
        metadata: { source: 'night_pass', ...(facilityId ? { facilityId } : {}) },
      } as CreateCredentialInput,
      meta: {},
    });
    return {
      id: created.id,
      method: 'pin',
      label: created.label,
      status: created.status,
      value: created.revealedSecret,
      expiresAt: created.expiresAt,
      lastUsedAt: null,
    };
  }

  /**
   * PIN de un solo uso para alguien que viene en nombre del inquilino (mudanza,
   * familiar), válido hasta el final del día en la hora del local y solo en él.
   */
  async createVisitorPin(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    facilityId: string;
    label?: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<VisitorPinDto> {
    assertRecoveryWriteAllowed('crear un PIN de visita');
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: args.facilityId, deletedAt: null },
          select: { id: true, timezone: true },
        }),
      args.tenantId,
    );
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
    const today = todayInTimezone(facility.timezone).toISOString().slice(0, 10);
    const expiresAt = zonedNextDayStart(today, facility.timezone).toISOString();
    const scope = await this.customerScope(args.tenantId, args.customerId, args.facilityId);
    const customerCutForDebt = await this.isCutForDebt(args.tenantId, args.customerId);
    const created = await this.create({
      tenantId: args.tenantId,
      userId: args.userId,
      facilityScope: args.facilityScope ?? null,
      input: {
        customerId: args.customerId,
        method: 'pin',
        label: args.label?.trim() || 'Visita',
        allowedFacilityIds: scope.allowedFacilityIds.length
          ? scope.allowedFacilityIds
          : [args.facilityId],
        allowedUnitIds: scope.allowedUnitIds,
        allowedHours: { windows: [] },
        bypassCurfew: false,
        maxUses: 1,
        expiresAt,
        metadata: { source: 'visitor', facilityId: args.facilityId },
      } as CreateCredentialInput,
      meta: args.meta,
    });
    return {
      credentialId: created.id,
      pin: created.revealedSecret ?? '',
      expiresAt,
      customerCutForDebt,
    };
  }

  private async findOrThrow(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<CredentialWithCustomer> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findFirst({
          where: { id },
          include: CUSTOMER_SELECT,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'credential_not_found',
        message: 'Credencial no encontrada',
      });
    }
    if (row.customerId) {
      await this.assertCustomerInScope(tenantId, row.customerId, facilityScope);
    } else {
      for (const id of row.allowedFacilityIds) assertFacilityAllowed(facilityScope, id);
    }
    return row as CredentialWithCustomer;
  }

  /**
   * Rehace el alcance de las credenciales del inquilino con sus contratos vivos
   * (tras un traslado de trastero). Solo toca las que ya estaban acotadas a sus
   * trasteros o locales (las emitidas solas al firmar/pagar); una sin alcance
   * (abre todo) se queda como está. Un pase de un local sigue siendo de ese
   * local, y se revoca si ya no tiene trastero en él.
   */
  async rescopeForCustomer(tenantId: string, customerId: string): Promise<number> {
    const scope = await this.customerScope(tenantId, customerId);
    if (scope.allowedFacilityIds.length === 0) return 0;
    const creds = await this.scopedCredentials(tenantId, customerId);
    let changed = 0;
    for (const c of creds) {
      let target = scope;
      const source = sourceOf(c.metadata);
      if (source === 'night_pass' || source === 'portal_visitor' || source === 'visitor') {
        const facilityId = metadataFacility(c.metadata);
        // Un pase nocturno sin local elegido ya abría todos los suyos.
        if (!facilityId) continue;
        target = await this.customerScope(tenantId, customerId, facilityId);
        if (target.allowedFacilityIds.length === 0) {
          await this.revoke({ tenantId, userId: null, id: c.id, meta: {} });
          changed += 1;
          continue;
        }
      }
      const done = await this.setScope(tenantId, c, {
        allowedFacilityIds: target.allowedFacilityIds,
        // Una credencial de local (sin trasteros) sigue siéndolo.
        allowedUnitIds: c.allowedUnitIds.length > 0 ? target.allowedUnitIds : [],
      });
      if (done) changed += 1;
    }
    return changed;
  }

  /**
   * Terminó un contrato y le quedan otros: sus códigos dejan de abrir ese
   * trastero y, si no le queda nada en el local, también las puertas del local.
   * Lo que se le dio a mano en otros sitios se respeta.
   */
  async removeUnitFromScope(
    tenantId: string,
    customerId: string,
    unit: { id: string; facilityId: string },
  ): Promise<number> {
    const own = await this.customerScope(tenantId, customerId);
    if (own.allowedUnitIds.includes(unit.id)) return 0;
    const facilityStillUsed = own.allowedFacilityIds.includes(unit.facilityId);
    const creds = await this.scopedCredentials(tenantId, customerId);
    let changed = 0;
    for (const c of creds) {
      const allowedUnitIds = c.allowedUnitIds.filter((id) => id !== unit.id);
      let allowedFacilityIds = facilityStillUsed
        ? c.allowedFacilityIds
        : c.allowedFacilityIds.filter((id) => id !== unit.facilityId);
      // Sin locales pero con trasteros: los locales son los de esos trasteros
      // (una lista vacía abriría las puertas de todos).
      if (c.allowedFacilityIds.length > 0 && allowedFacilityIds.length === 0) {
        const units = allowedUnitIds.length
          ? await this.prisma.withTenant(
              (tx) =>
                tx.unit.findMany({
                  where: { id: { in: allowedUnitIds } },
                  select: { facilityId: true },
                }),
              tenantId,
            )
          : [];
        allowedFacilityIds = [...new Set(units.map((u) => u.facilityId))];
      }
      if (allowedFacilityIds.length === 0 && allowedUnitIds.length === 0) {
        await this.revoke({ tenantId, userId: null, id: c.id, meta: {} });
        changed += 1;
        continue;
      }
      if (await this.setScope(tenantId, c, { allowedFacilityIds, allowedUnitIds })) changed += 1;
    }
    return changed;
  }

  /**
   * Un contrato nuevo de quien ya tiene acceso: los códigos que abrían todo lo
   * suyo abren también el trastero nuevo. No toca pases ni accesos recortados
   * a mano.
   */
  async extendScopeForContract(
    tenantId: string,
    customerId: string,
    contractId: string,
  ): Promise<number> {
    const contracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.findMany({
          where: {
            customerId,
            status: { in: ['active', 'ending'] },
            deletedAt: null,
            ...STARTED_CONTRACT_WHERE,
          },
          select: { id: true, unitId: true, unit: { select: { facilityId: true } } },
        }),
      tenantId,
    );
    const added = contracts.find((c) => c.id === contractId);
    if (!added) return 0;
    const others = contracts.filter((c) => c.id !== contractId);
    let changed = 0;
    for (const c of await this.scopedCredentials(tenantId, customerId)) {
      if (c.maxUses != null) continue;
      const source = sourceOf(c.metadata);
      if (source === 'visitor' || source === 'portal_visitor' || source === 'night_pass') continue;
      const byUnit = c.allowedUnitIds.length > 0;
      const coversAll = others.every((o) =>
        byUnit
          ? c.allowedUnitIds.includes(o.unitId) || o.unitId === added.unitId
          : c.allowedFacilityIds.includes(o.unit.facilityId),
      );
      if (!coversAll) continue;
      const done = await this.setScope(tenantId, c, {
        allowedFacilityIds: [...new Set([...c.allowedFacilityIds, added.unit.facilityId])],
        allowedUnitIds: byUnit ? [...new Set([...c.allowedUnitIds, added.unitId])] : [],
      });
      if (done) changed += 1;
    }
    return changed;
  }

  /** Las credenciales vivas del inquilino que están acotadas a algo. */
  private async scopedCredentials(tenantId: string, customerId: string) {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findMany({
          where: { customerId, status: { in: ['active', 'suspended', 'pending'] } },
          select: {
            id: true,
            maxUses: true,
            allowedFacilityIds: true,
            allowedUnitIds: true,
            metadata: true,
          },
        }),
      tenantId,
    );
    return rows.filter((c) => c.allowedFacilityIds.length > 0 || c.allowedUnitIds.length > 0);
  }

  private async setScope(
    tenantId: string,
    c: { id: string; allowedFacilityIds: string[]; allowedUnitIds: string[] },
    next: { allowedFacilityIds: string[]; allowedUnitIds: string[] },
  ): Promise<boolean> {
    const same = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join();
    if (
      same(c.allowedFacilityIds, next.allowedFacilityIds) &&
      same(c.allowedUnitIds, next.allowedUnitIds)
    ) {
      return false;
    }
    await this.prisma.withTenant(
      (tx) => tx.accessCredential.update({ where: { id: c.id }, data: next }),
      tenantId,
    );
    this.gateways.wake(tenantId);
    return true;
  }

  /**
   * ¿El staff (con `facilityScope`) puede gestionar credenciales de este
   * cliente? Una credencial no tiene un `facilityId` propio (puede abarcar
   * varios locales vía `allowedFacilityIds`, que además suele venir VACÍO =
   * sin restricción física, ver `checkFacility` en access-verify) → el scope
   * se resuelve por los locales de los CONTRATOS del cliente, el mismo
   * criterio que ya usa `customerScope` al emitir credenciales automáticas.
   */
  private async assertCustomerInScope(
    tenantId: string,
    customerId: string,
    facilityScope: string[] | null | undefined,
  ): Promise<void> {
    if (!facilityScope) return;
    const contract = await this.prisma.withTenant(
      (tx) =>
        tx.contract.findFirst({
          where: { customerId, unit: { facilityId: { in: facilityScope } } },
          select: { id: true },
        }),
      tenantId,
    );
    if (!contract) {
      throw new ForbiddenException({
        code: 'facility_not_in_scope',
        message: 'No tienes acceso a ese local',
      });
    }
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string | null; meta: RequestMeta },
    entityId: string,
  ): Promise<void> {
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action,
      entityType: 'AccessCredential',
      entityId,
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  private toDto(c: CredentialWithCustomer): AccessCredentialDto {
    return {
      id: c.id,
      customerId: c.customerId,
      customerName: c.holderName ?? customerDisplay(c.customer),
      holderKind: c.holderKind,
      validFrom: c.validFrom?.toISOString() ?? null,
      method: c.method as AccessMethodValue,
      // Lo caducado se enseña como tal aunque el repaso aún no haya pasado.
      status: (c.status === 'active' && c.expiresAt && c.expiresAt <= new Date()
        ? 'expired'
        : c.status) as AccessCredentialStatusValue,
      label: c.label,
      // En un PIN, dos cifras bastan para reconocerlo y no ayudan a adivinarlo.
      secretPreview:
        c.method === 'pin' && c.secretPreview
          ? `••••${c.secretPreview.slice(-2)}`
          : c.secretPreview,
      rfidUid: c.rfidUid,
      allowedFacilityIds: c.allowedFacilityIds,
      allowedUnitIds: c.allowedUnitIds,
      allowedHours: { windows: accessWindowsFrom(c.allowedHours) },
      bypassCurfew: c.bypassCurfew,
      maxUses: c.maxUses,
      usesCount: c.usesCount,
      suspendReason: c.suspendReason,
      expiresAt: c.expiresAt?.toISOString() ?? null,
      activatedAt: c.activatedAt?.toISOString() ?? null,
      suspendedAt: c.suspendedAt?.toISOString() ?? null,
      revokedAt: c.revokedAt?.toISOString() ?? null,
      lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
      contractId: c.contractId,
      metadata: (c.metadata ?? {}) as Record<string, unknown>,
      createdAt: c.createdAt.toISOString(),
    };
  }
}
