import { z } from 'zod';

import { isValidCreditorId, normalizeCreditorId } from './collection';
import { SepaReturnCodeEnum } from './return-codes';

import type { SepaMandateSignatureStatus } from './mandate';

export * from './return-codes';

/** Normaliza un IBAN (sin espacios, mayúsculas). */
export function normalizeIban(raw: string): string {
  return raw.replace(/\s+/g, '').toUpperCase();
}

/**
 * Longitud del IBAN de los países de la zona SEPA (registro IBAN de SWIFT).
 * Un IBAN de otro país puede tener los dígitos de control bien, pero el banco
 * no lo admite en una remesa.
 */
export const SEPA_IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24,
  AL: 28,
  AT: 20,
  BE: 16,
  BG: 22,
  CH: 21,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FR: 27,
  GB: 22,
  GI: 23,
  GR: 27,
  HR: 21,
  HU: 28,
  IE: 22,
  IS: 26,
  IT: 27,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MT: 31,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  RO: 24,
  RS: 22,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  VA: 22,
};

/** Valida un IBAN por el dígito de control mod-97 (ISO 13616) y, en los países SEPA, su longitud. */
export function isValidIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const expected = SEPA_IBAN_LENGTHS[iban.slice(0, 2)];
  if (expected !== undefined && iban.length !== expected) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let remainder = 0;
  for (const ch of numeric) remainder = (remainder * 10 + Number(ch)) % 97;
  return remainder === 1;
}

/** IBAN válido de un país de la zona SEPA (el único que admite una remesa). */
export function isSepaIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  return iban.slice(0, 2) in SEPA_IBAN_LENGTHS && isValidIban(iban);
}

/**
 * BIC con el patrón del esquema ISO 20022 (`BICIdentifier`): el 7.º carácter no
 * puede ser 0 ni 1 y el 8.º no puede ser la letra O. Uno que no lo cumpla hace
 * que el banco rechace el fichero entero, no solo ese adeudo.
 */
export const SEPA_BIC_REGEX = /^[A-Z]{6}[A-Z2-9][A-NP-Z0-9]([A-Z0-9]{3})?$/;

export function isValidBic(raw: string): boolean {
  return SEPA_BIC_REGEX.test(raw.trim().toUpperCase());
}

export const SepaIbanSchema = z
  .string()
  .trim()
  .transform(normalizeIban)
  .refine(isValidIban, { message: 'IBAN no válido (dígito de control incorrecto)' })
  .refine(isSepaIban, { message: 'El IBAN es de un país fuera de la zona SEPA' });

export const SepaBicSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(SEPA_BIC_REGEX, 'BIC no válido')
  .optional()
  .or(z.literal(''));

const ibanSchema = SepaIbanSchema;
const bicSchema = SepaBicSchema;

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD');

/** Identificador del acreedor con sus dígitos de control comprobados. */
export const creditorIdSchema = z
  .string()
  .trim()
  .transform(normalizeCreditorId)
  .refine(isValidCreditorId, {
    message: 'Identificador del acreedor no válido (revisa los dígitos de control)',
  });

// ---------------------------------------------------------------------------
// Settings del acreedor
// ---------------------------------------------------------------------------

export const UpdateSepaSettingsSchema = z.object({
  creditorName: z.string().trim().min(2).max(140),
  /** Identificador del acreedor SEPA (p.ej. ES97ZZZB12345678). */
  creditorId: creditorIdSchema,
  /** Opcional al actualizar: si se omite, se conserva el IBAN ya guardado. */
  creditorIban: ibanSchema.optional(),
  creditorBic: bicSchema,
  /**
   * Días de preaviso de los adeudos. El reglamento SEPA exige 14 salvo que el
   * contrato con el deudor pacte otro plazo (mínimo habitual: 2).
   */
  prenoticeDays: z.number().int().min(1).max(30).default(14),
  enabled: z.boolean().default(false),
  /** Domicilio del acreedor: sale en el mandato que firman los deudores. */
  creditorAddress: z.string().trim().max(140).optional(),
  creditorPostalCode: z.string().trim().max(16).optional(),
  creditorCity: z.string().trim().max(70).optional(),
  creditorCountry: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  /** Remesa automática mensual: el día elegido se prepara sola, sin confirmar. */
  autoPrepare: z.boolean().optional(),
  autoPrepareDay: z.number().int().min(1).max(28).optional(),
});
export type UpdateSepaSettingsInput = z.infer<typeof UpdateSepaSettingsSchema>;

export interface SepaSettingsDto {
  configured: boolean;
  creditorName: string;
  creditorId: string;
  creditorIbanLast4: string | null;
  creditorBic: string | null;
  prenoticeDays: number;
  enabled: boolean;
  creditorAddress: string | null;
  creditorPostalCode: string | null;
  creditorCity: string | null;
  creditorCountry: string;
  autoPrepare: boolean;
  autoPrepareDay: number;
}

