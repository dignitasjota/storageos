import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { billToDto, isValidSpanishTaxId, normalizeTaxId, suggestEmailFix } from '@storageos/shared';

import { customerScopeWhere } from '../../common/customer-scope';
import { depositWasCollected } from '../../common/deposit-collected';
import { insensitiveContains, insensitiveEquals } from '../../common/insensitive-match';
import { applyMarketingOptOutByEmail } from '../../common/marketing/opt-out';
import { subtractAmounts } from '../../common/money';
import { pageArgs, type PageRequest } from '../../common/pagination';
import { AuditService } from '../auth/audit.service';
import { DOMAIN_EVENTS } from '../automations/domain-events';
import { PrismaService } from '../database/prisma.service';
import { BrevoBlockedContactsClient } from '../email/brevo-blocked-contacts.client';
import { EmailSuppressionsService } from '../email/email-suppressions.service';
import { ReferralsService } from '../referrals/referrals.service';

import type { FacilityScope } from '../../common/facility-scope';
import type { RequestMeta } from '../auth/auth.service';
import type { DomainEventPayload } from '../automations/domain-events';
import type { Customer, Prisma } from '@storageos/database';
import type {
  ClearEmailBlockResultDto,
  CreateCustomerInput,
  CustomerDto,
  CustomerDuplicateDto,
  CustomerEmailStatusDto,
  SetCustomerBillToInput,
  SetKycVerifiedInput,
  UpdateCustomerInput,
} from '@storageos/shared';

/** Lo vivo del inquilino: contratos en marcha y reservas pendientes. */
const CUSTOMER_COUNTS = {
  _count: {
    select: {
      contracts: { where: { status: { in: ['active', 'ending'] }, deletedAt: null } },
      reservations: { where: { status: { in: ['pending', 'confirmed'] } } },
    },
  },
} satisfies Prisma.CustomerInclude;

/** Tipos de documento que se comprueban (un pasaporte no tiene letra de control). */
const SPANISH_DOCUMENTS = ['dni', 'nie', 'nif', 'cif'];

type CustomerWithCounts = Customer & {
  _count?: { contracts: number; reservations: number };
};

function displayName(c: Pick<Customer, 'customerType' | 'firstName' | 'lastName' | 'companyName'>) {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa sin nombre';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Sin nombre';
}

interface ListFilters {
  search?: string;
  includeDeleted?: boolean;
  page?: PageRequest;
  facilityScope?: FacilityScope;
}

