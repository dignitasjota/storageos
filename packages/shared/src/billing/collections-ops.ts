import { z } from 'zod';

import { ManualPaymentMethodEnum } from './schemas';

/**
 * Cobros del mes, impagos y planes de pago del operador.
 */

/** Cómo se cobra una factura: sola (tarjeta/adeudo), remesa SEPA o a mano. */
export type ExpectedVia = 'auto' | 'remittance' | 'manual';

export interface MonthCollectionsBucketDto {
  count: number;
  amount: number;
}

export interface MonthCollectionsItemDto {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string | null;
  customerName: string;
  amount: number;
  date: string;
  reason: string | null;
  /** Estado actual de la factura (un cobro fallido puede haberse cobrado después). */
  invoiceStatus: string | null;
}

/** `GET /collections-month?month=YYYY-MM`. */
export interface MonthCollectionsDto {
  month: string;
  /** Facturas que vencen en el mes, por vía de cobro. */
  expected: Record<ExpectedVia, MonthCollectionsBucketDto> & { total: MonthCollectionsBucketDto };
  /** De lo que vence en el mes, lo que sigue sin cobrar. */
  outstanding: MonthCollectionsBucketDto;
  /**
   * Lo que sigue sin cobrar por vía: lo `auto` y lo de `remittance` se
   * cobrará solo; lo `manual` hay que reclamarlo.
   */
  outstandingByVia: Record<ExpectedVia, MonthCollectionsBucketDto>;
  /**
   * Tasa de cobro: de lo que ya ha vencido en el mes (hasta hoy), la parte
   * cobrada (0-1). Null si aún no ha vencido nada.
   */
  collectionRate: number | null;
  /** El mes anterior, para comparar. */
  previous: {
    month: string;
    expected: MonthCollectionsBucketDto;
    outstanding: MonthCollectionsBucketDto;
    collected: MonthCollectionsBucketDto;
    collectionRate: number | null;
  };
  /**
   * Cobros recibidos en el mes (de facturas de cualquier mes, sin fianzas y
   * descontando lo devuelto), por forma de pago. Es la cifra «Cobrado» del Resumen.
   */
  collected: MonthCollectionsBucketDto & { byMethod: Record<string, number> };
  failed: MonthCollectionsBucketDto & { items: MonthCollectionsItemDto[] };
  returned: MonthCollectionsBucketDto & { items: MonthCollectionsItemDto[] };
  /** Lo que se cobra a mano y sigue pendiente (para llamar o recordar). */
  manualPending: MonthCollectionsItemDto[];
  weeks: { label: string; from: string; to: string; expected: number; collected: number }[];
}

export type PaymentPlanStatus = 'active' | 'completed' | 'broken' | 'cancelled';

export interface PaymentPlanInstallmentDto {
  dueDate: string;
  amount: number;
  /** Lo cubierto de esta cuota con lo cobrado hasta hoy. */
  paid: number;
  status: 'paid' | 'partial' | 'pending' | 'late';
}

export interface PaymentPlanDto {
  id: string;
  customerId: string;
  customerName: string;
  status: PaymentPlanStatus;
  invoiceIds: string[];
  invoiceNumbers: string[];
  totalAmount: number;
  /** Cobrado de esas facturas desde que se creó el plan. */
  paidSoFar: number;
  installments: PaymentPlanInstallmentDto[];
  graceDays: number;
  notes: string | null;
  createdByName: string | null;
  createdAt: string;
  completedAt: string | null;
  brokenAt: string | null;
  cancelledAt: string | null;
}

export const PaymentPlanFrequencyEnum = z.enum(['weekly', 'biweekly', 'monthly']);
export type PaymentPlanFrequency = z.infer<typeof PaymentPlanFrequencyEnum>;

export const CreatePaymentPlanSchema = z.object({
  customerId: z.string().uuid(),
  /** Sin facturas: todas las vencidas o emitidas del inquilino. */
  invoiceIds: z.array(z.string().uuid()).max(50).optional(),
  installmentsCount: z.number().int().min(2).max(24),
  firstDueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((s) => {
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    }, 'Fecha no válida'),
  frequency: PaymentPlanFrequencyEnum.default('monthly'),
  graceDays: z.number().int().min(0).max(30).default(7),
  notes: z.string().trim().max(1000).optional(),
  /** Enviar al inquilino el calendario de cuotas por correo. */
  notifyCustomer: z.boolean().default(true),
});
export type CreatePaymentPlanInput = z.infer<typeof CreatePaymentPlanSchema>;

export interface ArrearsStepDto {
  label: string;
  date: string;
  /** Tocaba antes de hoy y está aplazado (hay un cobro en curso o la cuenta está en pausa). */
  postponed: boolean;
}

/** Una factura vencida de un deudor. */
export interface ArrearsInvoiceDto {
  id: string;
  invoiceNumber: string;
  /** Lo que queda por pagar (€). */
  pending: number;
  dueDate: string | null;
  /** El banco cobró un adeudo suyo y falta aplicarlo o resolverlo: no se reclama. */
  unappliedDebit: boolean;
}