// ---------------------------------------------------------------------------
// Mandatos
// ---------------------------------------------------------------------------

export const CreateSepaMandateSchema = z
  .object({
    customerId: z.string().uuid(),
    iban: ibanSchema,
    bic: bicSchema,
    /**
     * El inquilino ya firmó el mandato en papel (lo guarda el tenant): no se le
     * pide firmar en la app. Exige la fecha de firma.
     */
    signedOutside: z.boolean().default(false),
    /** Fecha de firma del mandato en papel (YYYY-MM-DD). */
    signedAt: dateOnly.optional(),
    /**
     * Sustituir el mandato actual sabiendo que tiene un adeudo en una remesa
     * viva (sin esto, 409 `mandate_in_remittance`).
     */
    acknowledgeLiveDebits: z.boolean().optional(),
  })
  .refine((v) => !v.signedOutside || !!v.signedAt, {
    message: 'Indica la fecha en que firmó el mandato en papel',
    path: ['signedAt'],
  });
export type CreateSepaMandateInput = z.infer<typeof CreateSepaMandateSchema>;

export interface SepaMandateDto {
  id: string;
  customerId: string;
  reference: string;
  ibanLast4: string;
  bic: string | null;
  signedAt: string;
  sequenceType: 'FRST' | 'RCUR';
  /**
   * expired = 36 meses sin cobros: hay que firmar uno nuevo. replacing = otra
   * cuenta pendiente de firma: el mandato firmado sigue cobrando hasta que el
   * inquilino firme este, y entonces lo sustituye.
   */
  status: 'active' | 'cancelled' | 'expired' | 'replacing';
  /** Último adeudo presentado y fecha en que caduca si no hay más. */
  lastCollectedAt: string | null;
  expiresOn: string;
  /** pending = falta la firma del inquilino (no entra en remesas). */
  signatureStatus: SepaMandateSignatureStatus;
  /** Quién firmó y cuándo (solo firmados en la app). */
  signedByName: string | null;
  signedAtTimestamp: string | null;
  /** Enlace de firma (solo al crearlo o reenviarlo). */
  signingUrl?: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Remesas
// ---------------------------------------------------------------------------

export const CreateRemittanceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  /** Fecha de cobro (YYYY-MM-DD). */
  collectionDate: dateOnly,
  /** Facturas a incluir; si se omite, se incluyen todas las elegibles. */
  invoiceIds: z.array(z.string().uuid()).optional(),
});
export type CreateRemittanceInput = z.infer<typeof CreateRemittanceSchema>;

export interface RemittanceEligibleInvoiceDto {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  amount: number;
  mandateReference: string;
  ibanLast4: string;
  sequenceType: 'FRST' | 'RCUR';
  /** Preaviso pactado en su mandato (días). */
  prenoticeDays: number;
  dueDate: string | null;
  facilityName: string | null;
}

export interface RemittancePreviewDto {
  eligible: RemittanceEligibleInvoiceDto[];
  total: number;
  /** Facturas domiciliables pero sin mandato activo (no se pueden incluir). */
  withoutMandate: {
    invoiceId: string;
    invoiceNumber: string;
    customerId: string | null;
    customerName: string;
    /** Tiene mandato pero el inquilino aún no lo ha firmado. */
    pendingSignature?: boolean;
    /** Su mandato caducó (36 meses sin cobros). */
    expiredMandate?: boolean;
  }[];
  /**
   * Saldos del programa anterior con mandato pero con la reclamación pausada:
   * no se domicilian hasta activarla.
   */
  paused: {
    invoiceId: string;
    invoiceNumber: string;
    customerId: string;
    customerName: string;
    amount: number;
  }[];
  /** Plazo de preaviso configurado (días): la fecha de cargo debería respetarlo. */
  prenoticeDays: number;
}

export interface SepaRemittanceDto {
  id: string;
  name: string;
  messageId: string;
  collectionDate: string;
  status: 'generated' | 'confirmed' | 'cancelled';
  itemCount: number;
  total: number;
  createdAt: string;
  confirmedAt: string | null;
  /** Preavisos enviados a los deudores. */
  prenoticesSent: number;
  /** Adeudos sin preaviso (correo apagado, sin email o error). */
  prenoticesMissing: number;
  /** Adeudos cobrados, fallidos (rechazados o factura ya pagada) y devueltos. */
  collectedCount: number;
  failedCount: number;
  returnedCount: number;
  /** Adeudos aún sin resolver (con la remesa confirmada: confirmación cortada a medias). */
  pendingCount: number;
  /**
   * Adeudos que el banco cobró pero no se pudieron aplicar (la factura ya
   * estaba pagada o anulada) y siguen sin resolver: hay que devolver ese dinero
   * al inquilino o volver a aplicarlo.
   */
  unappliedCount: number;
  /** Al generarla: facturas elegidas que ya no se podían domiciliar. */
  omitted?: { invoiceId: string; invoiceNumber: string; reason: string }[];
  /** La preparó la remesa automática mensual. */
  autoPrepared: boolean;
  /** Última respuesta del banco (pain.002) cargada. */
  bankResponseAt: string | null;
}

