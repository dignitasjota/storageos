/**
 * Pagos de los tenants a TrasterOS vistos por el super admin: estado de cuenta
 * de un tenant, cobros pendientes de todos y calendario de cobros.
 */

import type { AdminPaymentPromiseDto } from './dunning-tools';
import type { AdminReceivableTenantDto, ReceivableAgingDto } from './receivables';

export type AdminChargeMethod = 'stripe' | 'sepa' | 'redsys' | 'manual';

export interface AdminChargeLineDto {
  label: string;
  /** Importe a cobrar (con IVA si los precios van +IVA). */
  amount: number;
}

/** Un cargo previsto: la cuota del plan (con lo que lleva) o un extra aparte. */
export interface AdminScheduledChargeDto {
  date: string;
  method: AdminChargeMethod;
  lines: AdminChargeLineDto[];
  total: number;
  /** Extras aparte: meses vencidos sin cobrar y lo que suman (si los hay). */
  overduePeriods?: number;
  overdueAmount?: number;
  /** Extras aparte: el extra contratado (para cobrar sus meses en «Registrar pago»). */
  tenantAddonId?: string;
  /** Extras aparte: desde cuándo debe (el primer mes sin cobrar). */
  overdueSince?: string;
  /** Extras aparte: lo que cuesta un mes (con IVA si toca). */
  monthly?: number;
}

/**
 * Cómo se está cobrando lo vencido (si se está cobrando):
 *  - `sepa_bank`: el adeudo está en una remesa sin confirmar.
 *  - `sepa_awaiting_remittance`: domiciliada con el mandato firmado y la remesa
 *    de ese periodo aún sin presentar: no es impago.
 *  - `redsys_charging`: cobro con la tarjeta guardada esperando al banco (o
 *    cobrado y pendiente de registrar).
 *  - `redsys_unanswered`: cobro con la tarjeta guardada sin respuesta del banco
 *    pasadas 48 h: el super admin lo resuelve en «Hoy». No es impago.
 *  - `redsys_retrying`: a la tarjeta guardada le quedan intentos.
 */
export type AdminDueCollecting =
  | 'sepa_bank'
  | 'sepa_awaiting_remittance'
  | 'redsys_charging'
  | 'redsys_unanswered'
  | 'redsys_retrying';

/** Una cuota vencida sin pagar. */
export interface AdminDueInstallmentDto {
  date: string;
  amount: number;
  /** Su adeudo SEPA está en el banco. */
  inBank: boolean;
}

export interface AdminDunningStepDto {
  step: 'reminder_1' | 'reminder_2' | 'suspend';
  label: string;
  /** Día en que toca (o tocó). */
  date: string;
  /** Fecha en que se hizo, o null si aún no. */
  doneAt: string | null;
}

/** Deuda de la suscripción: desde cuándo, cuánto y por dónde va el escalado. */
export interface AdminOverdueDto {
  since: string;
  days: number;
  /** Lo que debe: la cuota por cada periodo vencido sin pagar. */
  amount: number;
  /** Cuotas vencidas sin pagar (1 si solo debe la última). */
  periods: number;
  /** Importe de una cuota (la primera vencida, con el cupón si le toca). */
  periodAmount: number;
  /** Importe de una cuota sin cupón (precio de lista con IVA si toca). */
  periodGross: number;
  /** Meses que cubre cada cuota (12 en la anual). */
  periodMonths: number;
  /** Cada cuota vencida con su fecha e importe. */
  installments: AdminDueInstallmentDto[];
  /** Lo que es impago: sin lo que está en el banco ni lo que se está cobrando. */
  pendingAmount: number;
  /** Cómo se está cobrando (null si no se está cobrando). */
  collecting: AdminDueCollecting | null;
  /** Cupón vigente que descuenta sus cuotas (el pago a mano lo propone). */
  coupon: { code: string; remainingPeriods: number | null } | null;
  /** Pasos del escalado automático (vacío si está apagado). */
  steps: AdminDunningStepDto[];
  /** El último adeudo SEPA se devolvió. */
  sepaBounced: boolean;
  /** Hay un adeudo SEPA en el banco: no se recuerda ni se suspende mientras tanto. */
  sepaInProgress: boolean;
  /** Cobro automático con la tarjeta guardada: intentos de este periodo (de 3). */
  redsysAttempts?: number;
  /** Motivo del último rechazo de la tarjeta guardada, en palabras. */
  cardError?: string | null;
  /** Cuándo va el siguiente intento del cobro automático (si quedan). */
  nextRetryAt?: string | null;
}

