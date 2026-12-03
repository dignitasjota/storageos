import { z } from 'zod';

import { SaasPaymentProviderEnum } from './schemas';

import type { AdminChargeMethod, AdminDueCollecting, AdminReceivableDto } from './billing-ops';
import type { TenantSubscriptionPaymentDto } from './types';

/**
 * Mejoras de «Cobros pendientes»: pago por cuotas, fila por tenant con todo lo
 * necesario para cobrar, tramos de antigüedad y aviso de renovación a quien
 * paga a mano.
 */

// ============================================================================
// Pago por cuotas
// ============================================================================

/**
 * «Registrar pago» marcando qué cuotas paga. Las cuotas se pagan por orden
 * (de la más antigua a la más reciente): `planInstallments` = las N primeras
 * cuotas vencidas de la suscripción; cada extra, los N primeros meses vencidos.
 * El servidor salda exactamente eso (el periodo de la cuota y la fecha de cada
 * extra) y reparte lo cobrado entre los pagos que registra.
 */
export const RecordInstallmentPaymentSchema = z
  .object({
    provider: SaasPaymentProviderEnum.exclude(['stripe', 'sepa']),
    /** Lo cobrado de verdad, con IVA (por defecto, lo que suman las cuotas marcadas). */
    amount: z.number().positive().max(1_000_000),
    currency: z.string().trim().length(3).toUpperCase().default('EUR'),
    /** Cuotas de la suscripción que paga (las N más antiguas). */
    planInstallments: z.number().int().min(0).max(36).default(0),
    /** Meses de cada extra cobrado aparte (los N más antiguos). */
    addons: z
      .array(
        z.object({
          tenantAddonId: z.string().uuid(),
          months: z.number().int().min(1).max(36),
          /** Fecha de cobro que veía la pantalla (otro cobro entretanto → 409). */
          expectedDue: z.string().datetime(),
        }),
      )
      .max(20)
      .default([]),
    /**
     * Con la cuota fallida en Stripe: cancela la suscripción de Stripe, pasa a
     * pago a mano y el pago salda esa cuota. Sin marcarlo, la cuota de Stripe no
     * se puede saldar a mano (Stripe seguiría reintentando).
     */
    settleStripe: z.boolean().optional(),
    /** Fecha del cobro (ISO). Por defecto, ahora. No puede ser posterior a hoy. */
    paidAt: z.string().datetime().optional(),
    /** Nota interna (nº de recibo, referencia…). */
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.planInstallments > 0 || v.addons.length > 0, {
    message: 'Marca al menos una cuota o un mes de un extra.',
    path: ['planInstallments'],
  })
  .refine((v) => new Set(v.addons.map((a) => a.tenantAddonId)).size === v.addons.length, {
    message: 'Cada extra solo puede ir una vez.',
    path: ['addons'],
  });
export type RecordInstallmentPaymentInput = z.infer<typeof RecordInstallmentPaymentSchema>;

/** Resultado del pago por cuotas. */
export interface AdminInstallmentPaymentResultDto {
  /** Un pago por la cuota (si se pagó alguna) y uno por cada extra. */
  payments: TenantSubscriptionPaymentDto[];
  /** Lo que sumaban las cuotas marcadas (con cupón e IVA). */
  expected: number;
  /** Lo registrado (lo cobrado). */
  amount: number;
  /** Era un doble clic: ya estaba registrado y no se ha duplicado nada. */
  deduplicated: boolean;
  /** Lo que sigue debiendo después del pago (cuota + extras). */
  stillOwed: number;
}

/**
 * Reparte un importe en céntimos entre varias partidas en proporción a lo que
 * vale cada una (lo que sobra o falta por redondeo va a la mayor). Con todas a
 * cero, va entero a la primera.
 */
export function allocateCents(totalCents: number, weightsCents: number[]): number[] {
  if (weightsCents.length === 0) return [];
  const sum = weightsCents.reduce((s, w) => s + Math.max(0, w), 0);
  if (sum <= 0) return weightsCents.map((_, i) => (i === 0 ? totalCents : 0));
  const out = weightsCents.map((w) => Math.floor((totalCents * Math.max(0, w)) / sum));
  const rest = totalCents - out.reduce((s, v) => s + v, 0);
  let largest = 0;
  weightsCents.forEach((w, i) => {
    if (w > weightsCents[largest]!) largest = i;
  });
  out[largest] = out[largest]! + rest;
  return out;
}

/** Lo que suman las cuotas marcadas: las N primeras de la cuota y los meses de cada extra. */
export function installmentSelectionTotal(input: {
  planInstallments: number[];
  planCount: number;
  addons: { monthly: number; months: number }[];
}): number {
  const plan = input.planInstallments
    .slice(0, Math.max(0, input.planCount))
    .reduce((s, a) => s + Math.round(a * 100), 0);
  const addons = input.addons.reduce(
    (s, a) => s + Math.round(a.monthly * 100) * Math.max(0, a.months),
    0,
  );
  return (plan + addons) / 100;
}

// ============================================================================
// Fila por tenant y antigüedad
// ============================================================================

/** Tramos de antigüedad de la deuda. */
export const RECEIVABLE_AGING_BUCKETS = ['0_30', '31_60', '61_90', '90_plus'] as const;
export type ReceivableAgingBucket = (typeof RECEIVABLE_AGING_BUCKETS)[number];

export const RECEIVABLE_AGING_LABELS: Record<ReceivableAgingBucket, string> = {
  '0_30': '0-30 días',
  '31_60': '31-60 días',
  '61_90': '61-90 días',
  '90_plus': 'Más de 90 días',
};

/** Tramo de una deuda por sus días de retraso. */
export function receivableAgingBucket(days: number): ReceivableAgingBucket {
  if (days <= 30) return '0_30';
  if (days <= 60) return '31_60';
  if (days <= 90) return '61_90';
  return '90_plus';
}

export type ReceivableAgingDto = Record<ReceivableAgingBucket, { amount: number; count: number }>;

/** Contacto del propietario del tenant (para llamar, escribir o mandar un WhatsApp). */
export interface AdminReceivableContactDto {
  ownerName: string | null;
  email: string | null;
  phone: string | null;
  /** Número listo para `wa.me` (solo cifras, con prefijo), si hay teléfono. */
  whatsapp: string | null;
  /** Email de facturación (si es distinto del del propietario). */
  billingEmail: string | null;
}

export type AdminReceivableReminderKind = 'reminder_1' | 'reminder_2' | 'manual' | 'suspend';

/** Promesa de pago o pausa del escalado: no se le reclama hasta ese día. */
export interface AdminReceivablePromiseDto {
  until: string;
  reason: string | null;
}

/** Un tenant con cobros pendientes: la cuota y sus extras en una sola fila. */
export interface AdminReceivableTenantDto {
  tenantId: string;
  tenantName: string;
  tenantStatus: string;
  method: AdminChargeMethod;
  /** Todo lo que debe (cuota + extras). */
  amount: number;
  /** Lo que es impago (sin lo que está en el banco ni se está cobrando). */
  pendingAmount: number;
  /** La deuda más antigua. */
  since: string;
  days: number;
  items: AdminReceivableDto[];
  contact: AdminReceivableContactDto;
  /** Último recordatorio enviado (del escalado o a mano). */
  lastReminder: { at: string; kind: AdminReceivableReminderKind; label: string } | null;
  /** Por dónde va el escalado automático (null si no va a actuar). */
  dunningStep: { label: string; date: string; done: boolean } | null;
  /** Pidió la baja (o la tiene programada) para ese día. */
  cancelAt: string | null;
  /** Paga por domiciliación SEPA sin el mandato firmado. */
  noMandate: boolean;
  /** Se está cobrando (adeudo en el banco, esperando remesa o con la tarjeta). */
  collecting: AdminDueCollecting | null;
  /** Promesa de pago o pausa del escalado (la crea «Recordatorios de impago»). */
  promise: AdminReceivablePromiseDto | null;
}

// ============================================================================
// Aviso de renovación a quien paga a mano
// ============================================================================

export const RENEWAL_NOTICE_DEFAULT_DAYS = 7;

export interface PlatformRenewalNoticeSettingsDto {
  enabled: boolean;
  /** Días antes del fin del periodo pagado. */
  daysBefore: number;
  updatedAt: string | null;
}

export const UpdatePlatformRenewalNoticeSchema = z
  .object({
    enabled: z.boolean().optional(),
    daysBefore: z
      .number({ invalid_type_error: 'Indica los días antes del vencimiento.' })
      .int('Los días deben ser un número entero.')
      .min(1, 'Como mínimo, 1 día antes.')
      .max(30, 'Como mucho, 30 días antes.')
      .optional(),
  })
  .refine((v) => v.enabled !== undefined || v.daysBefore !== undefined, {
    message: 'No hay nada que guardar.',
  });
export type UpdatePlatformRenewalNoticeInput = z.infer<typeof UpdatePlatformRenewalNoticeSchema>;

/** Un aviso de renovación enviado (o que no llegó a nadie). */
export interface PlatformRenewalNoticeDto {
  id: string;
  tenantId: string;
  tenantName: string;
  periodEnd: string;
  amount: number;
  recipients: number;
  delivered: number;
  problem: string | null;
  sentAt: string;
}

export interface PlatformRenewalNoticeRunDto {
  /** Avisos enviados en esta ejecución. */
  sent: number;
  /** Tenants a los que les tocaba pero ya se les había avisado de este periodo. */
  alreadyNotified: number;
  /** Avisos que no llegaron a nadie (sin dirección o bloqueada). */
  undelivered: number;
}

/**
 * ¿Toca el aviso de renovación? Faltan `daysBefore` días (de calendario, en
 * hora de Madrid) o menos para el fin del periodo y aún no ha vencido.
 */
export function renewalNoticeDue(
  periodEndDay: string,
  todayDay: string,
  daysBefore: number,
): boolean {
  const diff = Math.round(
    (Date.parse(`${periodEndDay}T00:00:00Z`) - Date.parse(`${todayDay}T00:00:00Z`)) / 86_400_000,
  );
  return diff >= 0 && diff <= daysBefore;
}

/** Día de calendario en Madrid (AAAA-MM-DD). */
export function madridDayKey(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });
}