/** Una fila de `GET /arrears`: un inquilino con deuda vencida. */
export interface ArrearsRowDto {
  customerId: string;
  customerName: string;
  email: string | null;
  phone: string | null;
  amount: number;
  since: string;
  days: number;
  invoiceIds: string[];
  invoiceCount: number;
  /** Las facturas vencidas, de la más antigua a la más nueva. */
  invoices: ArrearsInvoiceDto[];
  /** Apartado (desde aquí o desde «Hoy») hasta `until`: no cuenta como por reclamar. */
  snoozed: { id: string; until: string } | null;
  /** Hay un cobro automático posible (tarjeta o adeudo guardados). */
  chargeable: boolean;
  /** Va en la remesa SEPA (mandato activo). */
  sepaMandate: boolean;
  /** Último recordatorio enviado (automático o desde el panel). */
  lastReminderAt: string | null;
  lateFeeApplied: boolean;
  /** Cortado de verdad: ya no abre ninguna puerta. */
  accessBlocked: boolean;
  /**
   * Corte hecho en TrasterOS que aún no ha llegado a alguna puerta (el código sigue
   * abriendo): desde cuándo.
   */
  accessCutPendingSince: string | null;
  /**
   * Ya se está cobrando (pasarela en curso o adeudo en una remesa SEPA sin
   * confirmar), o el banco ya cobró todas sus facturas y falta aplicarlo
   * (`unapplied`): no se reclama ni se cobra otra vez.
   */
  paymentInFlight: 'charge' | 'remittance' | 'unapplied' | null;
  nextStep: ArrearsStepDto | null;
  plan: { id: string; status: PaymentPlanStatus; nextDue: string | null } | null;
  collectionsCase: { id: string; status: string } | null;
  /** Contrato vivo (para abrir el expediente). */
  contractId: string | null;
  units: string[];
}

export interface ArrearsDto {
  totalAmount: number;
  customers: number;
  /**
   * Los que piden algo hoy: sin cobro en curso, sin plan de pago activo y sin
   * apartar (como «Hoy»).
   */
  actionable: number;
  /** El área de clientes, para mandarle el enlace al reclamar. */
  portalUrl: string;
  /** Por antigüedad de cada factura (como Analítica): 0-30, 30-60, 60-90, +90 días. */
  aging: { label: string; amount: number; count: number }[];
  rows: ArrearsRowDto[];
}

/**
 * Pago recibido de un deudor (`POST /arrears/:customerId/payment`): se aplica a
 * sus facturas vencidas de la más antigua a la más nueva. Pagar solo una parte
 * de una factura se admite en efectivo, como en la ficha de la factura.
 */
export const DebtorPaymentSchema = z.object({
  amount: z.number().positive().max(10_000_000),
  methodType: ManualPaymentMethodEnum,
  notes: z.string().trim().max(500).optional(),
});
export type DebtorPaymentInput = z.infer<typeof DebtorPaymentSchema>;

export interface DebtorPaymentResultDto {
  applied: { invoiceId: string; invoiceNumber: string; amount: number; status: string }[];
  /** La factura en la que se paró, si alguna falló (las anteriores quedan cobradas). */
  failed: { invoiceId: string; invoiceNumber: string; error: string } | null;
  /** Lo que sigue debiendo de lo vencido. */
  remaining: number;
}

/** Reparte `amountCents` entre las facturas, de la primera a la última. */
export function allocateOldestFirst<T extends { pendingCents: number }>(
  invoices: T[],
  amountCents: number,
): { invoice: T; cents: number }[] {
  let left = amountCents;
  const out: { invoice: T; cents: number }[] = [];
  for (const invoice of invoices) {
    if (left <= 0) break;
    const cents = Math.min(invoice.pendingCents, left);
    if (cents <= 0) continue;
    out.push({ invoice, cents });
    left -= cents;
  }
  return out;
}

/** Lo que se ha pagado de las cuotas, en orden, con lo cobrado hasta hoy. */
export function allocateInstallments(
  installments: { dueDate: string; amount: number }[],
  paid: number,
  today: string,
  graceDays: number,
): PaymentPlanInstallmentDto[] {
  let left = Math.round(paid * 100);
  return installments.map((i) => {
    const cents = Math.round(i.amount * 100);
    const covered = Math.max(0, Math.min(cents, left));
    left -= covered;
    const graceEnd = addDays(i.dueDate, graceDays);
    const status: PaymentPlanInstallmentDto['status'] =
      covered >= cents ? 'paid' : today > graceEnd ? 'late' : covered > 0 ? 'partial' : 'pending';
    return { dueDate: i.dueDate, amount: i.amount, paid: covered / 100, status };
  });
}

/** Reparte `total` en `count` cuotas (la última absorbe los céntimos). */
export function buildInstallments(
  total: number,
  count: number,
  firstDueDate: string,
  frequency: PaymentPlanFrequency,
): { dueDate: string; amount: number }[] {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / count);
  return Array.from({ length: count }, (_, k) => ({
    dueDate:
      frequency === 'monthly'
        ? addMonths(firstDueDate, k)
        : addDays(firstDueDate, k * (frequency === 'weekly' ? 7 : 14)),
    amount: (k === count - 1 ? cents - base * (count - 1) : base) / 100,
  }));
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}