/** Deuda que tenía al darse de baja (baja por impago). */
export interface AdminCancelledDebtDto {
  amount: number;
  periods: number;
  since: string;
}

export type AdminAccountEventKind =
  | 'payment'
  | 'failed'
  | 'refund'
  | 'invoice'
  | 'credit_note'
  | 'bounce';

export interface AdminAccountEventDto {
  date: string;
  kind: AdminAccountEventKind;
  label: string;
  amount: number;
  /** Detalle (método, periodo, motivo). */
  detail: string | null;
}

/** Estado de cuenta de un tenant (`GET /admin/tenants/:id/account`). */
export interface AdminTenantAccountDto {
  tenantStatus: string;
  subscriptionStatus: string | null;
  billingMode: AdminChargeMethod | null;
  billingExempt: boolean;
  /** Precios con IVA incluido o +IVA (los importes ya llevan el IVA si toca). */
  pricesIncludeVat: boolean;
  /** Tipo de IVA de las cuotas (%). */
  taxRate: number;
  cycle: 'monthly' | 'yearly' | null;
  periodEnd: string | null;
  /** Próximo cargo de la cuota (null si es exenta, en prueba o cancelada). */
  nextCharge: AdminScheduledChargeDto | null;
  /** Extras que se cobran aparte, con su fecha. */
  addonCharges: AdminScheduledChargeDto[];
  overdue: AdminOverdueDto | null;
  /** Baja pedida, programada o al acabar el periodo de Stripe. */
  cancelAt: string | null;
  /** Se dio de baja debiendo: lo que debía (queda anotado). */
  cancelledDebt: AdminCancelledDebtDto | null;
  /** Pagado en los últimos 12 meses (neto de devoluciones). */
  paid12m: number;
  /** Hay un adeudo SEPA de la cuota enviado al banco y sin confirmar. */
  sepaInProgress: boolean;
  /** Promesa de pago vigente (no se le reclama hasta su día). */
  promise?: AdminPaymentPromiseDto | null;
  /**
   * Cupón asignado a la suscripción: descuenta la cuota del plan por cualquier
   * vía. Lo conserva aunque se desactive o caduque; el super admin lo quita.
   */
  coupon?: {
    code: string;
    discountType: 'percentage' | 'fixed';
    discountValue: number;
    /** Meses de descuento (null = siempre). */
    months: number | null;
    /** Hasta cuándo descuenta (null = siempre o aún no ha empezado). */
    endsAt: string | null;
    /** Ya no descuenta (se le acabaron los meses o no vale para su plan). */
    finished: boolean;
  } | null;
  history: AdminAccountEventDto[];
}

export type AdminReceivableKind = 'subscription' | 'addon';

/** Un cobro pendiente de un tenant (`GET /admin/billing/receivables`). */
export interface AdminReceivableDto {
  tenantId: string;
  tenantName: string;
  tenantStatus: string;
  kind: AdminReceivableKind;
  concept: string;
  amount: number;
  method: AdminChargeMethod;
  since: string;
  days: number;
  /** Solo los de la cuota. */
  overdue: AdminOverdueDto | null;
  /** Extra cobrado aparte (para «Cobrar»). */
  tenantAddonId: string | null;
  /** Fecha de cobro del extra (para que un segundo clic no cobre el mes siguiente). */
  nextChargeAt?: string | null;
  /** Meses (extras) o cuotas vencidas. */
  periods?: number;
  /** Pide la baja o la tiene programada: la fecha. */
  cancelAt?: string | null;
  /** Promesa de pago vigente del tenant (no se le reclama hasta su día). */
  promise?: AdminPaymentPromiseDto | null;
}

/** Un tenant que se dio de baja debiendo (`GET /admin/billing/receivables`). */
export interface AdminCancelledDebtorDto {
  tenantId: string;
  tenantName: string;
  churnReason: string | null;
  canceledAt: string | null;
  debt: AdminCancelledDebtDto;
}

