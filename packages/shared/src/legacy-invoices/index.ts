import { z } from 'zod';

import { ImportCommitSchema, ImportPreviewSchema } from '../imports/schemas';

import type { LegacyInvoiceStatus } from './parse';
import type { ImportCommitDto } from '../imports/types';

export * from './parse';

/**
 * Histórico de facturación de otro programa, de solo consulta. Va aparte de las
 * facturas: no suma a la deuda, ni a lo facturado, ni a los libros. La deuda
 * que quedara la llevan los saldos importados.
 */

/** Opciones propias de la importación del histórico (además de las comunes). */
const legacyImportOptions = {
  /** Programa de origen; si falta, el de la columna del fichero o «Sistema anterior». */
  sourceSystem: z.string().trim().min(1).max(60).optional(),
  /** El mismo «Programa de origen» con el nombre que usa el asistente (`sourceSystem` manda). */
  source: z.string().trim().min(1).max(60).optional(),
  /** Nombre del fichero, para reconocer el lote después. */
  fileName: z.string().trim().max(200).optional(),
};

export const LegacyInvoicesImportPreviewSchema = ImportPreviewSchema.extend(legacyImportOptions);
export type LegacyInvoicesImportPreviewInput = z.infer<typeof LegacyInvoicesImportPreviewSchema>;

export const LegacyInvoicesImportCommitSchema = ImportCommitSchema.extend({
  ...legacyImportOptions,
  /**
   * Crear también el saldo anterior (deuda que se cobra aquí) de cada factura
   * pendiente que entre en el lote.
   */
  createBalances: z.boolean().optional(),
});
export type LegacyInvoicesImportCommitInput = z.infer<typeof LegacyInvoicesImportCommitSchema>;

/** Saldos anteriores creados a partir de las facturas pendientes de un lote. */
export interface LegacyInvoiceBalancesResultDto {
  /** Saldos nuevos. */
  created: number;
  /** Pendientes que ya tenían su saldo (importado aparte) y se han enlazado. */
  linked: number;
  /** Pendientes que no se han podido convertir (con el motivo). */
  failed: { number: string; message: string }[];
  /** Lote de saldos donde quedan (se deshace en «Saldos del sistema anterior»). */
  importId: string | null;
  /** Suma de lo pendiente de los saldos nuevos. */
  total: number;
}

/** Resultado de importar: el de siempre más el lote creado (null si no entró nada). */
export interface LegacyInvoicesImportCommitDto extends ImportCommitDto {
  batchId: string | null;
  /** Solo con `createBalances`. */
  balances?: LegacyInvoiceBalancesResultDto | null;
}

export interface LegacyInvoiceDto {
  id: string;
  batchId: string;
  customerId: string;
  customerName: string;
  contractId: string | null;
  contractNumber: string | null;
  unitLabel: string | null;
  sourceSystem: string;
  number: string;
  issueDate: string;
  dueDate: string | null;
  concept: string | null;
  base: number;
  taxAmount: number;
  total: number;
  amountPaid: number;
  /** Lo que quedó sin pagar (0 si no está pendiente). Informativo: no es deuda. */
  pendingAmount: number;
  status: LegacyInvoiceStatus;
  paidAt: string | null;
  /** Saldo pendiente creado a partir de esta factura, si lo hay. */
  balanceInvoiceId: string | null;
}

export interface CustomerLegacyInvoicesDto {
  items: LegacyInvoiceDto[];
  summary: {
    count: number;
    /** Suma de los totales (sin las anuladas). */
    total: number;
    paid: number;
    /** Lo que quedó pendiente en el sistema anterior (informativo). */
    pending: number;
    pendingCount: number;
    /** Pendientes que ya tienen su saldo importado. */
    withBalanceCount: number;
    sourceSystems: string[];
  };
}

export interface LegacyInvoiceBatchDto {
  id: string;
  sourceSystem: string;
  fileName: string | null;
  invoiceCount: number;
  customerCount: number;
  total: number;
  pendingCount: number;
  /** Facturas del lote con su saldo pendiente creado (impiden deshacer el lote). */
  withBalanceCount: number;
  firstIssueDate: string | null;
  lastIssueDate: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface UndoLegacyInvoiceBatchResultDto {
  deleted: number;
}

/** Una factura pendiente del histórico, para crear su saldo anterior. */
export interface LegacyPendingInvoiceDto {
  id: string;
  customerId: string;
  contractId: string | null;
  sourceSystem: string;
  number: string;
  issueDate: string;
  dueDate: string | null;
  concept: string | null;
  total: number;
  pendingAmount: number;
}

/** Lo que ve el inquilino en su área de clientes (solo lectura). */
export interface PortalLegacyInvoiceDto {
  id: string;
  sourceSystem: string;
  number: string;
  issueDate: string;
  dueDate: string | null;
  concept: string | null;
  unitLabel: string | null;
  total: number;
  amountPaid: number;
  status: LegacyInvoiceStatus;
  paidAt: string | null;
}
