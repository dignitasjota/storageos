import { createHash } from 'node:crypto';

import { Injectable, NotFoundException } from '@nestjs/common';

import { ContractsService } from '../contracts/contracts.service';
import { CustomersService } from '../customers/customers.service';
import { PrismaService } from '../database/prisma.service';
import { ExpensesService } from '../expenses/expenses.service';
import { UnitsService } from '../facilities/units.service';
import { LeadsService } from '../leads/leads.service';

import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import type { RequestMeta } from '../auth/auth.service';
import type { ImportCommitDto, ImportPreviewDto, ImportUndoResultDto } from '@storageos/shared';

export type BatchImporter = 'customers' | 'units' | 'contracts' | 'leads' | 'expenses';

const hashOf = (csv: string) => createHash('sha256').update(csv).digest('hex');

/**
 * Lo que queda de cada importación: avisa si el fichero se repite y permite
 * deshacerla con las mismas reglas con las que se borra a mano (lo que ya se
 * está usando se queda).
 */
@Injectable()
export class ImportBatchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
    private readonly units: UnitsService,
    private readonly contracts: ContractsService,
    private readonly leads: LeadsService,
    private readonly expenses: ExpensesService,
  ) {}

  async warnRepeated<T extends ImportPreviewDto>(
    tenantId: string,
    importer: BatchImporter,
    csv: string,
    preview: T,
  ): Promise<T> {
    const batch = await this.prisma.withTenant(
      (tx) =>
        tx.importBatch.findFirst({
          where: { tenantId, importer, fileHash: hashOf(csv), undoneAt: null },
          orderBy: { createdAt: 'desc' },
        }),
      tenantId,
    );
    return batch
      ? {
          ...preview,
          repeatedFile: {
            createdAt: batch.createdAt.toISOString(),
            created: batch.createdCount,
          },
        }
      : preview;
  }

  async record<T extends ImportCommitDto>(
    user: AuthenticatedUser,
    importer: BatchImporter,
    csv: string,
    result: T,
  ): Promise<T> {
    const createdIds = result.rows.flatMap((r) => (r.status === 'created' && r.id ? [r.id] : []));
    if (createdIds.length === 0) return result;
    const batch = await this.prisma.withTenant(
      (tx) =>
        tx.importBatch.create({
          data: {
            tenantId: user.tenantId,
            importer,
            fileHash: hashOf(csv),
            createdIds,
            createdCount: createdIds.length,
            createdByUserId: user.sub,
          },
        }),
      user.tenantId,
    );
    return { ...result, undoBatchId: batch.id };
  }

  async undo(
    user: AuthenticatedUser,
    batchId: string,
    meta: RequestMeta,
  ): Promise<ImportUndoResultDto> {
    const { tenantId } = user;
    const batch = await this.prisma.withTenant(
      (tx) => tx.importBatch.findFirst({ where: { id: batchId, tenantId, undoneAt: null } }),
      tenantId,
    );
    if (!batch) {
      throw new NotFoundException({
        code: 'import_batch_not_found',
        message: 'Esa importación no existe o ya se deshizo',
      });
    }
    const kept: ImportUndoResultDto['kept'] = [];
    let undone = 0;
    // De la última a la primera: lo creado después puede apoyarse en lo anterior.
    for (const id of [...batch.createdIds].reverse()) {
      try {
        await this.remove(batch.importer as BatchImporter, id, user, meta);
        undone += 1;
      } catch (err) {
        kept.push({ id, reason: err instanceof Error ? err.message : 'No se ha podido quitar' });
      }
    }
    await this.prisma.withTenant(
      (tx) =>
        tx.importBatch.update({
          where: { id: batch.id },
          data: {
            createdIds: kept.map((k) => k.id),
            ...(kept.length === 0 ? { undoneAt: new Date() } : {}),
          },
        }),
      tenantId,
    );
    return { undone, kept };
  }

  private async remove(
    importer: BatchImporter,
    id: string,
    user: AuthenticatedUser,
    meta: RequestMeta,
  ): Promise<void> {
    const { tenantId, sub: userId } = user;
    const facilityScope = user.facilityScope ?? null;
    switch (importer) {
      case 'customers':
        return this.customers.softDelete({ tenantId, userId, customerId: id, meta });
      case 'units':
        return this.units.delete({ tenantId, userId, unitId: id, meta, facilityScope });
      case 'leads':
        return this.leads.remove({ tenantId, userId, id, meta });
      case 'expenses':
        return this.expenses.remove(tenantId, id, facilityScope);
      case 'contracts': {
        // Solo los borradores: uno ya firmado no se deshace desde aquí.
        const contract = await this.prisma.withTenant(
          (tx) => tx.contract.findFirst({ where: { id, tenantId }, select: { status: true } }),
          tenantId,
        );
        if (!contract || contract.status === 'cancelled') return;
        if (contract.status !== 'draft') throw new Error('El contrato ya no es un borrador');
        await this.contracts.cancel({
          tenantId,
          userId,
          contractId: id,
          facilityScope,
          input: { reason: 'Importación deshecha' },
          meta,
        });
      }
    }
  }
}
