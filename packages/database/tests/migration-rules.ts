/**
 * Reglas de las migraciones nuevas (docs/MIGRACIONES.md). Las aplica
 * `migration-rules.test.ts`; aquí solo está la lógica.
 */

/** Las que ya existían al fijar las reglas: aplicadas en producción, no se tocan. */
export const BASELINE = '20270723100000_automation_run_idempotency';

/** Marcas repetidas que ya están aplicadas. */
export const KNOWN_DUPLICATE_TIMESTAMPS = ['20270210100000', '20270402100000', '20270622100000'];

/** Tablas que crecen con el uso: aquí un bloqueo se nota. */
export const LARGE_TABLES = [
  'access_logs',
  'audit_logs',
  'communications',
  'contract_events',
  'contracts',
  'customers',
  'invoice_items',
  'invoices',
  'notifications',
  'payments',
  'platform_email_logs',
  'security_events',
  'seo_gsc_metrics',
  'units',
  'web_events',
  'webhook_deliveries',
  'whatsapp_messages',
];

const EXEMPTION = /^--[ \t]*migracion-segura:[ \t]*\S.{10,}$/m;
const NAME = /^\d{14}_[a-z0-9_]+$/;

const ident = String.raw`(?:"?public"?\.)?"?([a-z0-9_]+)"?`;

function statements(sql: string): string[] {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

const match = (statement: string, pattern: string): string | null =>
  new RegExp(pattern, 'i').exec(statement)?.[1]?.toLowerCase() ?? null;

export function checkName(name: string, latestInBase: string): string[] {
  if (!NAME.test(name)) return [`${name}: el nombre es AAAAMMDDhhmmss_en_minusculas`];
  if (name.slice(0, 14) <= latestInBase.slice(0, 14)) {
    return [
      `${name}: tiene que ir después de ${latestInBase} (el prefijo es un contador, no la fecha de hoy)`,
    ];
  }
  return [];
}

export function checkSql(name: string, sql: string): string[] {
  const list = statements(sql);
  const problems: string[] = [];
  const concurrently = list.filter((s) => /\bCONCURRENTLY\b/i.test(s));
  if (concurrently.length > 0 && list.length > 1) {
    problems.push(`${name}: un índice CONCURRENTLY va solo en su migración`);
  }
  if (EXEMPTION.test(sql)) return problems;

  const created = new Set(
    list.map((s) => match(s, String.raw`^CREATE TABLE (?:IF NOT EXISTS )?${ident}`)),
  );
  let touchesExisting = false;
  if (
    list.some((s) => /\bNOT VALID\b/i.test(s)) &&
    list.some((s) => /\bVALIDATE CONSTRAINT\b/i.test(s))
  ) {
    problems.push(`${name}: VALIDATE CONSTRAINT va en otra migración que NOT VALID`);
  }
  for (const statement of list) {
    const altered = match(statement, String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${ident}`);
    const indexed = match(
      statement,
      String.raw`^CREATE (?:UNIQUE )?INDEX .*? ON (?:ONLY )?${ident}`,
    );
    const written =
      match(statement, String.raw`\bUPDATE (?:ONLY )?${ident} (?:AS \w+ )?SET\b`) ??
      match(statement, String.raw`\bDELETE FROM (?:ONLY )?${ident}`);
    const table = altered ?? indexed ?? written;
    if (!table || created.has(table)) continue;
    if (!(indexed && /\bCONCURRENTLY\b/i.test(statement))) touchesExisting = true;
    if (!LARGE_TABLES.includes(table)) continue;

    if (indexed && !/\bCONCURRENTLY\b/i.test(statement)) {
      problems.push(`${name}: índice sobre ${table} sin CONCURRENTLY`);
    }
    if (altered && /\bADD\b.*\b(FOREIGN KEY|CHECK ?\()/i.test(statement)) {
      if (!/\bNOT VALID\b/i.test(statement)) {
        problems.push(`${name}: clave ajena o CHECK sobre ${table} sin NOT VALID`);
      }
    }
    if (altered && /\b(SET NOT NULL|SET DATA TYPE|ALTER COLUMN \S+ TYPE)\b/i.test(statement)) {
      problems.push(`${name}: cambia una columna de ${table} recorriendo la tabla entera`);
    }
    if (written && !altered) {
      problems.push(`${name}: rellena o borra filas de ${table} (va por lotes en el worker)`);
    }
  }
  if (touchesExisting && !/\bSET (?:LOCAL )?lock_timeout\b/i.test(sql)) {
    problems.push(`${name}: toca tablas que ya existen sin SET lock_timeout`);
  }
  return problems;
}
