import { z } from 'zod';

import { ApplicationFeePctSchema } from '../stripe-connect';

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

/** Un uso de un cupón de plataforma. */
export interface PlatformCouponRedemptionDto {
  id: string;
  tenantId: string;
  tenantName: string;
  source: 'manual' | 'stripe';
  discount: number | null;
  createdAt: string;
}

export interface PlatformCouponRedemptionsDto {
  items: PlatformCouponRedemptionDto[];
  totalDiscount: number;
  tenants: number;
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
  months: { month: string; fee: number; charges: number }[];
  topTenants: { tenantId: string; tenantName: string; fee: number }[];
  total: number;
}
