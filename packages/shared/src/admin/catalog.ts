import { z } from 'zod';

import { ApplicationFeePctSchema } from '../stripe-connect';

import type {
  CouponRedemptionSource,
  PlatformCouponPaymentDto,
  PlatformCouponResultsDto,
} from './coupon-tools';

/** Tramo de precio de un extra: desde `minQuantity` unidades, `unitPrice` cada una. */
export const AddonPriceTierSchema = z.object({
  minQuantity: z.number().int().min(1).max(100000),
  unitPrice: z.number().min(0).max(100000),
});
export type AddonPriceTier = z.infer<typeof AddonPriceTierSchema>;

export const AddonPriceTiersSchema = z
  .array(AddonPriceTierSchema)
  .max(10)
  .refine((tiers) => new Set(tiers.map((t) => t.minQuantity)).size === tiers.length, {
    message: 'Cada tramo debe empezar en una cantidad distinta',
  });

/** Lee los tramos guardados (jsonb) y los ordena por cantidad. */
export function parseAddonPriceTiers(value: unknown): AddonPriceTier[] {
  const parsed = AddonPriceTiersSchema.safeParse(value);
  if (!parsed.success) return [];
  return [...parsed.data].sort((a, b) => a.minQuantity - b.minQuantity);
}

/**
 * Precio por unidad de un extra para una cantidad: el del tramo más alto que
 * alcanza (desde 1 unidad, el precio base si no hay tramo que lo cubra).
 */
export function addonUnitPrice(
  basePrice: number,
  tiers: AddonPriceTier[] | null | undefined,
  quantity: number,
): number {
  let price = basePrice;
  for (const t of [...(tiers ?? [])].sort((a, b) => a.minQuantity - b.minQuantity)) {
    if (quantity >= t.minQuantity) price = t.unitPrice;
  }
  return Math.round(price * 100) / 100;
}

/** Vista previa de un cambio de precio de un plan. */
export interface PlanPricePreviewDto {
  planId: string;
  /** Tenants en el plan (sin borrar). */
  tenants: number;
  /** De ellos, los que pagan (suscripción activa, sin exentos). */
  payingTenants: number;
  /** De los que pagan, los que pagan por meses y los que pagan por años. */
  monthlyPayers: number;
  yearlyPayers: number;
  /** De los que pagan, los que lo hacen por Stripe. */
  stripeTenants: number;
  /** MRR del plan sin IVA (como en Métricas). */
  currentMrr: number;
  /**
   * El precio va congelado en cada suscripción: quien ya está en el plan
   * conserva el suyo, así que el MRR de hoy no cambia (`newMrr = currentMrr`).
   */
  newMrr: number;
  delta: number;
  newPriceMonthly: number | null;
  newPriceYearly: number | null;
}

/** Un cambio de precio de un plan o extra. */
export interface CatalogPriceChangeDto {
  id: string;
  kind: 'plan' | 'addon';
  itemId: string;
  itemName: string;
  oldPriceMonthly: number | null;
  newPriceMonthly: number | null;
  oldPriceYearly: number | null;
  newPriceYearly: number | null;
  superAdminName: string | null;
  createdAt: string;
}

/** Un canje de un cupón de plataforma (uno por cupón y tenant). */
export interface PlatformCouponRedemptionDto {
  id: string;
  tenantId: string;
  tenantName: string;
  /** Cómo se canjeó (`COUPON_REDEMPTION_SOURCE_LABELS`). */
  source: CouponRedemptionSource;
  discount: number | null;
  createdAt: string;
}

export interface PlatformCouponRedemptionsDto {
  items: PlatformCouponRedemptionDto[];
  totalDiscount: number;
  tenants: number;
  /** Cobros con el cupón aplicado (los 500 más recientes), con su vía. */
  payments: PlatformCouponPaymentDto[];
  /** Resultado del cupón: captados, a quién se le acabó y cuántos siguen pagando. */
  results: PlatformCouponResultsDto;
}

/**
 * Estado de una propuesta: enviada, aceptada (por el tenant, o marcada a mano),
 * rechazada, caducada (pasó su fecha sin aceptarla) o sustituida (se le envió
 * otra después).
 */
