import { z } from 'zod';

import { ImportCommitSchema, ImportPreviewSchema } from '../imports';

import type { ImportCommitDto } from '../imports';

// ============================================================================
// Saldos pendientes del sistema anterior (migración desde SpaceManager u otro)
// ============================================================================
//
// Un saldo anterior es lo que un inquilino debe de una factura emitida en el
// programa anterior. Se guarda como documento `invoices.kind = 'legacy_balance'`
// para cobrarlo con todo lo de siempre (Deudores, remesas SEPA, caja, portal…),
// pero no es una factura nuestra: sin numeración fiscal ni Veri*Factu, fuera de
// los libros de IVA, del 303/347, de Holded, de lo facturado y de la cuenta de
// resultados. Un saldo a favor del inquilino se importa como saldo a favor del
// contrato (`contracts.credit_balance`), que descuenta la siguiente factura.

export const LEGACY_BALANCE_KIND = 'legacy_balance' as const;

/** Documentos que son deuda cobrable del inquilino: facturas y saldos anteriores. */
export const RECEIVABLE_INVOICE_KINDS = ['invoice', 'legacy_balance'] as const;

/** Programa de origen por defecto. */
export const LEGACY_DEFAULT_SOURCE = 'SpaceManager';

/** Concepto cuando el fichero no lo trae. */
export const LEGACY_DEFAULT_CONCEPT = 'Saldo pendiente del sistema anterior';

/** «Anular saldo»: siempre con motivo (queda en el registro). */
export const CancelLegacyBalanceSchema = z.object({
  reason: z.string().trim().min(3, 'Indica el motivo').max(500),
});
export type CancelLegacyBalanceInput = z.infer<typeof CancelLegacyBalanceSchema>;

/** Activar o pausar los recordatorios y cobros automáticos de un saldo anterior. */
export const SetInvoiceRemindersSchema = z.object({
  enabled: z.boolean(),
});
export type SetInvoiceRemindersInput = z.infer<typeof SetInvoiceRemindersSchema>;

/** Activar los recordatorios de todos los saldos de un lote (o de todos). */
export const EnableLegacyRemindersSchema = z.object({
  importId: z.string().uuid().optional(),
});
export type EnableLegacyRemindersInput = z.infer<typeof EnableLegacyRemindersSchema>;

/** Programa del que vienen los saldos (por defecto SpaceManager). */
const legacySourceField = z.string().trim().min(1).max(60).optional();

/** `POST /imports/legacy-balances/preview`: el de siempre + el programa de origen. */
export const LegacyBalancesPreviewSchema = ImportPreviewSchema.extend({
  source: legacySourceField,
});
export type LegacyBalancesPreviewInput = z.infer<typeof LegacyBalancesPreviewSchema>;

/** `POST /imports/legacy-balances/commit`. */
export const LegacyBalancesCommitSchema = ImportCommitSchema.extend({
  source: legacySourceField,
});
export type LegacyBalancesCommitInput = z.infer<typeof LegacyBalancesCommitSchema>;

/** `POST /imports/legacy-balances/commit`: el resultado de siempre + el lote creado. */
export interface LegacyBalanceImportCommitDto extends ImportCommitDto {
  /** Lote creado (null si no se importó nada). Sirve para deshacerlo. */
  importId: string | null;
}

/** Un lote de saldos importados. */
export interface LegacyBalanceImportDto {
  id: string;
  source: string;
  createdAt: string;
  createdByName: string | null;
  debtsCount: number;
  debtsTotal: number;
  creditsCount: number;
  creditsTotal: number;
  /** Lo que queda pendiente de cobro de sus saldos (0 si están todos cobrados o anulados). */
  pendingTotal: number;
  /** Saldos del lote con algún cobro (no se puede deshacer entero). */
  withPayments: number;
  /** Saldos del lote con los recordatorios pausados. */
  remindersPaused: number;
  undoneAt: string | null;
}

/** `POST /imports/legacy-balances/:importId/undo`. */
export interface LegacyBalanceUndoResultDto {
  /** Saldos borrados. */
  removed: number;
  /** Saldos que no se tocan porque ya tienen cobros, remesas o un plan de pago. */
  kept: number;
  /** Saldos a favor restados de su contrato. */
  creditsReverted: number;
  /** Saldos a favor que ya se gastaron (no se restan). */
  creditsKept: number;
}

/**
 * Importe de un fichero de otro programa: «1.234,56», «1,234.56», «-50»,
 * «50 €», «(50)» (negativo de contabilidad). Null si no es un número.
 */
export function parseLegacyAmount(value: string | undefined | null): number | null {
  if (value == null) return null;
  let v = String(value).trim();
  if (!v) return null;
  let negative = false;
  if (/^\(.*\)$/.test(v)) {
    negative = true;
    v = v.slice(1, -1);
  }
  v = v.replace(/[€\s]|EUR/gi, '');
  if (v.startsWith('-')) {
    negative = !negative;
    v = v.slice(1);
  } else if (v.endsWith('-')) {
    negative = !negative;
    v = v.slice(0, -1);
  }
  if (v.startsWith('+')) v = v.slice(1);
  const lastDot = v.lastIndexOf('.');
  const lastComma = v.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // El separador que va último es el decimal.
    if (lastComma > lastDot) v = v.replace(/\./g, '').replace(',', '.');
    else v = v.replace(/,/g, '');
  } else if (lastComma >= 0) {
    // Solo coma: decimal, salvo que agrupe miles («1,234,567»).
    v = /^\d{1,3}(,\d{3}){2,}$/.test(v) ? v.replace(/,/g, '') : v.replace(',', '.');
  } else if (lastDot >= 0 && /^\d{1,3}(\.\d{3})+$/.test(v)) {
    // «1.234» o «12.345.678»: puntos de miles.
    v = v.replace(/\./g, '');
  }
  if (!/^\d+(\.\d+)?$/.test(v)) return null;
  const n = Math.round(Number(v) * 100) / 100;
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/**
 * Número interno de un saldo anterior (único por negocio): `SA-<número
 * original>` o, sin número, `SA-<n>`. `taken` = los que ya existen.
 */
export function legacyBalanceNumber(legacyNumber: string | null, taken: Set<string>): string {
  const clean = (legacyNumber ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const base = clean ? `SA-${clean}` : 'SA';
  if (clean && !taken.has(base)) return base;
  for (let i = clean ? 2 : 1; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Texto de la factura original en concepto, remesas y PDF. */
export function legacyBalanceLabel(legacy: {
  number: string | null;
  issueDate: string | null;
  source: string | null;
}): string {
  const source = legacy.source || 'sistema anterior';
  if (!legacy.number) return `Saldo pendiente (${source})`;
  return `Factura ${legacy.number} (${source})`;
}
