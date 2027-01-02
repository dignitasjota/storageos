import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';

import { ACCESS_CUT_APPLIED_WHERE } from '../../common/access-cut';
import { cronProblem } from '../../common/cron-run-context';
import { CryptoService } from '../../common/crypto/crypto.service';
import { todayInTimezone, zonedDayStart } from '../../common/format';
import { tenantPortalLoginUrl } from '../../common/portal-url';
import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import { PAYABLE_INVOICE_WHERE } from '../../common/sepa-remittance-guard';
import { tenantHasFeature } from '../../common/tenant-features';
import {
  type ContractPreOpeningStartedPayload,
  ContractUnitChangedPayload,
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type InvoiceVoidedPayload,
  type KeypadNumberChangedPayload,
} from '../automations/domain-events';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import { AccessCredentialsService } from './access-credentials.service';
import { GatewaySignalService } from './gateway/gateway-signal.service';
import { KeypadNumbersService } from './gateway/keypad-numbers.service';

import type { Env } from '../../config/env.schema';

/** Qué ha hecho el corte por impago de una factura. */
export type AccessCutOutcome =
  | { applied: true; suspended: number }
  | { applied: false; skipped: string };

/**
 * Fase 8D: integraciones del modulo de accesos con el dominio.
 *
 *   - `contract.signed` -> emitir PIN para el inquilino y enviar email
 *     usando la plantilla `access_credential_issued_email`.
 *   - `invoice.overdue / dunning access_block` -> suspender credenciales
 *     del customer (entry point lo invoca DunningService).
 *   - `invoice.paid` -> reanudar credenciales suspendidas por dunning.
 */
/** Lo que se teclea: el PIN o, en las puertas con gateway, `número#PIN#`. */
function typedCode(pin: string, keypad: { number: number }[] | undefined): string {
  const first = keypad?.[0];
  return first ? `${first.number}#${pin}#` : pin;
}

export interface ReplacedCodes {
  changed: number;
  emailed: number;
  /** Con código nuevo pero sin correo: hay que dárselo a mano. */
  manual: string[];
  failed: number;
}

/** Margen para que el oyente normal haga su trabajo antes que el repaso. */
const RECONCILE_AFTER_MS = 15 * 60_000;
const RECONCILE_PAID_WINDOW_MS = 7 * 86_400_000;

@Injectable()
export class AccessIntegrationsService {
  private readonly logger = new Logger(AccessIntegrationsService.name);

  constructor(
    private readonly credentials: AccessCredentialsService,
    private readonly communications: CommunicationsService,
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
    private readonly crypto: CryptoService,
    private readonly keypad: KeypadNumbersService,
    private readonly events: EventEmitter2,
    private readonly signal: GatewaySignalService,
  ) {}