export const QuoteOfferStatusEnum = z.enum([
  'sent',
  'accepted',
  'rejected',
  'expired',
  'superseded',
]);
export type QuoteOfferStatus = z.infer<typeof QuoteOfferStatusEnum>;

export const QUOTE_OFFER_STATUS_LABELS: Record<QuoteOfferStatus, string> = {
  sent: 'Enviada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  expired: 'Caducada',
  superseded: 'Sustituida',
};

/** A mano, el super admin solo marca aceptada, rechazada o la vuelve a «enviada». */
export const UpdateQuoteOfferSchema = z.object({
  status: z.enum(['sent', 'accepted', 'rejected']),
});
export type UpdateQuoteOfferInput = z.infer<typeof UpdateQuoteOfferSchema>;

/** Una propuesta de cuota enviada a un tenant. */
export interface PlatformQuoteOfferDto {
  id: string;
  /** null = enviada a un lead que aún no tiene cuenta. */
  tenantId: string | null;
  tenantName: string | null;
  leadId: string | null;
  leadName: string | null;
  planId: string;
  planName: string;
  cycle: 'monthly' | 'yearly';
  addons: { addonId: string; quantity: number }[];
  couponCode: string | null;
  total: number;
  status: QuoteOfferStatus;
  resolvedAt: string | null;
  createdAt: string;
  /** Primera vez que abrió el enlace del correo. */
  openedAt: string | null;
  /** Veces que ha abierto el enlace del correo. */
  openCount: number;
  /** Última vez que lo abrió. */
  lastOpenedAt: string | null;
  /** Hasta cuándo vale (null = sin fecha). */
  expiresAt: string | null;
  /** Caducada (o enviada y ya fuera de plazo). */
  expired: boolean;
  /** Cuánto dura el descuento del cupón (null = siempre o sin cupón). */
  couponMonths: number | null;
  superAdminName: string | null;
  /** Enlace para aceptarla: Suscripción del tenant, o el registro si es de un lead. */
  acceptUrl: string;
  /**
   * Abierta pero ya no se puede aceptar (plan desactivado, cupón caducado,
   * desactivado o agotado): el motivo y su texto. null si aún vale.
   */
  invalidReason: string | null;
  invalidLabel: string | null;
  /** Se recordó al cliente que iba a caducar. */
  reminderSentAt: string | null;
}

export interface PlatformQuoteOffersDto {
  items: PlatformQuoteOfferDto[];
  /** Últimos 90 días. */
  stats: {
    /** Enviadas (todas menos las sustituidas antes de contestar). */
    sent: number;
    accepted: number;
    rejected: number;
    expired: number;
    conversionPct: number | null;
  };
}

/** Comisión propia de un tenant por los cobros con tarjeta. */
export const SetTenantApplicationFeeSchema = z.object({
  /** null = vuelve a la comisión general. */
  applicationFeePct: ApplicationFeePctSchema.nullable(),
});
export type SetTenantApplicationFeeInput = z.infer<typeof SetTenantApplicationFeeSchema>;

export interface TenantApplicationFeeDto {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  applicationFeePct: number;
  /**
   * Cobra la tarjeta de sus inquilinos con su Stripe ahora mismo. Si no, la
   * comisión no se aplica a nada hasta que lo active.
   */
  chargesWithStripe: boolean;
}

/**
 * Comisión que se ha quedado la plataforma, neta de lo devuelto en los
 * reembolsos (un contracargo no la devuelve), por mes en hora de España.
 */
export interface ApplicationFeeReportDto {
  /**
   * Por mes: comisión neta, cobros con comisión, lo cobrado en esos cobros
   * (neto de reembolsos; un contracargo cuenta como cobrado porque la comisión
   * se mantiene) y el porcentaje efectivo (comisión / cobrado).
   */
  months: {
    month: string;
    fee: number;
    charges: number;
    collected: number;
    effectivePct: number | null;
  }[];
  topTenants: { tenantId: string; tenantName: string; fee: number }[];
  /** Todos los tenants con comisión en el periodo, con su comisión de cada mes. */
  tenants: {
    tenantId: string;
    tenantName: string;
    fee: number;
    collected: number;
    effectivePct: number | null;
    /** Comisión por mes (`YYYY-MM`), solo los meses con algo. */
    byMonth: Record<string, number>;
  }[];
  total: number;
  collected: number;
  effectivePct: number | null;
}
