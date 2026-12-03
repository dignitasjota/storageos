import { createHash } from 'node:crypto';

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  IMPORT_COLUMN_IGNORE,
  ImportColumnMapError,
  importHeadersKey,
  matchImportColumns,
  normalizeImportHeader,
  type ImportColumnMappingDto,
  type ImportColumnMappingSavedDto,
  type ImportFieldDef,
} from '@storageos/shared';

import { PrismaService } from '../database/prisma.service';

import { importAliases } from './import-engine';

import type { Prisma } from '@storageos/database';

/** Columnas de un fichero ya relacionadas con los campos del importador. */
export interface ResolvedImportColumns<F extends string> {
  fieldByColumn: Map<string, F>;
  mapping: ImportColumnMappingDto;
}

/**
 * Relación entre las columnas del fichero y los campos de cada importador:
 * aplica la que manda el usuario (`columnMap`) o, si no manda ninguna, la que
 * el negocio guardó con un fichero de las mismas cabeceras; el resto se casa
 * por alias. Al importar se guarda la relación usada.
 */
@Injectable()
export class ImportColumnMappingsService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve<F extends string>(args: {
    tenantId: string;
    importer: string;
    columns: string[];
    records: Record<string, string>[];
    fields: readonly ImportFieldDef[];
    aliases: Record<string, F>;
    columnMap?: Record<string, string> | null;
  }): Promise<ResolvedImportColumns<F>> {
    const aliases = importAliases(args.fields, args.aliases);
    let columnMap = args.columnMap ?? null;
    let mapSource: 'manual' | 'saved' = 'manual';
    if (!columnMap) {
      const saved = await this.findSaved(args.tenantId, args.importer, args.columns, args.fields);
      if (saved) {
        columnMap = saved;
        mapSource = 'saved';
      }
    }
    try {
      return matchImportColumns({
        columns: args.columns,
        records: args.records,
        fields: args.fields,
        aliases,
        columnMap,
        mapSource,
      });
    } catch (err) {
      if (err instanceof ImportColumnMapError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      throw err;
    }
  }

  /**
   * Guarda la relación usada en una importación para este juego de cabeceras.
   * Solo si el usuario la eligió (o se usó una guardada): con alias puros no
   * hay nada que recordar.
   */
  async remember(args: {
    tenantId: string;
    importer: string;
    columns: string[];
    mapping: ImportColumnMappingDto;
    userId?: string | null;
  }): Promise<void> {
    const chosen = args.mapping.columns.some((c) => c.source === 'manual' || c.source === 'saved');
    if (!chosen || args.columns.length === 0) return;
    const stored: Record<string, string> = {};
    for (const c of args.mapping.columns) {
      stored[normalizeImportHeader(c.column)] = c.field ?? IMPORT_COLUMN_IGNORE;
    }
    const headersKey = this.hash(importHeadersKey(args.columns));
    await this.prisma.withTenant(
      (tx) =>
        tx.importColumnMapping.upsert({
          where: {
            tenantId_importer_headersKey: {
              tenantId: args.tenantId,
              importer: args.importer,
              headersKey,
            },
          },
          create: {
            tenantId: args.tenantId,
            importer: args.importer,
            headersKey,
            headers: args.columns.slice(0, 200),
            columnMap: stored as Prisma.InputJsonValue,
            updatedByUserId: args.userId ?? null,
          },
          update: {
            headers: args.columns.slice(0, 200),
            columnMap: stored as Prisma.InputJsonValue,
            updatedByUserId: args.userId ?? null,
          },
        }),
      args.tenantId,
    );
  }

  async list(tenantId: string, importer?: string): Promise<ImportColumnMappingSavedDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.importColumnMapping.findMany({
          where: importer ? { importer } : {},
          orderBy: { updatedAt: 'desc' },
          take: 100,
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      importer: r.importer,
      headers: r.headers,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async remove(tenantId: string, id: string): Promise<void> {
    const { count } = await this.prisma.withTenant(
      (tx) => tx.importColumnMapping.deleteMany({ where: { id } }),
      tenantId,
    );
    if (count === 0) {
      throw new NotFoundException({
        code: 'column_mapping_not_found',
        message: 'No hay ninguna relación de columnas guardada con ese id',
      });
    }
  }

  /** Relación guardada para estas cabeceras, traducida a las del fichero. */
  private async findSaved(
    tenantId: string,
    importer: string,
    columns: string[],
    fields: readonly ImportFieldDef[],
  ): Promise<Record<string, string> | null> {
    if (columns.length === 0) return null;
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.importColumnMapping.findUnique({
          where: {
            tenantId_importer_headersKey: {
              tenantId,
              importer,
              headersKey: this.hash(importHeadersKey(columns)),
            },
          },
          select: { columnMap: true },
        }),
      tenantId,
    );
    if (!row || typeof row.columnMap !== 'object' || row.columnMap === null) return null;
    const stored = row.columnMap as Record<string, unknown>;
    const valid = new Set(fields.map((f) => f.key));
    const used = new Set<string>();
    const out: Record<string, string> = {};
    for (const column of columns) {
      const target = stored[normalizeImportHeader(column)];
      if (typeof target !== 'string') continue;
      if (target === IMPORT_COLUMN_IGNORE) {
        out[column] = target;
      } else if (valid.has(target) && !used.has(target)) {
        // El catálogo puede haber cambiado desde que se guardó: lo que ya no
        // existe se ignora y esa columna vuelve a casarse por alias.
        out[column] = target;
        used.add(target);
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  private hash(key: string): string {
    return createHash('sha256').update(key).digest('hex');
  }
}
