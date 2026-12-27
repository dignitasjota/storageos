import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';

import { claimAlert } from '../admin/alert-state';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import { orphanFolderOf, referenceToken, type OrphanBucket } from './orphan-files.rules';

import type { Env } from '../../config/env.schema';

/** Un fichero más reciente no se toca: puede estar a medio guardar. */
export const ORPHAN_MIN_AGE_DAYS = 7;
/** Como mucho se borran estos por pasada. */
const MAX_DELETIONS = 1000;
/** Con más huérfanos que estos y que la mitad de lo revisado, no se borra nada. */
const SUSPICIOUS_COUNT = 50;
const SUSPICIOUS_RATIO = 0.5;
const MAX_LOG_LINES = 2000;
const ALERT_EVERY_MINUTES = 7 * 24 * 60;

export interface OrphanFile {
  bucket: OrphanBucket;
  key: string;
  folder: string;
  bytes: number;
}

export interface OrphanReport {
  scanned: number;
  orphans: OrphanFile[];
  deleted: number;
  /** `list`: solo informar; `suspicious`: demasiados, no se ha borrado nada. */
  mode: 'list' | 'delete' | 'suspicious';
}

/**
 * Ficheros subidos al almacén que ninguna fila de la base de datos menciona.
 *
 * Borrar un fichero en uso no tiene arreglo, así que en la duda se conserva: se
 * busca en TODAS las columnas de texto y JSON de la base de datos (no en una
 * lista de columnas que habría que mantener) y, salvo que
 * `ORPHAN_CLEANUP_DELETE=true`, solo se listan.
 */
@Injectable()
export class OrphanFilesService {
  private readonly logger = new Logger(OrphanFilesService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async run(
    options: { now?: Date; delete?: boolean; only?: (key: string) => boolean } = {},
  ): Promise<OrphanReport> {
    const now = options.now ?? new Date();
    const wantsDelete =
      options.delete ?? this.config.get('ORPHAN_CLEANUP_DELETE', { infer: true }) === true;
    const candidates = await this.candidates(
      new Date(now.getTime() - ORPHAN_MIN_AGE_DAYS * 86_400_000),
      options.only,
    );
    const used = await this.referencedTokens(candidates.map((c) => referenceToken(c.key)));
    const orphans = candidates.filter((c) => !used.has(referenceToken(c.key)));

    const suspicious =
      orphans.length > SUSPICIOUS_COUNT && orphans.length > candidates.length * SUSPICIOUS_RATIO;
    const report: OrphanReport = {
      scanned: candidates.length,
      orphans,
      deleted: 0,
      mode: !wantsDelete ? 'list' : suspicious ? 'suspicious' : 'delete',
    };
    if (report.mode === 'delete') {
      for (const orphan of orphans.slice(0, MAX_DELETIONS)) {
        await this.files.deleteObjects(orphan.bucket, [orphan.key]);
        report.deleted += 1;
      }
    }
    this.log(report);
    if (orphans.length > 0 && report.mode !== 'delete') await this.notify(report);
    return report;
  }

  private async candidates(
    before: Date,
    only: ((key: string) => boolean) | undefined,
  ): Promise<OrphanFile[]> {
    // Solo carpetas de negocios que existen en ESTA base de datos: si el almacén
    // se comparte o la base es otra, lo ajeno no se toca.
    const tenants = new Set(
      (await this.admin.tenant.findMany({ select: { id: true } })).map((t) => t.id),
    );
    const found: OrphanFile[] = [];
    for (const bucket of ['uploads', 'public', 'plans'] as const) {
      for await (const object of this.files.listObjects(bucket)) {
        if (object.lastModified >= before || (only && !only(object.key))) continue;
        const folder = orphanFolderOf(bucket, object.key);
        if (!folder || (folder.tenantId && !tenants.has(folder.tenantId))) continue;
        found.push({ bucket, key: object.key, folder: folder.name, bytes: object.size });
      }
    }
    return found;
  }

  /** De los nombres dados, cuáles aparecen en alguna columna de la base de datos. */
  private async referencedTokens(tokens: string[]): Promise<Set<string>> {
    const pending = new Set(tokens);
    const found = new Set<string>();
    if (pending.size === 0) return found;
    const columns = await this.admin.$queryRaw<Array<{ table: string; column: string }>>`
      SELECT c.relname::text AS "table", a.attname::text AS "column"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type e ON e.oid = t.typelem
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND a.attnum > 0 AND NOT a.attisdropped
        AND (t.typcategory = 'S' OR t.typname IN ('json', 'jsonb')
          OR (t.typcategory = 'A' AND (e.typcategory = 'S' OR e.typname IN ('json', 'jsonb'))))`;
    if (columns.length === 0) throw new Error('No se ha podido leer el catálogo de columnas');
    const quote = (name: string) => Prisma.raw(`"${name.replace(/"/g, '""')}"`);
    // Una consulta por tabla, con sus columnas juntas.
    const tables = new Map<string, Prisma.Sql[]>();
    for (const { table, column } of columns) {
      tables.set(table, [...(tables.get(table) ?? []), Prisma.sql`${quote(column)}::text`]);
    }
    for (const [table, values] of tables) {
      if (pending.size === 0) break;
      // `row_security = off`: si las políticas fueran a ocultar filas, la
      // consulta falla en vez de devolver menos (y dar por huérfano lo usado).
      const [, rows] = await this.admin.$transaction([
        this.admin.$executeRaw`SET LOCAL row_security = off`,
        this.admin.$queryRaw<Array<{ token: string }>>`
          WITH v AS MATERIALIZED (
            SELECT array_to_string(ARRAY[${Prisma.join(values)}], chr(10)) AS v FROM ${quote(table)}
          )
          SELECT x.token FROM unnest(${[...pending]}::text[]) AS x(token)
          WHERE EXISTS (SELECT 1 FROM v WHERE strpos(v.v, x.token) > 0)`,
      ]);
      for (const { token } of rows) {
        pending.delete(token);
        found.add(token);
      }
    }
    return found;
  }

  private log(report: OrphanReport): void {
    const bytes = report.orphans.reduce((sum, o) => sum + o.bytes, 0);
    this.logger.log(
      `[huerfanos] modo ${report.mode}: ${report.scanned} revisados, ${report.orphans.length} sin uso (${Math.ceil(bytes / 1024)} KB), ${report.deleted} borrados`,
    );
    if (report.mode === 'suspicious') {
      this.logger.error(
        '[huerfanos] demasiados ficheros sin uso: no se borra nada. Comprueba que la base de datos es la de este almacén.',
      );
    }
    for (const o of report.orphans.slice(0, MAX_LOG_LINES)) {
      this.logger.log(`[huerfanos] ${o.folder}: ${o.bucket}/${o.key} (${o.bytes} B)`);
    }
  }

  private async notify(report: OrphanReport): Promise<void> {
    if (!(await claimAlert(this.admin, 'orphan_files', 'summary', ALERT_EVERY_MINUTES))) return;
    const mb = report.orphans.reduce((sum, o) => sum + o.bytes, 0) / 1024 / 1024;
    await this.admin.superAdminNotification.create({
      data: {
        type: 'storage.orphan_files',
        title: `${report.orphans.length} ficheros subidos sin usar (${mb.toFixed(1)} MB)`,
        body: 'No se ha borrado nada. La lista está en el registro del worker («[huerfanos]»).',
        link: '/admin/usage',
      },
    });
  }
}
