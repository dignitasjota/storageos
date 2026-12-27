import { ENCRYPTED_COLUMNS, type EncryptedColumn } from './encrypted-columns';
import { isSealedSecret, TELEGRAM_WEBHOOK_AAD } from './telegram-webhook-secret';

import type { CryptoService } from './crypto.service';
import type { PrismaClient } from '@storageos/database';

export interface ReencryptColumnReport {
  column: string;
  /** Cifrados con otra clave (cambiados con `apply`). */
  pending: number;
  /** Ya estaban con la clave activa. */
  current: number;
  /** Filas (por su clave primaria) que no se han podido descifrar. */
  failed: string[];
}

export interface ReencryptReport {
  columns: ReencryptColumnReport[];
  /** Columnas fuera de la lista con valores que parecen cifrados. */
  unknown: string[];
}

export interface ReencryptOptions {
  apply: boolean;
  /** Deja además el secreto de Telegram en claro, como lo lee una versión anterior. */
  forPreviousVersion?: boolean;
}

const BATCH = 500;
const ENVELOPE_SQL =
  '^(enc:)?(v2\\.[A-Za-z0-9_-]+\\.)?[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$';

/**
 * Pasa a la clave activa todo lo cifrado. Se puede repetir e interrumpir; para
 * deshacerlo, se vuelve a ejecutar con la clave anterior como activa. Cada fila
 * solo se cambia si sigue igual que cuando se leyó.
 */
export async function reencryptSecrets(
  db: PrismaClient,
  crypto: CryptoService,
  options: ReencryptOptions,
): Promise<ReencryptReport> {
  const columns: ReencryptColumnReport[] = [];
  for (const spec of ENCRYPTED_COLUMNS) {
    columns.push(
      await walk(db, spec, options.apply, (value, row) => {
        const prefix = spec.prefix ?? '';
        // Vaciado al anonimizar, o XML antiguo sin cifrar.
        if (!value || !value.startsWith(prefix)) return null;
        const envelope = value.slice(prefix.length);
        if (crypto.isCurrent(envelope)) return value;
        return prefix + crypto.reencryptString(envelope, spec.aad(row));
      }),
    );
  }

  columns.push(
    await walk(
      db,
      { table: 'platform_telegram_settings', column: 'webhook_secret', aad: () => '' },
      options.apply,
      (value) => {
        if (!value) return null;
        const sealed = isSealedSecret(value);
        if (options.forPreviousVersion) {
          return sealed ? crypto.decryptString(value, TELEGRAM_WEBHOOK_AAD) : value;
        }
        if (!sealed) return crypto.encryptString(value, TELEGRAM_WEBHOOK_AAD);
        return crypto.isCurrent(value)
          ? value
          : crypto.reencryptString(value, TELEGRAM_WEBHOOK_AAD);
      },
    ),
  );

  return { columns, unknown: await unknownColumns(db) };
}

/** Recorre una columna; `next` devuelve el valor nuevo, el mismo o null (se salta). */
async function walk(
  db: PrismaClient,
  spec: EncryptedColumn,
  apply: boolean,
  next: (value: string, row: Record<string, string | null>) => string | null,
): Promise<ReencryptColumnReport> {
  const { table, column, bytes } = spec;
  const pk = spec.pk ?? 'id';
  const report: ReencryptColumnReport = {
    column: `${table}.${column}`,
    pending: 0,
    current: 0,
    failed: [],
  };
  // Los nombres salen de la lista de este fichero, nunca de fuera.
  const select = [
    `"${pk}"::text AS "_pk"`,
    `"${column}" AS "_value"`,
    ...(spec.context ?? []).map((c) => `"${c}"::text AS "${c}"`),
  ].join(', ');

  let after = '';
  for (;;) {
    const rows = await db.$queryRawUnsafe<
      (Record<string, string | null> & { _pk: string; _value: string | Uint8Array })[]
    >(
      `SELECT ${select} FROM "${table}"
       WHERE "${column}" IS NOT NULL AND "${pk}"::text > $1
       ORDER BY "${pk}"::text LIMIT ${BATCH}`,
      after,
    );
    for (const row of rows) {
      const stored = bytes
        ? Buffer.from(row._value as Uint8Array).toString('utf8')
        : (row._value as string);
      let value: string | null;
      try {
        value = next(stored, row);
      } catch {
        report.failed.push(row._pk);
        continue;
      }
      if (value === null) continue;
      if (value === stored) {
        report.current++;
        continue;
      }
      report.pending++;
      if (!apply) continue;
      await db.$executeRawUnsafe(
        `UPDATE "${table}" SET "${column}" = $1 WHERE "${pk}"::text = $2 AND "${column}" = $3`,
        bytes ? Buffer.from(value, 'utf8') : value,
        row._pk,
        bytes ? Buffer.from(row._value as Uint8Array) : row._value,
      );
    }
    const last = rows.at(-1);
    if (!last || rows.length < BATCH) return report;
    after = last._pk;
  }
}

/** Red de seguridad antes de retirar una clave: algo cifrado que no esté en la lista. */
async function unknownColumns(db: PrismaClient): Promise<string[]> {
  const known = new Set(ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`));
  known.add('platform_telegram_settings.webhook_secret');
  const candidates = await db.$queryRawUnsafe<{ table: string; column: string }[]>(
    `SELECT c.table_name AS "table", c.column_name AS "column"
     FROM information_schema.columns c
     JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND c.data_type IN ('text', 'character varying')`,
  );
  const found: string[] = [];
  for (const { table, column } of candidates) {
    const name = `${table}.${column}`;
    if (known.has(name)) continue;
    const hit = await db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM "${table}" WHERE "${column}" ~ $1 LIMIT 1`,
      ENVELOPE_SQL,
    );
    if (hit.length > 0) found.push(name);
  }
  return found;
}
