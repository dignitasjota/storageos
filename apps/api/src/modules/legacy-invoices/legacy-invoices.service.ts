import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma as PrismaNs } from '@storageos/database';
import {
  type CustomerLegacyInvoicesDto,
  LEGACY_DEFAULT_CONCEPT,
  type LegacyInvoiceBalancesResultDto,
  type LegacyInvoiceBatchDto,
  type LegacyInvoiceDto,
  type LegacyInvoiceStatus,
  type LegacyPendingInvoiceDto,
  type PortalLegacyInvoiceDto,
  type UndoLegacyInvoiceBatchResultDto,
  legacyPendingAmount,
} from '@storageos/shared';

import { toCents } from '../../common/money';
import { AuditService } from '../auth/audit.service';
import { InvoicesService } from '../billing/invoices.service';
import { PrismaService } from '../database/prisma.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Prisma } from '@storageos/database';

const day = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);
const num = (d: Prisma.Decimal | number): number => Number(d);
const round2 = (n: number) => Math.round(n * 100) / 100;

export function customerDisplayName(c: {
  customerType: string;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}): string {
  return (
    (c.customerType === 'business'
      ? c.companyName
      : [c.firstName, c.lastName].filter(Boolean).join(' ')) || 'Sin nombre'
  );
}

const INVOICE_INCLUDE = {
  customer: {
    select: { customerType: true, firstName: true, lastName: true, companyName: true },
  },
  contract: { select: { contractNumber: true } },
} satisfies Prisma.LegacyInvoiceInclude;

type LegacyInvoiceRow = Prisma.LegacyInvoiceGetPayload<{ include: typeof INVOICE_INCLUDE }>;

/**
 * Histórico de facturación de otro programa (solo consulta). Nada de aquí
 * cuenta como deuda, facturado ni cobrado: la deuda que quedara la llevan los
 * saldos importados (`invoices.kind = 'legacy_balance'`).
 */
@Injectable()
export class LegacyInvoicesService {
  private readonly logger = new Logger(LegacyInvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
  ) {}

  toDto(row: LegacyInvoiceRow): LegacyInvoiceDto {
    const status = row.status as LegacyInvoiceStatus;
    const total = num(row.total);
    const amountPaid = num(row.amountPaid);
    return {
      id: row.id,
      batchId: row.batchId,
      customerId: row.customerId,
      customerName: customerDisplayName(row.customer),
      contractId: row.contractId,
      contractNumber: row.contract?.contractNumber ?? null,
      unitLabel: row.unitLabel,
      sourceSystem: row.sourceSystem,
      number: row.number,
      issueDate: day(row.issueDate)!,
      dueDate: day(row.dueDate),
      concept: row.concept,
      base: num(row.base),
      taxAmount: num(row.taxAmount),
      total,
      amountPaid,
      pendingAmount: legacyPendingAmount({ status, total, amountPaid }),
      status,
      paidAt: day(row.paidAt),
      balanceInvoiceId: row.balanceInvoiceId,
    };
  }