/** DNI, NIE o CIF normalizado; 400 si no es válido. El resto, tal cual. */
function checkedDocument(type: string | null | undefined, number: string | null | undefined) {
  const value = number?.trim();
  if (!value || !SPANISH_DOCUMENTS.includes((type ?? '').trim().toLowerCase())) return value;
  if (!isValidSpanishTaxId(value)) {
    throw new BadRequestException({
      code: 'invalid_tax_id',
      message: 'El DNI, NIE o CIF no es válido. Revisa la letra y los números.',
    });
  }
  return normalizeTaxId(value);
}

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly referrals: ReferralsService,
    private readonly suppressions: EmailSuppressionsService,
    private readonly brevoBlocked: BrevoBlockedContactsClient,
  ) {}

  async list(tenantId: string, filters: ListFilters): Promise<CustomerDto[]> {
    // El cliente que representa a un propietario (facturas de honorarios del
    // plan Administrador) no es un inquilino: fuera de la lista.
    const where: Prisma.CustomerWhereInput = {
      ...customerScopeWhere(filters.facilityScope),
      ownerId: null,
      // Ni el tenant-cliente del negocio propio (facturas de suscripción).
      platformTenantId: null,
    };
    if (!filters.includeDeleted) where.deletedAt = null;
    if (filters.search) {
      // Por palabras: «Juan García» encuentra a quien tiene «Juan» en un campo y
      // «García» en otro (nombre y apellidos van en columnas distintas).
      const words = filters.search.trim().split(/\s+/).filter(Boolean).slice(0, 5);
      where.AND = words.map((q) => ({
        OR: [
          { firstName: insensitiveContains(q) },
          { lastName: insensitiveContains(q) },
          { companyName: insensitiveContains(q) },
          { email: insensitiveContains(q) },
          { phone: insensitiveContains(q) },
          { documentNumber: insensitiveContains(q) },
        ],
      }));
    }
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.customer.findMany({
          where,
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          ...pageArgs(filters.page),
          include: CUSTOMER_COUNTS,
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async detail(tenantId: string, customerId: string): Promise<CustomerDto> {
    const row = await this.findOrThrow(tenantId, customerId);
    return this.toDto(row);
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateCustomerInput;
    meta: RequestMeta;
    /** Viene de un fichero: sin avisar a las automatizaciones (escribiría a toda la cartera). */
    imported?: boolean;
  }): Promise<CustomerDto> {
    const data: Prisma.CustomerUncheckedCreateInput = {
      tenantId: args.tenantId,
      customerType: args.input.customerType,
      firstName: args.input.firstName?.trim() || null,
      lastName: args.input.lastName?.trim() || null,
      companyName: args.input.companyName?.trim() || null,
      documentType: args.input.documentType?.trim() || null,
      documentNumber: checkedDocument(args.input.documentType, args.input.documentNumber) || null,
      email: args.input.email?.trim() || null,
      phone: args.input.phone?.trim() || null,
      address: args.input.address?.trim() || null,
      city: args.input.city?.trim() || null,
      postalCode: args.input.postalCode?.trim() || null,
      country: args.input.country,
      emergencyContactName: args.input.emergencyContactName?.trim() || null,
      emergencyContactPhone: args.input.emergencyContactPhone?.trim() || null,
      billingEmail: args.input.billingEmail?.trim() || null,
      invoiceDueDays: args.input.invoiceDueDays ?? null,
      notes: args.input.notes?.trim() || null,
      tags: args.input.tags,
      depositExempt: args.input.depositExempt ?? false,
    };
    const created = await this.prisma.withTenant(async (tx) => {
      const customer = await tx.customer.create({
        data,
        include: CUSTOMER_COUNTS,
      });
      if (args.input.referralCode) {
        await this.referrals.registerInTx(tx, args.tenantId, args.input.referralCode, customer.id);
      }
      return customer;
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer.created',
      entityType: 'Customer',
      entityId: created.id,
      changes: { displayName: displayName(created) },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    const payload: DomainEventPayload = {
      tenantId: args.tenantId,
      entityType: 'customer',
      entityId: created.id,
      recipientEmail: created.email ?? null,
      recipientPhone: created.phone ?? null,
      customerId: created.id,
      scope: {
        customer: {
          firstName: created.firstName ?? '',
          lastName: created.lastName ?? '',
          displayName: displayName(created),
          email: created.email ?? '',
          phone: created.phone ?? '',
        },
      },
    };
    if (!args.imported) this.events.emit(DOMAIN_EVENTS.customer_created, payload);
    return this.toDto(created);
  }

  async update(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    input: UpdateCustomerInput;
    meta: RequestMeta;
  }): Promise<CustomerDto> {
    const existing = await this.findOrThrow(args.tenantId, args.customerId);
    const merged = { ...existing, ...args.input };
    const missingName =
      merged.customerType === 'business'
        ? !merged.companyName?.trim()
        : !merged.firstName?.trim() || !merged.lastName?.trim();
    if (missingName) {
      throw new BadRequestException({
        code: 'customer_name_required',
        message: 'Los particulares necesitan nombre y apellidos; las empresas, la razón social',
      });
    }
    const input = { ...args.input };
    if (input.documentNumber !== undefined || input.documentType !== undefined) {
      const document = checkedDocument(merged.documentType, merged.documentNumber);
      if (input.documentNumber !== undefined) input.documentNumber = document ?? '';
    }
    const data: Prisma.CustomerUpdateInput = {};
    const changes: Record<string, unknown> = {};
    const set = <K extends keyof UpdateCustomerInput>(key: K) => {
      const value = input[key];
      if (value === undefined) return;
      const cleaned = typeof value === 'string' && (value as string).trim() === '' ? null : value;
      (data as Record<string, unknown>)[key] = cleaned;
      changes[key] = cleaned;
    };
    set('customerType');
    set('firstName');
    set('lastName');
    set('companyName');
    set('documentType');
    set('documentNumber');
    set('email');
    set('phone');
    set('address');
    set('city');
    set('postalCode');
    set('country');
    set('emergencyContactName');
    set('emergencyContactPhone');
    set('billingEmail');
    set('invoiceDueDays');
    set('notes');
    if (args.input.depositExempt !== undefined) {
      data.depositExempt = args.input.depositExempt;
      changes.depositExempt = args.input.depositExempt;
    }
    if (args.input.tags !== undefined) {
      data.tags = args.input.tags;
      changes.tags = args.input.tags;
    }

    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.customer.update({
          where: { id: args.customerId },
          data,
          include: CUSTOMER_COUNTS,
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer.updated',
      entityType: 'Customer',
      entityId: updated.id,
      changes: changes as Prisma.InputJsonValue,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /**
   * «Facturar a otros datos»: sus facturas salen a nombre de estos datos (p. ej.
   * su empresa). Las ya emitidas no cambian (llevan los datos congelados).
   */
  async setBillTo(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    input: SetCustomerBillToInput;
    meta: RequestMeta;
  }): Promise<CustomerDto> {
    await this.findOrThrow(args.tenantId, args.customerId);
    const b = args.input.billTo;
    const blank = (v: string | undefined) => (v?.trim() ? v.trim() : null);
    const data = b
      ? {
          billToName: b.name,
          billToTaxId: b.country === 'ES' ? normalizeTaxId(b.taxId) : b.taxId.trim(),
          billToAddress: blank(b.address),
          billToPostalCode: blank(b.postalCode),
          billToCity: blank(b.city),
          billToCountry: b.country,
        }
      : {
          billToName: null,
          billToTaxId: null,
          billToAddress: null,
          billToPostalCode: null,
          billToCity: null,
          billToCountry: null,
        };
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.customer.update({
          where: { id: args.customerId },
          data,
          include: CUSTOMER_COUNTS,
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: b ? 'customer.bill_to_set' : 'customer.bill_to_removed',
      entityType: 'Customer',
      entityId: updated.id,
      changes: data as Prisma.InputJsonValue,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  async softDelete(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    /** Ya sabe que debe dinero y quiere borrarlo igual. */
    confirmDebt?: boolean;
    meta: RequestMeta;
  }): Promise<void> {
    const existing = await this.findOrThrow(args.tenantId, args.customerId);
    // Con contratos vivos seguiría facturando y ocupando el trastero sin ficha.
    const live = await this.prisma.withTenant(
      (tx) =>
        tx.contract.count({
          where: {
            customerId: args.customerId,
            status: { in: ['draft', 'active', 'ending'] },
            deletedAt: null,
          },
        }),
      args.tenantId,
    );
    if (live > 0) {
      throw new ConflictException({
        code: 'customer_has_live_contracts',
        message: `Tiene ${live} contrato(s) sin cerrar: finalízalos o cancélalos antes de borrarlo.`,
      });
    }
    const [reservations, waiting, debt] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.reservation.count({
            where: { customerId: args.customerId, status: { in: ['pending', 'confirmed'] } },
          }),
          tx.waitlistEntry.count({
            where: { customerId: args.customerId, status: { in: ['waiting', 'notified'] } },
          }),
          tx.invoice.aggregate({
            where: {
              customerId: args.customerId,
              status: { in: ['issued', 'overdue'] },
              deletedAt: null,
            },
            _sum: { total: true, amountPaid: true },
          }),
        ]),
      args.tenantId,
    );
    if (reservations + waiting > 0) {
      throw new ConflictException({
        code: 'customer_has_reservations',
        message: 'Tiene una reserva o está en lista de espera: cancélalas antes de borrarlo.',
      });
    }
    const held = await this.prisma.withTenant(async (tx) => {
      const deposits = await tx.contract.findMany({
        where: {
          customerId: args.customerId,
          status: { in: ['ended', 'cancelled'] },
          depositStatus: 'held',
          deletedAt: null,
        },
        select: { id: true },
      });
      let deposit = false;
      for (const c of deposits) deposit ||= await depositWasCollected(tx, c.id);
      return {
        deposit,
        cessions: await tx.unitCession.count({
          where: { customerId: args.customerId, endedAt: null },
        }),
        cases: await tx.delinquencyCase.count({
          where: {
            customerId: args.customerId,
            status: { notIn: ['closed_paid', 'closed_disposed', 'closed_cancelled'] },
          },
        }),
      };
    }, args.tenantId);
    if (held.deposit) {
      throw new ConflictException({
        code: 'customer_has_deposit',
        message: 'Tiene una fianza sin liquidar: liquídala en su contrato antes de borrarlo.',
      });
    }
    if (held.cessions > 0) {
      throw new ConflictException({
        code: 'customer_has_cession',
        message: 'Tiene un trastero cedido: termina la cesión antes de borrarlo.',
      });
    }
    if (held.cases > 0) {
      throw new ConflictException({
        code: 'customer_has_delinquency_case',
        message: 'Tiene un expediente de impago abierto: ciérralo antes de borrarlo.',
      });
    }
    const pending = subtractAmounts(
      Number(debt._sum.total ?? 0),
      Number(debt._sum.amountPaid ?? 0),
    );
    if (pending > 0 && !args.confirmDebt) {
      throw new ConflictException({
        code: 'customer_has_debt',
        message: 'Tiene facturas pendientes de cobro.',
        details: { amount: pending },
      });
    }
    // Sin contratos vivos: el borrado es lógico y conserva el historial. Sus
    // seguimientos pendientes se cancelan (seguían saliendo en la bandeja).
    await this.prisma.withTenant(async (tx) => {
      const now = new Date();
      await tx.customer.update({ where: { id: args.customerId }, data: { deletedAt: now } });
      await tx.customerFollowup.updateMany({
        where: { customerId: args.customerId, status: 'pending' },
        data: { status: 'cancelled', completedAt: now },
      });
      // Los accesos dados a mano dejan de abrir (las puertas se actualizan solas).
      await tx.accessCredential.updateMany({
        where: { customerId: args.customerId, status: { not: 'revoked' } },
        data: { status: 'revoked', revokedAt: now },
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer.deleted',
      entityType: 'Customer',
      entityId: args.customerId,
      changes: { displayName: displayName(existing) },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
  }

  async setKycVerified(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    input: SetKycVerifiedInput;
    meta: RequestMeta;
  }): Promise<CustomerDto> {
    await this.findOrThrow(args.tenantId, args.customerId);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.customer.update({
          where: { id: args.customerId },
          data: {
            kycVerified: args.input.verified,
            kycVerifiedAt: args.input.verified ? new Date() : null,
          },
          include: CUSTOMER_COUNTS,
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: args.input.verified ? 'customer.kyc_verified' : 'customer.kyc_revoked',
      entityType: 'Customer',
      entityId: args.customerId,
      changes: { notes: args.input.notes ?? null },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /**
   * Comunicaciones comerciales del cliente. `subscribed: false` = se da de baja
   * (p. ej. lo pide por teléfono); `true` = vuelve a recibirlas (solo si lo pide).
   */
  async setMarketing(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    subscribed: boolean;
    meta: RequestMeta;
  }): Promise<CustomerDto> {
    await this.findOrThrow(args.tenantId, args.customerId);
    const updated = await this.prisma.withTenant(async (tx) => {
      const row = await tx.customer.update({
        where: { id: args.customerId },
        data: { marketingOptOutAt: args.subscribed ? null : new Date() },
        include: CUSTOMER_COUNTS,
      });
      // La baja va por email: también las otras fichas con la misma dirección.
      await applyMarketingOptOutByEmail(tx, args.tenantId, row.email, row.marketingOptOutAt);
      return row;
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: args.subscribed ? 'customer.marketing_resubscribed' : 'customer.marketing_opted_out',
      entityType: 'Customer',
      entityId: args.customerId,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /**
   * Inquilinos con el mismo email, teléfono o documento. Solo avisa: un email
   * compartido en una familia es legítimo.
   */
  async duplicates(
    tenantId: string,
    q: { email?: string; phone?: string; documentNumber?: string; excludeId?: string },
    facilityScope?: FacilityScope,
  ): Promise<CustomerDuplicateDto[]> {
    const email = q.email?.trim().toLowerCase();
    const document = q.documentNumber?.trim().toUpperCase().replace(/[\s-]/g, '');
    const phone = q.phone?.replace(/\D/g, '').slice(-9);
    const usablePhone = phone && phone.length === 9 ? phone : null;
    if (!email && !document && !usablePhone) return [];
    return this.prisma.withTenant(async (tx) => {
      const byPhone = usablePhone
        ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM customers
            WHERE deleted_at IS NULL
              AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 9) = ${usablePhone}`
        : [];
      const rows = await tx.customer.findMany({
        where: {
          deletedAt: null,
          ...(q.excludeId ? { id: { not: q.excludeId } } : {}),
          AND: [
            customerScopeWhere(facilityScope),
            {
              OR: [
                ...(email ? [{ email: insensitiveEquals(email) }] : []),
                ...(document ? [{ documentNumber: insensitiveEquals(document) }] : []),
                ...(byPhone.length ? [{ id: { in: byPhone.map((r) => r.id) } }] : []),
              ],
            },
          ],
        },
        take: 5,
        select: {
          id: true,
          customerType: true,
          firstName: true,
          lastName: true,
          companyName: true,
          email: true,
          phone: true,
          documentNumber: true,
        },
      });
      const phoneIds = new Set(byPhone.map((r) => r.id));
      return rows.map((r) => ({
        id: r.id,
        displayName: displayName(r),
        matches: [
          ...(email && r.email?.toLowerCase() === email ? (['email'] as const) : []),
          ...(phoneIds.has(r.id) ? (['phone'] as const) : []),
          ...(document && r.documentNumber?.toUpperCase() === document
            ? (['document'] as const)
            : []),
        ],
      }));
    }, tenantId);
  }

  /**
   * Estado del email del inquilino: bloqueos (rebote permanente, spam), si su
   * último correo no le llegó y la dirección corregida si parece mal escrita.
   */
  async emailStatus(tenantId: string, customerId: string): Promise<CustomerEmailStatusDto> {
    const c = await this.findOrThrow(tenantId, customerId);
    if (!c.email) return { email: null, suppressions: [], undelivered: null, suggestion: null };
    const email = c.email;
    const [suppressions, last] = await Promise.all([
      this.suppressions.forTenantEmail(tenantId, email),
      this.prisma.withTenant(
        (tx) =>
          tx.communication.findFirst({
            where: {
              customerId,
              channel: 'email',
              recipient: insensitiveEquals(email),
              status: { in: ['sent', 'delivered', 'bounced', 'failed'] },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              status: true,
              subject: true,
              errorMessage: true,
              failedAt: true,
              createdAt: true,
            },
          }),
        tenantId,
      ),
    ]);
    const undelivered =
      last && (last.status === 'bounced' || last.status === 'failed')
        ? {
            at: (last.failedAt ?? last.createdAt).toISOString(),
            subject: last.subject,
            reason: last.errorMessage,
            temporary: last.errorMessage?.startsWith('Rebote temporal') ?? false,
          }
        : null;
    return { email, suppressions, undelivered, suggestion: suggestEmailFix(email) };
  }

  /**
   * Desbloquea el email del inquilino (el buzón vuelve a funcionar o fue un
   * error). La baja comercial, si la pidió, se mantiene: se cambia aparte.
   */
  async clearEmailBlock(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    meta: RequestMeta;
  }): Promise<ClearEmailBlockResultDto> {
    const c = await this.findOrThrow(args.tenantId, args.customerId);
    if (!c.email) return { removed: 0, brevo: null, checkResend: false };
    const blocks = await this.suppressions.forTenantEmail(args.tenantId, c.email);
    const removed = await this.suppressions.clearForTenantEmail(args.tenantId, c.email);
    // El bloqueo total también está en Brevo: sin quitarlo allí, el siguiente
    // correo volvería rechazado y la dirección reaparecería bloqueada.
    const hard = blocks.filter((b) => b.tenantId === null && b.scope === 'all');
    const brevo = hard.length > 0 ? await this.brevoBlocked.unblock(c.email) : null;
    const checkResend = hard.some((b) => b.provider === 'resend');
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer.email_block_cleared',
      entityType: 'Customer',
      entityId: args.customerId,
      changes: { removed, ...(brevo ? { brevo } : {}) },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return { removed, brevo, checkResend };
  }

  private async findOrThrow(tenantId: string, customerId: string): Promise<CustomerWithCounts> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.customer.findFirst({
          where: { id: customerId, deletedAt: null },
          include: CUSTOMER_COUNTS,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'customer_not_found',
        message: 'Inquilino no encontrado',
      });
    }
    return row;
  }

  private toDto(row: CustomerWithCounts): CustomerDto {
    return {
      id: row.id,
      marketingOptOutAt: row.marketingOptOutAt?.toISOString() ?? null,
      customerType: row.customerType,
      firstName: row.firstName,
      lastName: row.lastName,
      companyName: row.companyName,
      displayName: displayName(row),
      documentType: row.documentType,
      documentNumber: row.documentNumber,
      email: row.email,
      phone: row.phone,
      address: row.address,
      city: row.city,
      postalCode: row.postalCode,
      country: row.country,
      emergencyContactName: row.emergencyContactName,
      emergencyContactPhone: row.emergencyContactPhone,
      billingEmail: row.billingEmail,
      billTo: billToDto(row),
      invoiceDueDays: row.invoiceDueDays,
      notes: row.notes,
      tags: row.tags,
      kycVerified: row.kycVerified,
      depositExempt: row.depositExempt,
      isTest: row.isTest,
      kycVerifiedAt: row.kycVerifiedAt ? row.kycVerifiedAt.toISOString() : null,
      portalAccessEnabled: row.portalAccessEnabled,
      activeContracts: row._count?.contracts ?? 0,
      pendingReservations: row._count?.reservations ?? 0,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