export interface AdminReceivablesDto {
  /** Impago: sin lo que está en el banco, lo que espera remesa ni lo que se cobra ya. */
  total: number;
  items: AdminReceivableDto[];
  /** Los mismos cobros agrupados por tenant (la cuota y sus extras en una fila). */
  tenants: AdminReceivableTenantDto[];
  /** Impago de los tenants operando (sin los suspendidos). */
  activeTotal: number;
  /** Impago de los suspendidos (aparte del total operando). */
  suspendedTotal: number;
  /** Impago de los tenants operando por tramos de antigüedad (cada cuota por su fecha). */
  aging: ReceivableAgingDto;
  /** Bajas con deuda: no cuentan en el total. */
  cancelledWithDebt: AdminCancelledDebtorDto[];
  cancelledDebtTotal: number;
}

/**
 * Estado de un cargo del calendario:
 *  - Lo que se espera cobrar: `scheduled` (cuota o extra en su fecha),
 *    `trial_end` (fin de una prueba que ya domicilió o guardó la tarjeta) y
 *    `pending_remittance` (domiciliada con el mandato firmado; falta preparar la
 *    remesa de ese periodo).
 *  - Cobrándose: `in_remittance` (adeudo en una remesa sin confirmar, en la fecha
 *    de cargo de la remesa) y `charging` (cobro con la tarjeta guardada sin
 *    respuesta).
 *  - Vencido: `overdue` (impago) y `retry` (cobro automático con la tarjeta
 *    guardada, el día en que lo hará la tarea diaria).
 *  - Aviso: `cancelling` (baja prevista: no se le cobrará más; no suma).
 *  - Pasado: `paid`, `refunded` (devolución o contracargo de un pago), `failed`
 *    y `bounced` (adeudo SEPA devuelto).
 */
export type AdminCalendarChargeState =
  | 'scheduled'
  | 'trial_end'
  | 'pending_remittance'
  | 'in_remittance'
  | 'charging'
  | 'retry'
  | 'overdue'
  | 'cancelling'
  | 'paid'
  | 'refunded'
  | 'failed'
  | 'bounced';

/** En qué total cuenta cada estado del calendario. */
export type AdminCalendarChargeGroup = 'expected' | 'collecting' | 'overdue' | 'info' | 'past';

export const ADMIN_CALENDAR_STATE_GROUP: Record<
  AdminCalendarChargeState,
  AdminCalendarChargeGroup
> = {
  scheduled: 'expected',
  trial_end: 'expected',
  pending_remittance: 'expected',
  in_remittance: 'collecting',
  charging: 'collecting',
  retry: 'overdue',
  overdue: 'overdue',
  cancelling: 'info',
  paid: 'past',
  refunded: 'past',
  failed: 'past',
  bounced: 'past',
};

/** Un cargo del calendario (`GET /admin/billing/calendar`). */
export interface AdminCalendarChargeDto {
  date: string;
  tenantId: string;
  tenantName: string;
  method: AdminChargeMethod;
  concept: string;
  /** Con IVA. En `refunded` y `bounced`, lo devuelto; en `cancelling`, la cuota que ya no se cobrará. */
  amount: number;
  state: AdminCalendarChargeState;
  /** Reintentos: número del intento (de 3). */
  attempt?: number;
  /** Cuotas o meses que suma la fila (vencidos). */
  periods?: number;
  /** Aclaración: desde cuándo se debe, la remesa, el motivo del rechazo… */
  detail?: string;
}

/** Totales del calendario (con IVA). */
export interface AdminBillingCalendarTotalsDto {
  /** Lo que se espera cobrar en el periodo futuro (previsto, fin de prueba y pendiente de remesa). */
  expected: number;
  /** En una remesa SEPA sin confirmar o en un cobro con tarjeta sin respuesta. */
  collecting: number;
  /** Vencido sin cobrar: lo mismo que el total de «Cobros pendientes». */
  overdue: number;
  /**
   * Cobrado en los días pasados por la fecha de cobro (aunque luego se
   * devolviera), sin cuentas exentas: la definición única (`platform-cash.ts`).
   */
  collectedGross: number;
  /** Cobrado neto: collectedGross − refunded. */
  collected: number;
  /** Devuelto (reembolsos, contracargos y adeudos devueltos) en los días pasados. */
  refunded: number;
}

export interface AdminBillingCalendarDto {
  from: string;
  to: string;
  pricesIncludeVat: boolean;
  charges: AdminCalendarChargeDto[];
  /** Lo que se espera cobrar en el periodo futuro, por forma de cobro. */
  scheduledByMethod: Record<AdminChargeMethod, number>;
  totals: AdminBillingCalendarTotalsDto;
}