  /** Las facturas del sistema anterior de un inquilino, de la más reciente a la más antigua. */
  async listForCustomer(tenantId: string, customerId: string): Promise<CustomerLegacyInvoicesDto> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.legacyInvoice.findMany({
          where: { customerId },
          include: INVOICE_INCLUDE,
          orderBy: [{ issueDate: 'desc' }, { number: 'desc' }],
        }),
      tenantId,
    );
    const items = rows.map((r) => this.toDto(r));
    const live = items.filter((i) => i.status !== 'cancelled');
    const pending = items.filter((i) => i.pendingAmount > 0);
    return {
      items,
      summary: {
        count: items.length,
        total: round2(live.reduce((s, i) => s + i.total, 0)),
        paid: round2(live.reduce((s, i) => s + i.amountPaid, 0)),
        pending: round2(pending.reduce((s, i) => s + i.pendingAmount, 0)),
        pendingCount: pending.length,
        withBalanceCount: pending.filter((i) => i.balanceInvoiceId).length,
        sourceSystems: [...new Set(items.map((i) => i.sourceSystem))].sort(),
      },
    };
  }

  /** Lo que ve el inquilino en su área de clientes (sin enlaces internos). */
  async listForPortal(tenantId: string, customerId: string): Promise<PortalLegacyInvoiceDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.legacyInvoice.findMany({
          // Las anuladas no se enseñan al inquilino (no le dicen nada útil).
          where: { customerId, status: { not: 'cancelled' } },
          orderBy: [{ issueDate: 'desc' }, { number: 'desc' }],
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      sourceSystem: r.sourceSystem,
      number: r.number,
      issueDate: day(r.issueDate)!,
      dueDate: day(r.dueDate),
      concept: r.concept,
      unitLabel: r.unitLabel,
      total: num(r.total),
      amountPaid: num(r.amountPaid),
      status: r.status as LegacyInvoiceStatus,
      paidAt: day(r.paidAt),
    }));
  }

  /** Las importaciones (lotes), la más reciente primero. */
  async listBatches(tenantId: string): Promise<LegacyInvoiceBatchDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const batches = await tx.legacyInvoiceBatch.findMany({ orderBy: { createdAt: 'desc' } });
      if (batches.length === 0) return [];
      const ids = batches.map((b) => b.id);
      const [stats, customers, pendings, balances, users] = await Promise.all([
        tx.legacyInvoice.groupBy({
          by: ['batchId'],
          where: { batchId: { in: ids } },
          _count: { _all: true },
          _sum: { total: true },
          _min: { issueDate: true },
          _max: { issueDate: true },
        }),
        tx.legacyInvoice.groupBy({
          by: ['batchId', 'customerId'],
          where: { batchId: { in: ids } },
        }),
        tx.legacyInvoice.groupBy({
          by: ['batchId'],
          where: { batchId: { in: ids }, status: 'pending' },
          _count: { _all: true },
        }),
        tx.legacyInvoice.groupBy({
          by: ['batchId'],
          where: { batchId: { in: ids }, balanceInvoiceId: { not: null } },
          _count: { _all: true },
        }),
        tx.user.findMany({
          where: {
            id: { in: batches.map((b) => b.createdByUserId).filter((x): x is string => !!x) },
          },
          select: { id: true, fullName: true },
        }),
      ]);
      const statsBy = new Map(stats.map((s) => [s.batchId, s]));
      const customersBy = new Map<string, number>();
      for (const c of customers) customersBy.set(c.batchId, (customersBy.get(c.batchId) ?? 0) + 1);
      const pendingBy = new Map(pendings.map((p) => [p.batchId, p._count._all]));
      const balanceBy = new Map(balances.map((p) => [p.batchId, p._count._all]));
      const userBy = new Map(users.map((u) => [u.id, u.fullName]));
      return batches.map((b) => {
        const s = statsBy.get(b.id);
        return {
          id: b.id,
          sourceSystem: b.sourceSystem,
          fileName: b.fileName,
          invoiceCount: s?._count._all ?? 0,
          customerCount: customersBy.get(b.id) ?? 0,
          total: num(s?._sum.total ?? 0),
          pendingCount: pendingBy.get(b.id) ?? 0,
          withBalanceCount: balanceBy.get(b.id) ?? 0,
          firstIssueDate: day(s?._min.issueDate ?? null),
          lastIssueDate: day(s?._max.issueDate ?? null),
          createdByName: b.createdByUserId ? (userBy.get(b.createdByUserId) ?? null) : null,
          createdAt: b.createdAt.toISOString(),
        };
      });
    }, tenantId);
  }

  /**
   * Deshace una importación: borra el lote y sus facturas. Si alguna ya tiene
   * su saldo pendiente creado, no se deshace (hay que anular antes esos saldos).
   */
  async undoBatch(args: {
    tenantId: string;
    batchId: string;
    userId: string;
    meta?: RequestMeta;
  }): Promise<UndoLegacyInvoiceBatchResultDto> {
    const result = await this.prisma.withTenant(async (tx) => {
      // El lote se bloquea: dos «deshacer» a la vez no se pisan.
      const locked = await tx.$queryRaw<{ id: string; source_system: string }[]>`
        SELECT id, source_system FROM legacy_invoice_batches
        WHERE id = ${args.batchId}::uuid FOR UPDATE`;
      const batch = locked[0];
      if (!batch) {
        throw new NotFoundException({
          code: 'legacy_batch_not_found',
          message: 'Esa importación no existe o ya se ha deshecho.',
        });
      }
      const withBalance = await tx.legacyInvoice.count({
        where: { batchId: args.batchId, balanceInvoiceId: { not: null } },
      });
      if (withBalance > 0) {
        throw new ConflictException({
          code: 'legacy_batch_has_balances',
          message: `${withBalance} ${
            withBalance === 1
              ? 'factura de esta importación tiene'
              : 'facturas de esta importación tienen'
          } su saldo pendiente creado. Anula antes esos saldos.`,
          details: { withBalance },
        });
      }
      const deleted = await tx.legacyInvoice.deleteMany({ where: { batchId: args.batchId } });
      await tx.legacyInvoiceBatch.delete({ where: { id: args.batchId } });
      return { deleted: deleted.count, sourceSystem: batch.source_system };
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'legacy_invoices.batch_undone',
      entityType: 'LegacyInvoiceBatch',
      entityId: args.batchId,
      changes: { deleted: result.deleted, sourceSystem: result.sourceSystem },
      ipAddress: args.meta?.ipAddress ?? null,
      userAgent: args.meta?.userAgent ?? null,
    });
    return { deleted: result.deleted };
  }

  /**
   * Las facturas pendientes de un lote que aún no tienen su saldo creado. Lo
   * usa la opción «crear el saldo pendiente de las facturas pendientes del
   * histórico» (área de saldos): por cada una crea el saldo y la enlaza con
   * `linkBalanceInTx`.
   */
  async pendingInBatch(
    tenantId: string,
    batchId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<LegacyPendingInvoiceDto[]> {
    const run = async (db: Prisma.TransactionClient) => {
      const rows = await db.legacyInvoice.findMany({
        where: { batchId, status: 'pending', balanceInvoiceId: null },
        orderBy: [{ customerId: 'asc' }, { issueDate: 'asc' }, { number: 'asc' }],
      });
      return rows
        .map((r) => ({
          id: r.id,
          customerId: r.customerId,
          contractId: r.contractId,
          sourceSystem: r.sourceSystem,
          number: r.number,
          issueDate: day(r.issueDate)!,
          dueDate: day(r.dueDate),
          concept: r.concept,
          total: num(r.total),
          pendingAmount: legacyPendingAmount({
            status: 'pending',
            total: num(r.total),
            amountPaid: num(r.amountPaid),
          }),
        }))
        .filter((r) => r.pendingAmount > 0);
    };
    return tx ? run(tx) : this.prisma.withTenant(run, tenantId);
  }

  /**
   * Enlaza una factura pendiente del histórico con el saldo creado a partir de
   * ella. Solo si aún no tenía uno (devuelve false si ya lo tenía).
   */
  async linkBalanceInTx(
    tx: Prisma.TransactionClient,
    legacyInvoiceId: string,
    balanceInvoiceId: string,
  ): Promise<boolean> {
    const res = await tx.legacyInvoice.updateMany({
      where: { id: legacyInvoiceId, balanceInvoiceId: null },
      data: { balanceInvoiceId },
    });
    return res.count === 1;
  }

  /**
   * Crea el saldo anterior (deuda que se cobra aquí) de cada factura pendiente
   * de un lote del histórico que aún no lo tenga, y las enlaza. Todos van a un
   * lote de saldos nuevo («Saldos del sistema anterior»), que se puede deshacer
   * como cualquier otra importación de saldos. Si la factura ya tenía su saldo
   * (importado aparte con el mismo número), solo se enlaza.
   */
  async createBalancesForBatch(args: {
    tenantId: string;
    userId: string;
    batchId: string;
    meta?: RequestMeta;
  }): Promise<LegacyInvoiceBalancesResultDto> {
    const batch = await this.prisma.withTenant(
      (tx) =>
        tx.legacyInvoiceBatch.findFirst({
          where: { id: args.batchId },
          select: { id: true, sourceSystem: true },
        }),
      args.tenantId,
    );
    if (!batch) {
      throw new NotFoundException({
        code: 'legacy_batch_not_found',
        message: 'Esa importación no existe o ya se ha deshecho.',
      });
    }
    const pending = await this.pendingInBatch(args.tenantId, args.batchId);
    const result: LegacyInvoiceBalancesResultDto = {
      created: 0,
      linked: 0,
      failed: [],
      importId: null,
      total: 0,
    };
    if (pending.length === 0) return result;

    const lot = await this.prisma.withTenant(
      (tx) =>
        tx.legacyBalanceImport.create({
          data: {
            tenantId: args.tenantId,
            createdByUserId: args.userId,
            source: batch.sourceSystem,
          },
          select: { id: true },
        }),
      args.tenantId,
    );
    // Contratos: el de la factura o, si no lo tiene, el único vivo del inquilino
    // (como en la importación de saldos), para que el saldo vaya a su local y
    // a la liquidación de su propietario.
    const contracts = await this.prisma.withTenant(
      (tx) =>
        tx.contract.findMany({
          where: {
            deletedAt: null,
            OR: [
              { id: { in: pending.map((p) => p.contractId).filter((x): x is string => !!x) } },
              {
                customerId: { in: [...new Set(pending.map((p) => p.customerId))] },
                status: { in: ['active', 'ending'] },
              },
            ],
          },
          select: {
            id: true,
            customerId: true,
            status: true,
            unit: { select: { facilityId: true } },
          },
        }),
      args.tenantId,
    );
    const facilityOf = new Map(contracts.map((c) => [c.id, c.unit?.facilityId ?? null]));
    const liveByCustomer = new Map<string, string[]>();
    for (const c of contracts) {
      if (c.status !== 'active' && c.status !== 'ending') continue;
      liveByCustomer.set(c.customerId, [...(liveByCustomer.get(c.customerId) ?? []), c.id]);
    }
    const contractFor = (p: LegacyPendingInvoiceDto): string | null => {
      if (p.contractId) return p.contractId;
      const live = liveByCustomer.get(p.customerId) ?? [];
      return live.length === 1 ? live[0]! : null;
    };
    let totalCents = 0;
    for (const p of pending) {
      try {
        const issue = new Date(`${p.issueDate}T00:00:00Z`);
        const contractId = contractFor(p);
        const created = await this.invoices.createLegacyBalance({
          tenantId: args.tenantId,
          userId: args.userId,
          customerId: p.customerId,
          contractId,
          facilityId: contractId ? (facilityOf.get(contractId) ?? null) : null,
          legacyNumber: p.number,
          legacyIssueDate: issue,
          // Sin vencimiento: ya se debía (vence el día de la factura).
          dueDate: p.dueDate ? new Date(`${p.dueDate}T00:00:00Z`) : issue,
          concept: (p.concept || LEGACY_DEFAULT_CONCEPT).slice(0, 300),
          amount: p.pendingAmount,
          source: p.sourceSystem,
          importId: lot.id,
        });
        await this.prisma.withTenant(
          (tx) => this.linkBalanceInTx(tx, p.id, created.id),
          args.tenantId,
        );
        result.created++;
        totalCents += toCents(p.pendingAmount);
      } catch (err) {
        // El número ya tiene su saldo (importado aparte): se enlaza con él.
        if (err instanceof PrismaNs.PrismaClientKnownRequestError && err.code === 'P2002') {
          const linked = await this.prisma.withTenant(async (tx) => {
            const existing = await tx.invoice.findFirst({
              where: {
                kind: 'legacy_balance',
                legacyNumber: p.number,
                status: { not: 'cancelled' },
                deletedAt: null,
              },
              select: { id: true, customerId: true },
            });
            if (!existing || existing.customerId !== p.customerId) return false;
            return this.linkBalanceInTx(tx, p.id, existing.id);
          }, args.tenantId);
          if (linked) {
            result.linked++;
            continue;
          }
          result.failed.push({
            number: p.number,
            message: 'Ya hay un saldo con ese número de factura de otro inquilino',
          });
          continue;
        }
        const message = err instanceof Error ? err.message : 'Error al crear el saldo';
        this.logger.warn(`[legacy-invoices] saldo de ${p.number}: ${message}`);
        result.failed.push({ number: p.number, message });
      }
    }
    if (result.created === 0) {
      await this.prisma.withTenant(
        (tx) => tx.legacyBalanceImport.delete({ where: { id: lot.id } }),
        args.tenantId,
      );
    } else {
      result.importId = lot.id;
      result.total = totalCents / 100;
      await this.prisma.withTenant(
        (tx) =>
          tx.legacyBalanceImport.update({
            where: { id: lot.id },
            data: { debtsCount: result.created, debtsTotal: result.total },
          }),
        args.tenantId,
      );
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'legacy_invoices.balances_created',
      entityType: 'LegacyInvoiceBatch',
      entityId: args.batchId,
      changes: {
        created: result.created,
        linked: result.linked,
        failed: result.failed.length,
        total: result.total,
        importId: result.importId,
      },
      ipAddress: args.meta?.ipAddress ?? null,
      userAgent: args.meta?.userAgent ?? null,
    });
    return result;
  }
}
