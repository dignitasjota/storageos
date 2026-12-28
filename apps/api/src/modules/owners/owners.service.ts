import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { normalizeTaxId } from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { isUniqueViolation } from '../../common/prisma-errors';
import { assertOwnerTaxIdFree, lockTaxId, warnSharedTaxId } from '../../common/tax-id-unique';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import type { Owner, Prisma } from '@storageos/database';
import type {
  CreateOwnerInput,
  OwnerDto,
  OwnersOverviewDto,
  UpdateOwnerInput,
} from '@storageos/shared';

const emptyToNull = (v: string) => v.trim() || null;

/** Propietarios del plan Administrador (cada local pertenece a uno). */
@Injectable()
export class OwnersService {
  constructor(
    private readonly prisma: PrismaService,
    // Solo para ver si otra cuenta ya factura con ese NIF.
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  async list(tenantId: string): Promise<OwnerDto[]> {
    const [rows, companyTaxId] = await this.prisma.withTenant(
      async (tx) =>
        [
          await tx.owner.findMany({
            orderBy: [{ isActive: 'desc' }, { legalName: 'asc' }],
            include: { _count: { select: { facilities: { where: { deletedAt: null } } } } },
          }),
          await this.companyTaxId(tx, tenantId),
        ] as const,
      tenantId,
    );
    return rows.map((r) => this.toDto(r, r._count.facilities, companyTaxId));
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateOwnerInput;
  }): Promise<OwnerDto> {
    const data: Prisma.OwnerUncheckedCreateInput = {
      tenantId: args.tenantId,
      legalName: args.input.legalName,
      taxId: args.input.taxId,
      address: args.input.address ? emptyToNull(args.input.address) : null,
      city: args.input.city ? emptyToNull(args.input.city) : null,
      postalCode: args.input.postalCode ? emptyToNull(args.input.postalCode) : null,
      email: args.input.email ? emptyToNull(args.input.email) : null,
      phone: args.input.phone ? emptyToNull(args.input.phone) : null,
      feeType: args.input.feeType,
      feeValue: args.input.feeValue,
      notes: args.input.notes ? emptyToNull(args.input.notes) : null,
      ...this.ibanData(args.tenantId, args.input.iban),
    };
    const row = await this.prisma
      .withTenant(async (tx) => {
        await lockTaxId(tx, data.taxId);
        await assertOwnerTaxIdFree(this.admin, args.tenantId, data.taxId);
        return tx.owner.create({ data });
      }, args.tenantId)
      .catch((err: unknown) => {
        throw this.mapUnique(err);
      });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'owner.created',
      entityType: 'Owner',
      entityId: row.id,
      changes: { legalName: row.legalName, taxId: row.taxId },
    });
    // El NIF de la empresa no se admite al crear.
    return this.toDto(row, 0, null);
  }

  async update(args: {
    tenantId: string;
    userId: string;
    ownerId: string;
    input: UpdateOwnerInput;
  }): Promise<OwnerDto> {
    const current = await this.findOrThrow(args.tenantId, args.ownerId);
    const i = args.input;
    // El NIF identifica al emisor ante la AEAT (su cadena Veri*Factu): con
    // facturas emitidas no se cambia; para otro NIF se da de alta otro propietario.
    const taxIdChanges = i.taxId !== undefined && i.taxId !== current.taxId;
    if (taxIdChanges) {
      const issued = await this.prisma.withTenant(
        (tx) => tx.invoice.count({ where: { ownerId: args.ownerId, status: { not: 'draft' } } }),
        args.tenantId,
      );
      if (issued > 0) {
        throw new ConflictException({
          code: 'owner_tax_id_locked',
          message:
            'Este propietario ya tiene facturas emitidas con su NIF. Para usar otro NIF, da de alta un propietario nuevo.',
        });
      }
    }
    // Sus locales seguirían emitiendo a su nombre: primero hay que quitárselos.
    if (i.isActive === false && current.isActive) {
      const facilities = await this.prisma.withTenant(
        (tx) => tx.facility.count({ where: { ownerId: args.ownerId, deletedAt: null } }),
        args.tenantId,
      );
      if (facilities > 0) {
        throw new ConflictException({
          code: 'owner_has_facilities',
          message: `Este propietario tiene ${facilities} ${facilities === 1 ? 'local asignado' : 'locales asignados'}. Asígnalos a otro propietario o quítaselos antes de desactivarlo.`,
        });
      }
    }
    const data: Prisma.OwnerUncheckedUpdateInput = {
      ...(i.legalName !== undefined ? { legalName: i.legalName } : {}),
      ...(i.taxId !== undefined ? { taxId: i.taxId } : {}),
      ...(i.address !== undefined ? { address: emptyToNull(i.address) } : {}),
      ...(i.city !== undefined ? { city: emptyToNull(i.city) } : {}),
      ...(i.postalCode !== undefined ? { postalCode: emptyToNull(i.postalCode) } : {}),
      ...(i.email !== undefined ? { email: emptyToNull(i.email) } : {}),
      ...(i.phone !== undefined ? { phone: emptyToNull(i.phone) } : {}),
      ...(i.feeType !== undefined ? { feeType: i.feeType } : {}),
      ...(i.feeValue !== undefined ? { feeValue: i.feeValue } : {}),
      ...(i.notes !== undefined ? { notes: emptyToNull(i.notes) } : {}),
      ...(i.isActive !== undefined ? { isActive: i.isActive } : {}),
      ...(i.iban !== undefined ? this.ibanData(args.tenantId, i.iban) : {}),
    };
    const row = await this.prisma
      .withTenant(async (tx) => {
        if (taxIdChanges) {
          await lockTaxId(tx, i.taxId!);
          await assertOwnerTaxIdFree(this.admin, args.tenantId, i.taxId!);
        }
        return tx.owner.update({ where: { id: args.ownerId }, data });
      }, args.tenantId)
      .catch((err: unknown) => {
        throw this.mapUnique(err);
      });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'owner.updated',
      entityType: 'Owner',
      entityId: row.id,
      changes: { ...i, iban: i.iban !== undefined ? '(cambiado)' : undefined },
    });
    if (!taxIdChanges && row.isActive) {
      await warnSharedTaxId(this.admin, {
        tenantId: args.tenantId,
        kind: 'owner_tax_id',
        taxId: row.taxId,
      });
    }
    const [count, companyTaxId] = await this.prisma.withTenant(
      async (tx) =>
        [
          await tx.facility.count({ where: { ownerId: row.id, deletedAt: null } }),
          await this.companyTaxId(tx, args.tenantId),
        ] as const,
      args.tenantId,
    );
    return this.toDto(row, count, companyTaxId);
  }

  /**
   * Por propietario: sus locales con trasteros y ocupados, la cuota mensual de
   * sus contratos vivos y lo cobrado el mes pasado. Más los locales que no
   * tienen propietario.
   */
  async overview(tenantId: string, facilityScope?: string[] | null): Promise<OwnersOverviewDto> {
    const now = new Date();
    const lastMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const scope = facilityScope ? { id: { in: facilityScope } } : {};
    const data = await this.prisma.withTenant(async (tx) => {
      const [owners, facilities, contracts, payments] = await Promise.all([
        tx.owner.findMany({ where: { isActive: true }, select: { id: true } }),
        tx.facility.findMany({
          where: { deletedAt: null, ...scope },
          select: {
            id: true,
            name: true,
            ownerId: true,
            units: { select: { status: true } },
          },
          orderBy: { name: 'asc' },
        }),
        tx.contract.findMany({
          where: { status: { in: ['active', 'ending'] }, deletedAt: null, ownerId: { not: null } },
          select: { ownerId: true, priceMonthly: true, discountAmount: true },
        }),
        tx.payment.findMany({
          where: {
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            paidAt: { gte: lastMonthStart, lt: monthStart },
            methodType: { notIn: ['credit_note', 'withholding'] },
            invoice: { ownerId: { not: null }, kind: RECEIVABLE_KIND },
          },
          select: { amount: true, refundedAmount: true, invoice: { select: { ownerId: true } } },
        }),
      ]);
      return { owners, facilities, contracts, payments };
    }, tenantId);

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const summaries = data.owners.map((o) => {
      const facilities = data.facilities
        .filter((f) => f.ownerId === o.id)
        .map((f) => ({
          id: f.id,
          name: f.name,
          units: f.units.length,
          occupied: f.units.filter((u) => u.status === 'occupied').length,
        }));
      const mrr = data.contracts
        .filter((c) => c.ownerId === o.id)
        .reduce((s, c) => s + Math.max(0, Number(c.priceMonthly) - Number(c.discountAmount)), 0);
      const collected = data.payments
        .filter((p) => p.invoice?.ownerId === o.id)
        .reduce((s, p) => s + Number(p.amount) - Number(p.refundedAmount ?? 0), 0);
      return {
        ownerId: o.id,
        facilities,
        units: facilities.reduce((s, f) => s + f.units, 0),
        occupied: facilities.reduce((s, f) => s + f.occupied, 0),
        mrr: round2(mrr),
        collectedLastMonth: round2(collected),
      };
    });
    return {
      owners: summaries,
      facilitiesWithoutOwner: data.facilities
        .filter((f) => !f.ownerId)
        .map((f) => ({ id: f.id, name: f.name })),
    };
  }

  /** El propietario existe y es del tenant (404 si no). */
  async findOrThrow(tenantId: string, ownerId: string): Promise<Owner> {
    const row = await this.prisma.withTenant(
      (tx) => tx.owner.findFirst({ where: { id: ownerId, tenantId } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'owner_not_found',
        message: 'Propietario no encontrado',
      });
    }
    return row;
  }

  private async companyTaxId(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<string | null> {
    const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { taxId: true } });
    return t?.taxId ? normalizeTaxId(t.taxId) : null;
  }

  private ibanData(tenantId: string, iban: string | undefined) {
    if (iban === undefined) return {};
    if (!iban) return { ibanEncrypted: null, ibanLast4: null };
    return { ibanEncrypted: this.crypto.encryptString(iban, tenantId), ibanLast4: iban.slice(-4) };
  }

  private mapUnique(err: unknown): unknown {
    if (isUniqueViolation(err)) {
      return new ConflictException({
        code: 'owner_tax_id_taken',
        message: 'Ya hay un propietario con ese NIF',
      });
    }
    return err;
  }

  private toDto(r: Owner, facilitiesCount: number, companyTaxId: string | null): OwnerDto {
    return {
      id: r.id,
      legalName: r.legalName,
      taxId: r.taxId,
      address: r.address,
      city: r.city,
      postalCode: r.postalCode,
      email: r.email,
      phone: r.phone,
      ibanLast4: r.ibanLast4,
      feeType: r.feeType === 'fixed' ? 'fixed' : 'percentage',
      feeValue: Number(r.feeValue),
      notes: r.notes,
      isActive: r.isActive,
      facilitiesCount,
      sameTaxIdAsCompany: companyTaxId !== null && normalizeTaxId(r.taxId) === companyTaxId,
      createdAt: r.createdAt.toISOString(),
    };
  }
}
