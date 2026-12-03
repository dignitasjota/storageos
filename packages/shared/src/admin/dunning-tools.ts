import { z } from 'zod';

/**
 * Herramientas de los recordatorios de impago de la suscripción (panel del
 * super admin): promesa de pago por tenant, vista previa e historial del
 * escalado y textos propios de cada paso.
 */

// ------------------------------------------------------------- promesa de pago

/** Por qué se cerró una promesa de pago. */
export type PaymentPromiseEndReason = 'paid' | 'expired' | 'removed' | 'replaced';

export const PAYMENT_PROMISE_END_LABELS: Record<PaymentPromiseEndReason, string> = {
  paid: 'Pagó',
  expired: 'Venció sin pagar',
  removed: 'Quitada',
  replaced: 'Sustituida por otra',
};

/** Una promesa de pago: no se le reclama la cuota hasta el día `until` (incluido). */
export interface AdminPaymentPromiseDto {
  id: string;
  tenantId: string;
  /** Último día sin reclamar (YYYY-MM-DD, hora de Madrid). */
  until: string;
  reason: string;
  createdAt: string;
  createdByName: string | null;
  /** Ya pasó el día y no se ha cerrado aún (la tarea diaria la cierra). */
  expired: boolean;
  endedAt: string | null;
  endedReason: PaymentPromiseEndReason | null;
}

/** La promesa vigente de un tenant y las anteriores. */
export interface AdminPaymentPromisesDto {
  active: AdminPaymentPromiseDto | null;
  history: AdminPaymentPromiseDto[];
}

/** Tope de días de una promesa (desde hoy). */
export const PAYMENT_PROMISE_MAX_DAYS = 120;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Crear (o sustituir) la promesa de pago de un tenant. */
export const CreatePaymentPromiseSchema = z.object({
  until: z
    .string({ required_error: 'Indica hasta qué día no se le reclama' })
    .regex(ISO_DAY, 'La fecha tiene que tener el formato AAAA-MM-DD'),
  reason: z
    .string({ required_error: 'Indica el motivo' })
    .trim()
    .min(3, 'Indica el motivo (al menos 3 caracteres)')
    .max(500, 'El motivo no puede pasar de 500 caracteres'),
});
export type CreatePaymentPromiseInput = z.infer<typeof CreatePaymentPromiseSchema>;