/**
 * Estado de un adeudo: pending (remesa sin confirmar) · collected · failed
 * (rechazado por el banco) · unapplied (el banco lo cobró pero la factura ya
 * no lo admitía: hay que devolverlo) · returned (devuelto tras cobrarse) ·
 * cancelled (remesa cancelada).
 */
export type SepaRemittanceItemStatus =
  | 'pending'
  | 'collected'
  | 'failed'
  | 'unapplied'
  | 'returned'
  | 'cancelled';

/** Un adeudo cobrado que el banco devolvió (sin fichero N43). */
export const MarkSepaItemReturnedSchema = z.object({
  /** Motivo que da el banco (p. ej. «AC04 cuenta cancelada»). */
  reason: z.string().trim().max(200).optional(),
  /** Día en que el banco lo devolvió; por defecto hoy. */
  returnedOn: dateOnly.optional(),
  /** Código de devolución SEPA (AM04, MD06…). */
  returnCode: SepaReturnCodeEnum.optional(),
});
export type MarkSepaItemReturnedInput = z.infer<typeof MarkSepaItemReturnedSchema>;

/** Confirmar el cobro de una remesa: los adeudos que el banco rechazó no se cobran. */
export const ConfirmRemittanceSchema = z.object({
  rejectedItemIds: z.array(z.string().uuid()).max(1000).optional(),
});
export type ConfirmRemittanceInput = z.infer<typeof ConfirmRemittanceSchema>;

/** Estado del preaviso de un adeudo: null = aún pendiente de enviar. */
export type SepaPrenoticeStatus = 'sent' | 'disabled' | 'no_email' | 'failed';

/** Constancia del preaviso de cada adeudo de una remesa. */
export interface SepaRemittancePrenoticeDto {
  itemId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
  amount: number;
  status: SepaPrenoticeStatus | null;
  at: string | null;
  recipient: string | null;
  subject: string | null;
  text: string | null;
  /** Estado de entrega del correo, mientras siga en Comunicaciones. */
  deliveryStatus: string | null;
  /** Estado del adeudo y, si falló, por qué. */
  itemStatus: SepaRemittanceItemStatus;
  /** `unapplied` ya resuelto: se devolvió el dinero o se registró el cobro a mano. */
  unappliedResolved: boolean;
  failureReason: string | null;
  /** Lo que el banco usa para identificar el adeudo en su respuesta. */
  endToEndId: string;
  mandateReference: string;
  /** Código de devolución o rechazo del banco (AM04, MD06…). */
  returnCode: string | null;
}

/** La respuesta del banco a una remesa (fichero pain.002), como texto. */
export const ImportSepaBankResponseSchema = z.object({
  filename: z.string().trim().max(200).optional(),
  content: z.string().min(20).max(5_000_000),
});
export type ImportSepaBankResponseInput = z.infer<typeof ImportSepaBankResponseSchema>;

/** Lo que se hizo con la respuesta del banco. */
export interface SepaBankResponseResultDto {
  remittanceId: string | null;
  remittanceName: string | null;
  /** Rechazados antes del cargo: el adeudo queda fallido y la factura, pendiente. */
  rejected: number;
  /** Devueltos tras cobrarse: el cobro deja de contar. */
  returned: number;
  /** Aceptados o cobrados según el banco. */
  accepted: number;
  /** Ya estaban fallidos o devueltos. */
  alreadyProcessed: number;
  /** Referencias que no son de ningún adeudo de tus remesas. */
  unmatched: string[];
}

/**
 * Primera fecha de cargo (YYYY-MM-DD) que respeta el preaviso si se genera la
 * remesa hoy: el inquilino recibe el aviso hoy y el cargo llega `days` días
 * después.
 */
export function earliestCollectionDate(days: number, today: Date = new Date()): string {
  const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Días naturales que faltan hasta la fecha de cargo (negativo si ya pasó). */
export function daysUntilCollection(collectionDate: string, today: Date = new Date()): number {
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const c = Date.parse(`${collectionDate}T00:00:00Z`);
  return Math.round((c - t) / 86_400_000);
}

export * from './mandate';
export * from './collection';
