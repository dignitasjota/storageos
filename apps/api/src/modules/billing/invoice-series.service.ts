import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';

import { insensitiveEquals } from '../../common/insensitive-match';
import { AuditService } from '../auth/audit.service';
import { PrismaService } from '../database/prisma.service';

import type { RequestMeta } from '../auth/auth.service';
import type { InvoiceSeries, Prisma } from '@storageos/database';
import type {
  CreateInvoiceSeriesInput,
  InvoiceSeriesDto,
  UpdateInvoiceSeriesInput,
} from '@storageos/shared';

@Injectable()
export class InvoiceSeriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(tenantId: string): Promise<InvoiceSeriesDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.invoiceSeries.findMany({
          orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async getDefault(tenantId: string): Promise<InvoiceSeries | null> {
    return this.prisma.withTenant(
      (tx) =>
        tx.invoiceSeries.findFirst({
          where: { isDefault: true, isActive: true, isRectification: false, ownerId: null },
          orderBy: { code: 'asc' },
        }),
      tenantId,
    );
  }

  /** El local tiene que ser de este negocio (RLS no deja ver el de otro). */
  private async assertFacility(tx: Prisma.TransactionClient, id: string): Promise<void> {
    const found = await tx.facility.count({ where: { id, deletedAt: null } });
    if (found === 0) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateInvoiceSeriesInput;
    meta: RequestMeta;
  }): Promise<InvoiceSeriesDto> {
    const prefix = args.input.prefix.trim().toUpperCase();
    const created = await this.prisma.withTenant(async (tx) => {
      await this.lockSeries(tx, args.tenantId);
      await this.assertPrefixFree(tx, prefix);
      if (args.input.facilityId) await this.assertFacility(tx, args.input.facilityId);
      // Si es default, desmarcar la anterior.
      if (args.input.isDefault) {
        await tx.invoiceSeries.updateMany({
          where: { isDefault: true, ownerId: null },
          data: { isDefault: false },
        });
      }
      try {
        return await tx.invoiceSeries.create({
          data: {
            tenantId: args.tenantId,
            code: args.input.code.trim().toUpperCase(),
            name: args.input.name.trim(),
            prefix,
            yearScope: args.input.yearScope,
            ...(args.input.facilityId ? { facilityId: args.input.facilityId } : {}),
            isDefault: args.input.isDefault,
          },
        });
      } catch (err) {
        if (this.isUniqueViolation(err)) throw this.uniqueConflict(err);
        throw err;
      }
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice_series.created',
      entityType: 'InvoiceSeries',
      entityId: created.id,
      changes: { code: created.code },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(created);
  }

  async update(args: {
    tenantId: string;
    userId: string;
    seriesId: string;
    input: UpdateInvoiceSeriesInput;
    meta: RequestMeta;
  }): Promise<InvoiceSeriesDto> {
    const existing = await this.findOrThrow(args.tenantId, args.seriesId);
    if (args.input.isDefault === true && existing.isRectification) {
      throw new ConflictException({
        code: 'rectification_series_not_default',
        message: 'La serie de rectificativas no puede ser la serie por defecto',
      });
    }
    if (existing.isDefault && (args.input.isDefault === false || args.input.isActive === false)) {
      throw new ConflictException({
        code: 'default_series_required',
        message: 'Marca antes otra serie como la de por defecto',
      });
    }
    if (args.input.isDefault === true && !(args.input.isActive ?? existing.isActive)) {
      throw new ConflictException({
        code: 'inactive_series_not_default',
        message: 'Una serie desactivada no puede ser la de por defecto',
      });
    }
    const changesNumbering =
      (args.input.prefix !== undefined &&
        args.input.prefix.trim().toUpperCase() !== existing.prefix) ||
      (args.input.yearScope !== undefined && args.input.yearScope !== existing.yearScope);
    if (changesNumbering) {
      const issued = await this.prisma.withTenant(
        (tx) => tx.invoice.count({ where: { seriesId: args.seriesId, sequenceNumber: { gt: 0 } } }),
        args.tenantId,
      );
      if (issued > 0) {
        throw new ConflictException({
          code: 'series_in_use',
          message:
            'La serie ya tiene facturas emitidas: no se puede cambiar su prefijo ni su numeración. Crea una serie nueva.',
        });
      }
    }
    const newPrefix =
      args.input.prefix !== undefined ? args.input.prefix.trim().toUpperCase() : null;
    const updated = await this.prisma.withTenant(async (tx) => {
      await this.lockSeries(tx, args.tenantId);
      if (newPrefix !== null && newPrefix !== existing.prefix) {
        await this.assertPrefixFree(tx, newPrefix, existing.id);
      }
      if (args.input.isDefault === true && !existing.isDefault) {
        // Solo la del mismo emisor: la del negocio no toca la de un propietario.
        await tx.invoiceSeries.updateMany({
          where: {
            isDefault: true,
            ownerId: existing.ownerId,
            isRectification: false,
            id: { not: existing.id },
          },
          data: { isDefault: false },
        });
      }
      return tx.invoiceSeries
        .update({
          where: { id: args.seriesId },
          data: {
            ...(args.input.name !== undefined ? { name: args.input.name.trim() } : {}),
            ...(args.input.prefix !== undefined
              ? { prefix: args.input.prefix.trim().toUpperCase() }
              : {}),
            ...(args.input.yearScope !== undefined ? { yearScope: args.input.yearScope } : {}),
            ...(args.input.isActive !== undefined ? { isActive: args.input.isActive } : {}),
            ...(args.input.isDefault !== undefined ? { isDefault: args.input.isDefault } : {}),
          },
        })
        .catch((err: unknown) => {
          if (this.isUniqueViolation(err)) throw this.uniqueConflict(err);
          throw err;
        });
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice_series.updated',
      entityType: 'InvoiceSeries',
      entityId: updated.id,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /** Con la serie desactivada no se emite. */
  async assertActive(tx: Prisma.TransactionClient, seriesId: string): Promise<void> {
    const series = await tx.invoiceSeries.findUniqueOrThrow({ where: { id: seriesId } });
    if (series.isActive) return;
    throw new ConflictException({
      code: 'invoice_series_inactive',
      message: 'La serie está desactivada',
    });
  }

  /**
   * Reserva el siguiente número en la serie. Atómico: incrementa
   * `next_number` y devuelve el valor que tenía antes. En una serie «por año»
   * cada año lleva su cuenta y empieza por el 1 (`year` = año de la
   * fecha de emisión). Llamado desde `InvoicesService.issue` dentro de su
   * transacción.
   */
  async reserveNextNumber(
    tx: Prisma.TransactionClient,
    seriesId: string,
    year: number,
  ): Promise<{ sequenceNumber: number; series: InvoiceSeries }> {
    await this.assertActive(tx, seriesId);
    // Con la serie bloqueada, dos emisiones a la vez no cogen el mismo número.
    await tx.$queryRaw`SELECT "id" FROM "invoice_series" WHERE "id" = ${seriesId}::uuid FOR NO KEY UPDATE`;
    // En un año distinto del último numerado se sigue por el último número de
    // ese año: el 1 en un año nuevo, y el que toque si la serie se adelantó por
    // una factura con fecha equivocada que luego se anuló.
    const [row] = await tx.$queryRaw<{ next_number: number }[]>`
      UPDATE "invoice_series"
      SET "next_number" = CASE
            WHEN "year_scope" AND "numbering_year" IS DISTINCT FROM ${year}::int THEN (
              SELECT COALESCE(MAX(i."sequence_number"), 0) + 2
              FROM "invoices" i
              WHERE i."series_id" = ${seriesId}::uuid
                AND i."sequence_number" > 0
                AND i."issue_date" >= make_date(${year}::int, 1, 1)
                AND i."issue_date" < make_date(${year}::int + 1, 1, 1)
            )
            ELSE "next_number" + 1
          END,
          "numbering_year" = CASE WHEN "year_scope" THEN ${year}::int ELSE "numbering_year" END,
          "updated_at" = now()
      WHERE "id" = ${seriesId}::uuid
      RETURNING "next_number"`;
    const updated = await tx.invoiceSeries.findUniqueOrThrow({ where: { id: seriesId } });
    return { sequenceNumber: (row?.next_number ?? updated.nextNumber) - 1, series: updated };
  }

  /**
   * Serie de rectificativas del tenant (RD 1619/2012, art. 6: las facturas
   * rectificativas van en una serie propia). Se crea sola la primera vez, con
   * un prefijo que no use ninguna otra serie (los números no pueden chocar).
   */
  async rectificationSeries(
    tx: Prisma.TransactionClient,
    tenantId: string,
    ownerId: string | null = null,
  ): Promise<InvoiceSeries> {
    if (ownerId) return this.ownerSeries(tx, tenantId, ownerId, true);
    const existing = await tx.invoiceSeries.findFirst({
      where: { isRectification: true, isActive: true, ownerId: null },
      orderBy: { createdAt: 'asc' },
    });
    if (existing) return existing;
    // Serializa la creación (dos rectificativas a la vez no crean dos series).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rect_series:${tenantId}`}))`;
    const again = await tx.invoiceSeries.findFirst({
      where: { isRectification: true, isActive: true, ownerId: null },
    });
    if (again) return again;
    const taken = await tx.invoiceSeries.findMany({ select: { prefix: true, code: true } });
    const prefixes = new Set(taken.map((t) => t.prefix.toUpperCase()));
    const codes = new Set(taken.map((t) => t.code.toUpperCase()));
    const prefix = ['R', 'RECT', 'RE'].find((p) => !prefixes.has(p)) ?? `R${taken.length + 1}`;
    let code = 'RECT';
    for (let i = 2; codes.has(code); i++) code = `RECT${i}`;
    return tx.invoiceSeries.create({
      data: {
        tenantId,
        code,
        name: 'Rectificativas',
        prefix,
        yearScope: true,
        isDefault: false,
        isRectification: true,
      },
    });
  }

  /**
   * Serie de un propietario (plan Administrador): la de facturas o la de
   * rectificativas. Se crea sola la primera vez con un prefijo libre
   * (`P1`, `P2`… y `RP1`, `RP2`…) para que sus números no choquen con los
   * del tenant ni con los de otros propietarios.
   */
  async ownerSeries(
    tx: Prisma.TransactionClient,
    tenantId: string,
    ownerId: string,
    rectification = false,
  ): Promise<InvoiceSeries> {
    const where = { ownerId, isRectification: rectification, isActive: true };
    const existing = await tx.invoiceSeries.findFirst({
      where: { ...where, ...(rectification ? {} : { isDefault: true }) },
      orderBy: { createdAt: 'asc' },
    });
    if (existing) return existing;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner_series:${tenantId}`}))`;
    const again = await tx.invoiceSeries.findFirst({ where, orderBy: { createdAt: 'asc' } });
    if (again) return again;
    const owner = await tx.owner.findUniqueOrThrow({
      where: { id: ownerId },
      select: { legalName: true },
    });
    const taken = await tx.invoiceSeries.findMany({ select: { prefix: true, code: true } });
    const prefixes = new Set(taken.map((t) => t.prefix.toUpperCase()));
    const codes = new Set(taken.map((t) => t.code.toUpperCase()));
    const base = rectification ? 'RP' : 'P';
    let n = 1;
    while (prefixes.has(`${base}${n}`) || codes.has(`${base}${n}`)) n++;
    return tx.invoiceSeries.create({
      data: {
        tenantId,
        ownerId,
        code: `${base}${n}`,
        name: `${rectification ? 'Rectificativas' : 'Facturas'} de ${owner.legalName}`.slice(
          0,
          120,
        ),
        prefix: `${base}${n}`,
        yearScope: true,
        isDefault: !rectification,
        isRectification: rectification,
      },
    });
  }

  /**
   * Formato del invoice_number a partir de prefix + año + sequence. El año es
   * el de la fecha de emisión (no el reloj del servidor).
   */
  formatInvoiceNumber(series: InvoiceSeries, sequence: number, issueDate: Date): string {
    const year = issueDate.getUTCFullYear();
    const seq = String(sequence).padStart(5, '0');
    if (series.yearScope) {
      return `${series.prefix}/${year}/${seq}`;
    }
    return `${series.prefix}/${seq}`;
  }

  private async findOrThrow(tenantId: string, seriesId: string): Promise<InvoiceSeries> {
    const row = await this.prisma.withTenant(
      (tx) => tx.invoiceSeries.findUnique({ where: { id: seriesId } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'invoice_series_not_found',
        message: 'Serie no encontrada',
      });
    }
    return row;
  }

  private toDto(row: InvoiceSeries): InvoiceSeriesDto {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      prefix: row.prefix,
      yearScope: row.yearScope,
      nextNumber: row.nextNumber,
      facilityId: row.facilityId,
      isActive: row.isActive,
      isDefault: row.isDefault,
      isRectification: row.isRectification,
      ownerId: row.ownerId,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * Serializa las altas y cambios de series del tenant: dos peticiones a la
   * vez no pueden coger el mismo prefijo ni dejar dos series por defecto.
   */
  private async lockSeries(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice_series:${tenantId}`}))`;
  }

  /**
   * El prefijo forma el número de la factura: dos series con el mismo
   * prefijo darían el mismo número (y la segunda no podría emitir). Cuenta
   * cualquier serie del tenant, también las de propietarios y las
   * desactivadas (pueden tener facturas emitidas).
   */
  private async assertPrefixFree(
    tx: Prisma.TransactionClient,
    prefix: string,
    exceptId?: string,
  ): Promise<void> {
    const clash = await tx.invoiceSeries.findFirst({
      where: {
        prefix: insensitiveEquals(prefix),
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { code: true, name: true },
    });
    if (clash) {
      throw new ConflictException({
        code: 'invoice_series_prefix_taken',
        message: `El prefijo ${prefix} ya lo usa la serie ${clash.code} (${clash.name}): los números de factura se repetirían. Elige otro.`,
      });
    }
  }

  /** P2002 al guardar una serie: el código repetido o dos series por defecto. */
  private uniqueConflict(err: unknown): ConflictException {
    const target = (err as { meta?: { target?: unknown } }).meta?.target;
    const text = Array.isArray(target) ? target.join(',') : String(target ?? '');
    if (/default/i.test(text)) {
      return new ConflictException({
        code: 'invoice_series_default_conflict',
        message: 'Otra serie acaba de marcarse como la de por defecto. Recarga y vuelve a probar.',
      });
    }
    return new ConflictException({
      code: 'invoice_series_code_taken',
      message: 'Ya existe una serie con ese código',
    });
  }

  private isUniqueViolation(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'P2002'
    );
  }
}