  /**
   * Emite un PIN para el inquilino y le manda el email con el código. Lo usan
   * tanto el alta por firma de contrato como la auto-emisión al primer pago.
   */
  private async issueCredential(args: {
    tenantId: string;
    customerId: string;
    source: string;
    label: string | null;
    recipientEmail: string | null;
    scope: {
      customer?: Record<string, unknown>;
      unit?: Record<string, unknown>;
      facility?: Record<string, unknown>;
      tenant?: Record<string, unknown>;
    };
    entityId?: string;
  }): Promise<void> {
    // Scope de la credencial = los locales y trasteros de los contratos VIVOS
    // del inquilino (sin esto un PIN abría CUALQUIER cerradura del tenant). Si
    // no tiene ningún contrato vivo NO se emite: un scope vacío significaría
    // «sin restricción», y un ex-inquilino que paga una deuda antigua recibiría
    // un PIN que abre todas las puertas.
    const { facilityIds, unitIds, unitCode, facilityName, validFrom } =
      await this.resolveCustomerScope(args.tenantId, args.customerId);
    if (facilityIds.length === 0) {
      this.logger.warn(
        `${args.source}: el inquilino ${args.customerId} no tiene contratos vivos; no se emite acceso (tenant=${args.tenantId})`,
      );
      return;
    }
    // Sin control de accesos en el plan ni puertas en marcha, el PIN no abriría nada.
    if (!(await this.usesAccess(args.tenantId))) return;
    // Con el acceso cortado por impago, el nuevo nace cortado (vuelve al pagar).
    const cut = await this.credentials.isCutForDebt(args.tenantId, args.customerId);
    const created = await this.credentials.create({
      tenantId: args.tenantId,
      userId: null,
      input: {
        customerId: args.customerId,
        method: 'pin',
        label: args.label,
        allowedFacilityIds: facilityIds,
        allowedUnitIds: unitIds,
        allowedHours: { windows: [] },
        bypassCurfew: false,
        metadata: { source: args.source, entityId: args.entityId },
      } as Parameters<AccessCredentialsService['create']>[0]['input'],
      validFrom,
      meta: {},
    });
    if (cut) {
      await this.credentials.suspend({
        tenantId: args.tenantId,
        userId: null,
        id: created.id,
        input: { reason: `dunning:${args.source}` },
        meta: {},
      });
      return;
    }
    if (!args.recipientEmail || !created.revealedSecret) {
      this.logger.warn(
        `${args.source}: credencial creada pero no se envia email (sin recipient o sin secret) tenant=${args.tenantId}`,
      );
      return;
    }
    const tenant = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { name: true, slug: true, customDomain: true, customDomainVerifiedAt: true },
    });
    await this.communications.enqueue({
      tenantId: args.tenantId,
      channel: 'email',
      recipient: args.recipientEmail,
      templateCode: 'access_credential_issued_email',
      variables: {
        customer: args.scope.customer ?? {},
        // En las puertas con gateway se teclea el número de usuario delante del PIN.
        credential: { secret: typedCode(created.revealedSecret, created.keypad) },
        // Los eventos no siempre traen trastero/local/tenant (el del primer
        // pago no los trae): se completan con el contrato vivo y el tenant.
        unit: args.scope.unit?.code ? args.scope.unit : { code: unitCode ?? '' },
        facility: args.scope.facility?.name ? args.scope.facility : { name: facilityName ?? '' },
        tenant: { name: tenant?.name ?? '' },
        // El área de clientes muestra siempre el PIN y el QR.
        portal: {
          url: tenant
            ? tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant)
            : '',
        },
      },
      // El correo lleva el PIN, pero el historial guarda «••••».
      secretVariables: ['credential.secret'],
      customerId: args.customerId,
      // El PIN se emite al firmar (entityId = contrato) o al pagar la 1ª factura
      // (entityId = factura): se enlaza el recurso que lo originó.
      ...(args.source === 'contract_signed' ? { contractId: args.entityId } : {}),
      ...(args.source === 'invoice_paid' ? { invoiceId: args.entityId } : {}),
      source: `access.${args.source}`,
    });
    this.logger.log(
      `${args.source}: credencial PIN emitida + email encolado tenant=${args.tenantId} customer=${args.customerId}`,
    );
  }

  /** Con la función o, si la perdió, con alguna puerta que aún esté activa. */
  private async usesAccess(tenantId: string): Promise<boolean> {
    if (await tenantHasFeature(this.admin, tenantId, 'access_control')) return true;
    return (await this.admin.accessDevice.count({ where: { tenantId, isActive: true } })) > 0;
  }

  /**
   * Locales (facilities) y trasteros (units) de los contratos `active`/`ending`
   * del inquilino — el alcance físico al que su credencial debe dar acceso.
   */
  private async resolveCustomerScope(
    tenantId: string,
    customerId: string,
  ): Promise<{
    facilityIds: string[];
    unitIds: string[];
    unitCode: string | null;
    facilityName: string | null;
    /** Si todos sus contratos empiezan más adelante, desde cuándo vale el acceso. */
    validFrom: Date | null;
  }> {
    const contracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.findMany({
          where: {
            customerId,
            status: { in: ['active', 'ending'] },
            ...STARTED_CONTRACT_WHERE,
            deletedAt: null,
          },
          orderBy: { startDate: 'desc' },
          select: {
            unitId: true,
            startDate: true,
            unit: {
              select: {
                code: true,
                facilityId: true,
                facility: { select: { name: true, timezone: true } },
              },
            },
          },
        }),
      tenantId,
    );
    // Firmado con entrada futura: el acceso empieza ese día, no al firmar.
    const earliest = contracts[contracts.length - 1];
    const tz = earliest?.unit.facility.timezone ?? 'Europe/Madrid';
    const validFrom =
      earliest && earliest.startDate > todayInTimezone(tz)
        ? zonedDayStart(earliest.startDate.toISOString().slice(0, 10), tz)
        : null;
    const facilityIds = [
      ...new Set(contracts.map((c) => c.unit?.facilityId).filter((x): x is string => !!x)),
    ];
    const unitIds = [...new Set(contracts.map((c) => c.unitId).filter((x): x is string => !!x))];
    const latest = contracts[0]?.unit;
    return {
      facilityIds,
      unitIds,
      unitCode: latest?.code ?? null,
      facilityName: latest?.facility?.name ?? null,
      validFrom,
    };
  }

  /**
   * ¿Tiene el inquilino ya un acceso propio (de cualquier tipo) que no esté
   * revocado ni caducado? Cuenta también los suspendidos (el staff pudo
   * cortarlo por seguridad) y las tarjetas/caras; excluye los pases de un
   * solo uso (pase nocturno).
   */
  private async hasOwnCredential(tenantId: string, customerId: string): Promise<boolean> {
    const count = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.count({
          where: {
            customerId,
            status: { in: ['pending', 'active', 'suspended'] },
            maxUses: null,
          },
        }),
      tenantId,
    );
    return count > 0;
  }

  @OnEvent(DOMAIN_EVENTS.contract_signed, { async: true, promisify: true })
  async onContractSigned(payload: DomainEventPayload): Promise<void> {
    if (!payload.customerId) return;
    const scope = (payload.scope ?? {}) as {
      customer?: { firstName?: string };
      contract?: { number?: string };
      unit?: { code?: string };
      facility?: { name?: string };
      tenant?: { name?: string };
      deferAccess?: boolean;
    };
    // Reserva online con pago obligatorio: el acceso NO se emite al firmar; se
    // emite al pagar la 1ª factura (listener invoice_paid → issueCredential).
    if (scope.deferAccess) {
      this.logger.log(
        `contract.signed: emisión de acceso diferida al primer pago tenant=${payload.tenantId} customer=${payload.customerId}`,
      );
      return;
    }
    try {
      // Los códigos que ya tenía abren también el trastero nuevo.
      await this.credentials.extendScopeForContract(
        payload.tenantId,
        payload.customerId,
        payload.entityId,
      );
      await this.issueCredential({
        tenantId: payload.tenantId,
        customerId: payload.customerId,
        source: 'contract_signed',
        label: scope.contract?.number ? `Contrato ${scope.contract.number}` : null,
        recipientEmail: payload.recipientEmail ?? null,
        scope: scope as Parameters<typeof this.issueCredential>[0]['scope'],
        entityId: payload.entityId,
      });
    } catch (err) {
      this.logger.error(
        `contract.signed: fallo en integracion access tenant=${payload.tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Cola por inquilino (en este proceso): los avisos se atienden de uno en uno. */
  private readonly queues = new Map<string, Promise<void>>();

  private async serialized(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    try {
      await next;
    } finally {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }

  /**
   * Factura y justificante de fianza que se cobran juntos (reserva online):
   * el acceso no se emite hasta que estén pagados los dos.
   */
  private async bundleSettled(tenantId: string, invoiceId: string): Promise<boolean> {
    const doc = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id: invoiceId },
          select: { id: true, bundledWithInvoiceId: true },
        }),
      tenantId,
    );
    if (!doc) return true;
    const rootId = doc.bundledWithInvoiceId ?? doc.id;
    const unpaid = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.count({
          where: {
            AND: [
              { OR: [{ id: rootId }, { bundledWithInvoiceId: rootId }] },
              PAYABLE_INVOICE_WHERE,
            ],
            deletedAt: null,
          },
        }),
      tenantId,
    );
    return unpaid === 0;
  }

  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(payload: DomainEventPayload): Promise<void> {
    if (!payload.customerId) return;
    const customerId = payload.customerId;
    try {
      // 1. Devuelve el acceso cortado por impago, si ya no queda deuda por él.
      await this.restoreIfDebtCleared(payload.tenantId, customerId);
      // 2. Auto-emisión al primer pago: solo si el inquilino aún no tiene
      //    NINGÚN acceso propio (p. ej. reserva online «pago primero»). Un
      //    acceso suspendido por el staff, una tarjeta o una cara cuentan: no se
      //    le da un PIN nuevo en cada factura pagada. Sin contratos vivos
      //    tampoco se emite (lo comprueba issueCredential).
      // Serializado por inquilino: dos «pagada» casi a la vez (factura y su
      // justificante de fianza cobrados juntos) no emiten dos accesos.
      await this.serialized(customerId, async () => {
        if (!(await this.bundleSettled(payload.tenantId, payload.entityId))) return;
        if (await this.hasOwnCredential(payload.tenantId, customerId)) {
          // Ya tenía acceso: el primer pago de otro trastero lo amplía.
          await this.extendOnFirstPayment(payload.tenantId, customerId, payload.entityId);
        } else {
          const customer = await this.prisma.withTenant(
            (tx) =>
              tx.customer.findFirst({
                where: { id: customerId, tenantId: payload.tenantId, deletedAt: null },
                select: { email: true, firstName: true, lastName: true, companyName: true },
              }),
            payload.tenantId,
          );
          if (customer) {
            await this.issueCredential({
              tenantId: payload.tenantId,
              customerId,
              source: 'invoice_paid',
              label: 'Acceso',
              recipientEmail: customer.email ?? null,
              scope: { customer: { firstName: customer.firstName ?? '' } },
            });
          }
        }
      });
      this.logger.log(
        `invoice.paid: credenciales reactivadas/emitidas (si procede) tenant=${payload.tenantId} customer=${customerId}`,
      );
    } catch (err) {
      this.logger.warn(
        `invoice.paid resume fallo tenant=${payload.tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Solo con el primer pago de un contrato: las cuotas siguientes no rehacen un
   * alcance que el equipo haya recortado.
   */
  private async extendOnFirstPayment(
    tenantId: string,
    customerId: string,
    invoiceId: string,
  ): Promise<void> {
    const contractId = await this.prisma.withTenant(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId },
        select: { contractId: true },
      });
      if (!invoice?.contractId) return null;
      const paid = await tx.invoice.count({
        where: { contractId: invoice.contractId, kind: 'invoice', status: 'paid' },
      });
      return paid <= 1 ? invoice.contractId : null;
    }, tenantId);
    if (contractId) {
      await this.credentials.extendScopeForContract(tenantId, customerId, contractId);
    }
  }

  /** Retira los accesos de los usuarios del equipo desactivados. */
  async revokeForInactiveUsers(tenantId?: string): Promise<number> {
    const owned = await this.admin.accessCredential.findMany({
      where: {
        ...(tenantId ? { tenantId } : {}),
        userId: { not: null },
        status: { in: ['pending', 'active', 'suspended'] },
      },
      select: { id: true, tenantId: true, userId: true },
    });
    if (owned.length === 0) return 0;
    const inactive = new Set(
      (
        await this.admin.user.findMany({
          where: { id: { in: owned.map((c) => c.userId!) }, isActive: false },
          select: { id: true },
        })
      ).map((u) => u.id),
    );
    let revoked = 0;
    for (const c of owned.filter((o) => inactive.has(o.userId!))) {
      try {
        await this.credentials.revoke({
          tenantId: c.tenantId,
          userId: null,
          id: c.id,
          meta: {},
        });
        revoked += 1;
      } catch (err) {
        cronProblem(this.logger, `acceso de un usuario desactivado ${c.id}: ${String(err)}`);
      }
    }
    return revoked;
  }

  @OnEvent(DOMAIN_EVENTS.user_deactivated, { async: true, promisify: true })
  async onUserDeactivated(payload: { tenantId: string }): Promise<void> {
    await this.revokeForInactiveUsers(payload.tenantId);
  }

  /**
   * Equipo perdido: los PIN que guardaba dejan de valer. Cambia los del local y
   * manda el nuevo a cada inquilino; devuelve a quién hay que avisar a mano.
   */
  async replaceFacilityCodes(tenantId: string, facilityId: string): Promise<ReplacedCodes> {
    const credentials = await this.admin.accessCredential.findMany({
      where: {
        tenantId,
        method: 'pin',
        status: { in: ['pending', 'active', 'suspended'] },
        AND: [
          {
            OR: [
              { allowedFacilityIds: { isEmpty: true } },
              { allowedFacilityIds: { has: facilityId } },
            ],
          },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        ],
      },
      select: { id: true, customerId: true, holderName: true, status: true },
    });
    const tenant = await this.admin.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true, slug: true, customDomain: true, customDomainVerifiedAt: true },
    });
    const facility = await this.admin.facility.findFirstOrThrow({
      where: { id: facilityId, tenantId },
      select: { name: true },
    });
    const result: ReplacedCodes = { changed: 0, emailed: 0, manual: [], failed: 0 };
    for (const c of credentials) {
      try {
        const rotated = await this.credentials.rotate({
          tenantId,
          userId: null,
          id: c.id,
          input: {},
          meta: {},
          fromCession: true,
        });
        result.changed += 1;
        // Uno suspendido no abre: se le dará el código cuando vuelva a valer.
        if (c.status !== 'active') continue;
        const customer = c.customerId
          ? await this.admin.customer.findFirst({
              where: { id: c.customerId, tenantId, deletedAt: null },
              select: { email: true, firstName: true, companyName: true },
            })
          : null;
        if (!customer?.email || !rotated.revealedSecret) {
          result.manual.push(c.holderName ?? customer?.companyName ?? customer?.firstName ?? c.id);
          continue;
        }
        const scope = await this.resolveCustomerScope(tenantId, c.customerId!);
        await this.communications.enqueue({
          tenantId,
          channel: 'email',
          recipient: customer.email,
          templateCode: 'access_credential_issued_email',
          variables: {
            customer: { firstName: customer.firstName ?? '' },
            credential: { secret: typedCode(rotated.revealedSecret, rotated.keypad) },
            unit: { code: scope.unitCode ?? '' },
            facility: { name: facility.name },
            tenant: { name: tenant.name },
            portal: {
              url: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
            },
          },
          secretVariables: ['credential.secret'],
          customerId: c.customerId!,
          source: 'access.code_replaced',
        });
        result.emailed += 1;
      } catch (err) {
        result.failed += 1;
        this.logger.warn(`código sin cambiar ${c.id}: ${(err as Error).message}`);
      }
    }
    return result;
  }

  /**
   * Repaso por estado de lo que cuelga de un evento en memoria: si el proceso se
   * reinició o el oyente falló, nada más lo vuelve a intentar.
   */
  async reconcile(now = new Date()): Promise<{ restored: number; issued: number; moved: number }> {
    const since = (ms: number) => new Date(now.getTime() - ms);
    const settled = since(RECONCILE_AFTER_MS);
    const result = { restored: 0, issued: 0, moved: 0 };
    await this.revokeForInactiveUsers();

    // 1. Sin acceso por un impago que ya está pagado.
    const cut = await this.admin.accessCredential.findMany({
      where: { status: 'suspended', suspendReason: { startsWith: 'dunning:' } },
      select: { tenantId: true, customerId: true },
      distinct: ['customerId'],
    });
    for (const c of cut) {
      if (!c.customerId) continue;
      try {
        await this.restoreIfDebtCleared(c.tenantId, c.customerId);
        result.restored += 1;
      } catch (err) {
        cronProblem(this.logger, `acceso por devolver ${c.customerId}: ${(err as Error).message}`);
      }
    }

    // 2. Ha pagado y nunca ha tenido un acceso (ni siquiera revocado: ese se quitó
    //    a propósito). Solo pagos recientes: no se reparten códigos a lo antiguo.
    const paid = await this.admin.invoice.findMany({
      where: {
        status: 'paid',
        deletedAt: null,
        paidAt: { gte: since(RECONCILE_PAID_WINDOW_MS), lt: settled },
        contract: {
          status: { in: ['active', 'ending'] },
          deletedAt: null,
          ...STARTED_CONTRACT_WHERE,
        },
        customer: { deletedAt: null, credentials: { none: {} } },
      },
      select: { id: true, tenantId: true, customerId: true },
      orderBy: { paidAt: 'asc' },
      take: 500,
    });
    for (const inv of paid) {
      await this.onInvoicePaid({
        tenantId: inv.tenantId,
        entityType: 'invoice',
        entityId: inv.id,
        customerId: inv.customerId,
        recipientEmail: null,
        scope: {},
      });
      result.issued += 1;
    }

    // 3. Traslados recientes: el acceso tiene que abrir el trastero nuevo. Cada
    //    uno se mira en una sola pasada, para no deshacer un ajuste posterior.
    const moves = await this.admin.contractEvent.findMany({
      where: {
        eventType: 'unit_changed',
        occurredAt: { gte: since(2 * RECONCILE_AFTER_MS), lt: settled },
      },
      select: { tenantId: true, contract: { select: { customerId: true } } },
    });
    for (const m of moves) {
      try {
        result.moved += await this.credentials.rescopeForCustomer(
          m.tenantId,
          m.contract.customerId,
        );
      } catch (err) {
        cronProblem(this.logger, `acceso tras traslado: ${(err as Error).message}`);
      }
    }
    return result;
  }

  /** Anulada o sustituida: esa factura ya no se debe. */
  @OnEvent(DOMAIN_EVENTS.invoice_voided, { async: true, promisify: true })
  async onInvoiceVoided(payload: InvoiceVoidedPayload): Promise<void> {
    try {
      const invoice = await this.admin.invoice.findFirst({
        where: { id: payload.invoiceId, tenantId: payload.tenantId },
        select: { customerId: true },
      });
      if (invoice?.customerId) {
        await this.restoreIfDebtCleared(payload.tenantId, invoice.customerId);
      }
    } catch (err) {
      this.logger.warn(
        `invoice.voided tenant=${payload.tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Reactiva SOLO las credenciales suspendidas por impago (no las que el staff
   * suspendió por seguridad), y solo si ya no queda ninguna otra factura sin
   * pagar por la que se le cortó el acceso. Idempotente.
   */
  private async restoreIfDebtCleared(tenantId: string, customerId: string): Promise<void> {
    const stillBlocked = await this.prisma.withTenant(
      (tx) =>
        tx.dunningAction.count({
          where: {
            ...ACCESS_CUT_APPLIED_WHERE,
            invoice: { customerId, status: { in: ['issued', 'overdue'] }, deletedAt: null },
          },
        }),
      tenantId,
    );
    if (stillBlocked > 0) return;
    // Sin contratos vivos no se reactiva nada: quien paga una deuda antigua ya
    // no tiene trastero (el repaso periódico le retira lo que quede).
    const liveContracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.count({
          where: {
            customerId,
            status: { in: ['active', 'ending'] },
            ...STARTED_CONTRACT_WHERE,
            deletedAt: null,
          },
        }),
      tenantId,
    );
    if (liveContracts === 0) return;
    await this.credentials.resume({
      tenantId,
      userId: null,
      customerId,
      onlyIfReasonStartsWith: 'dunning:',
      meta: {},
    });
  }

  /**
   * La factura pudo cobrarse mientras se cortaba: su aviso de pago llegó antes
   * de que constara el corte. Se mira otra vez con el corte ya apuntado.
   */
  async restoreIfPaidMeanwhile(tenantId: string, customerId: string): Promise<void> {
    try {
      await this.restoreIfDebtCleared(tenantId, customerId);
    } catch (err) {
      // El repaso periódico lo vuelve a intentar.
      this.logger.warn(`acceso sin devolver a ${customerId}: ${(err as Error).message}`);
    }
  }

  /**
   * Llamado desde `DunningService.executeAction` cuando el `action_type`
   * es `access_block`. No usa EventEmitter porque el dunning quiere saber
   * si el corte se aplicó antes de marcar la acción como ejecutada. Si falla,
   * lanza: la acción sigue programada y se reintenta.
   */
  async suspendForDunning(args: {
    tenantId: string;
    customerId: string;
    invoiceId: string;
  }): Promise<AccessCutOutcome> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { accessCutMode: true },
    });
    if (tenant?.accessCutMode === 'none') return { applied: false, skipped: 'mode_none' };
    const reason = `dunning:invoice-${args.invoiceId}`;
    const suspended =
      tenant?.accessCutMode === 'extras'
        ? await this.credentials.suspendExtras(args.tenantId, args.customerId, reason)
        : (
            await this.credentials.suspend({
              tenantId: args.tenantId,
              userId: null,
              customerId: args.customerId,
              input: { reason },
              meta: {},
              // Sin nada que cortar el corte vale igual: no podrá darse otro acceso.
              allowNone: true,
            } as Parameters<AccessCredentialsService['suspend']>[0])
          ).length;
    this.logger.log(
      `access_block ejecutado tenant=${args.tenantId} customer=${args.customerId} invoice=${args.invoiceId}`,
    );
    return { applied: true, suspended };
  }

  /** Vuelve a mandar al inquilino su código por correo. */
  async resendCode(
    tenantId: string,
    customerId: string,
    facilityScope: string[] | null,
  ): Promise<{ sentTo: string }> {
    await this.credentials.assertCustomerAllowed(tenantId, customerId, facilityScope);
    const data = await this.prisma.withTenant(async (tx) => {
      const [customer, credential] = await Promise.all([
        tx.customer.findFirst({
          where: { id: customerId },
          select: { firstName: true, lastName: true, companyName: true, email: true },
        }),
        tx.accessCredential.findFirst({
          where: {
            customerId,
            status: 'active',
            method: 'pin',
            secretEncrypted: { not: null },
            maxUses: null,
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            method: true,
            customerId: true,
            metadata: true,
            allowedUnitIds: true,
            allowedFacilityIds: true,
            createdAt: true,
            secretEncrypted: true,
          },
        }),
      ]);
      return { customer, credential };
    }, tenantId);
    if (!data.customer?.email) {
      throw new BadRequestException({
        code: 'customer_without_email',
        message: 'Este inquilino no tiene correo',
      });
    }
    if (!data.credential?.secretEncrypted) {
      throw new BadRequestException({
        code: 'no_code_to_resend',
        message: 'No tiene ningún PIN activo que se pueda reenviar',
      });
    }
    const { unitCode, facilityName } = await this.resolveCustomerScope(tenantId, customerId);
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true, customDomain: true, customDomainVerifiedAt: true },
    });
    await this.communications.enqueue({
      tenantId,
      channel: 'email',
      recipient: data.customer.email,
      templateCode: 'access_credential_issued_email',
      variables: {
        customer: data.customer,
        credential: {
          secret: typedCode(
            this.crypto.decryptString(data.credential.secretEncrypted, tenantId),
            await this.credentials.keypadOf(tenantId, data.credential),
          ),
        },
        unit: { code: unitCode ?? '' },
        facility: { name: facilityName ?? '' },
        tenant: { name: tenant?.name ?? '' },
        portal: {
          url: tenant
            ? tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant)
            : '',
        },
      },
      secretVariables: ['credential.secret'],
      customerId,
      source: 'access.code_resent',
    });
    return { sentTo: data.customer.email };
  }

  /**
   * Abre el local de una reserva anticipada: el inquilino que ya pagó la reserva
   * recibe su acceso (o el que ya tenía pasa a abrir también este trastero).
   * Si aún no la pagó, el acceso llegará al pagarla (listener invoice_paid).
   */
  @OnEvent(DOMAIN_EVENTS.contract_pre_opening_started, { async: true, promisify: true })
  async onPreOpeningStarted(payload: ContractPreOpeningStartedPayload): Promise<void> {
    try {
      const unpaid = await this.prisma.withTenant(
        (tx) =>
          tx.invoice.count({
            where: {
              contractId: payload.contractId,
              // La fianza en efectivo se cobra en el local: no retrasa el acceso
              // (como en un alta normal, basta con la mensualidad pagada).
              kind: 'invoice',
              status: { in: ['draft', 'issued', 'overdue'] },
              deletedAt: null,
            },
          }),
        payload.tenantId,
      );
      if (unpaid > 0) return;
      await this.serialized(payload.customerId, async () => {
        if (await this.hasOwnCredential(payload.tenantId, payload.customerId)) {
          await this.credentials.rescopeForCustomer(payload.tenantId, payload.customerId);
          return;
        }
        const customer = await this.prisma.withTenant(
          (tx) =>
            tx.customer.findFirst({
              where: { id: payload.customerId, deletedAt: null },
              select: { email: true, firstName: true },
            }),
          payload.tenantId,
        );
        if (!customer) return;
        await this.issueCredential({
          tenantId: payload.tenantId,
          customerId: payload.customerId,
          source: 'contract_signed',
          label: 'Acceso',
          recipientEmail: customer.email ?? null,
          scope: { customer: { firstName: customer.firstName ?? '' } },
          entityId: payload.contractId,
        });
      });
    } catch (err) {
      this.logger.warn(`contract_pre_opening_started: ${String(err)}`);
    }
  }

  /** Traslado de trastero: el acceso del inquilino pasa a abrir el trastero nuevo. */
  @OnEvent(DOMAIN_EVENTS.contract_unit_changed, { async: true, promisify: true })
  async onContractUnitChanged(payload: ContractUnitChangedPayload): Promise<void> {
    try {
      const changed = await this.credentials.rescopeForCustomer(
        payload.tenantId,
        payload.customerId,
      );
      if (changed > 0)
        this.logger.log(
          `contract_unit_changed: ${changed} credencial(es) del customer=${payload.customerId} con el trastero nuevo`,
        );
    } catch (err) {
      this.logger.warn(`contract_unit_changed: ${String(err)}`);
    }
    await this.renumberAfterMove(payload);
  }

  /**
   * El número de usuario principal pasa al del trastero nuevo. El plan de órdenes pone el
   * número nuevo y quita el viejo; al inquilino se le avisa por correo con el nuevo.
   */
  private async renumberAfterMove(payload: ContractUnitChangedPayload): Promise<void> {
    try {
      const done = await this.prisma.withTenant(async (tx) => {
        const changes = await this.keypad.renumberMain(tx, payload.customerId);
        if (changes.length === 0) return null;
        const unit = await tx.unit.findUnique({
          where: { id: payload.toUnitId },
          select: { code: true },
        });
        const credentialIds = [...new Set(changes.map((c) => c.credentialId))];
        const creds = await tx.accessCredential.findMany({
          where: { id: { in: credentialIds } },
          select: {
            id: true,
            method: true,
            customerId: true,
            metadata: true,
            allowedUnitIds: true,
            allowedFacilityIds: true,
            createdAt: true,
          },
        });
        const all = await this.keypad.forCredentials(tx, payload.tenantId, creds);
        const changed = new Set(changes.map((c) => `${c.facilityId}:${c.to}`));
        return {
          unitCode: unit?.code ?? '',
          numbers: [...all.values()].flat().map((n) => ({
            facilityId: n.facilityId,
            facilityName: n.facilityName,
            number: n.number,
            changed: changed.has(`${n.facilityId}:${n.number}`),
          })),
        };
      }, payload.tenantId);
      if (!done || done.numbers.length === 0) return;
      this.events.emit(DOMAIN_EVENTS.keypad_number_changed, {
        tenantId: payload.tenantId,
        customerId: payload.customerId,
        contractId: payload.contractId,
        unitCode: done.unitCode,
        numbers: done.numbers,
      } satisfies KeypadNumberChangedPayload);
      // El gateway pide ya los números nuevos.
      this.signal.wake(payload.tenantId);
    } catch (err) {
      this.logger.warn(`contract_unit_changed: renumerar: ${String(err)}`);
    }
  }

  /**
   * Al finalizar/cancelar un contrato, revoca las credenciales de acceso del
   * inquilino SI no le queda ningún contrato `active`/`ending`. Las credenciales
   * son por-customer (no por-contrato): si tiene un segundo trastero vigente,
   * NO se le corta el acceso. Cierra el agujero de un ex-inquilino con PIN vivo.
   */
  @OnEvent(DOMAIN_EVENTS.contract_ended, { async: true, promisify: true })
  async onContractEnded(payload: DomainEventPayload): Promise<void> {
    const customerId = payload.customerId;
    if (!customerId) return;
    // ¿Le queda algún contrato vivo? El que acaba de terminar ya está en BD como
    // ended/cancelled, así que un count de active/ending lo excluye.
    const liveContracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.count({
          where: {
            customerId,
            status: { in: ['active', 'ending'] },
            ...STARTED_CONTRACT_WHERE,
            deletedAt: null,
          },
        }),
      payload.tenantId,
    );
    if (liveContracts > 0) {
      // Sigue siendo inquilino, pero ese trastero ya no es suyo.
      try {
        const ended = await this.prisma.withTenant(
          (tx) =>
            tx.contract.findFirst({
              where: { id: payload.entityId },
              select: { unitId: true, unit: { select: { facilityId: true } } },
            }),
          payload.tenantId,
        );
        if (ended) {
          await this.credentials.removeUnitFromScope(payload.tenantId, customerId, {
            id: ended.unitId,
            facilityId: ended.unit.facilityId,
          });
        }
      } catch (err) {
        this.logger.warn(`contract_ended: no se pudo recortar el acceso: ${String(err)}`);
      }
      return;
    }
    try {
      const revoked = await this.credentials.revokeAllForCustomer(payload.tenantId, customerId);
      if (revoked > 0) {
        this.logger.log(
          `contract_ended: revocadas ${revoked} credencial(es) del customer=${customerId} (sin contratos vivos)`,
        );
      }
    } catch (err) {
      // Best-effort: no romper el fin de contrato; el repaso periódico lo completa.
      this.logger.warn(`contract_ended: no se pudo revocar todo: ${String(err)}`);
    }
  }
}
