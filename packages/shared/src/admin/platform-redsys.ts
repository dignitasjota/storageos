import { z } from 'zod';

/**
 * Pago de la suscripción de un tenant con el TPV (Redsys) de la plataforma.
 * La configuración del TPV usa los mismos esquemas que el Redsys de los
 * tenants (`UpdateRedsysSettingsSchema` / `RedsysSettingsDto`).
 */

/** Lo que ve el tenant en Suscripción para pagar con tarjeta o Bizum. */
export interface TenantRedsysPaymentOptionsDto {
  /** Se le puede ofrecer el pago con el TPV de la plataforma. */
  available: boolean;
  cardEnabled: boolean;
  bizumEnabled: boolean;
  /** Importe de un mes (IVA incluido; con el cobro automático, también los extras). */
  amount: number;
  /** Meses vencidos sin pagar (1 si está al día): puede pagarlos de una vez. */
  monthsOwed: number;
  /** Meses que se pueden pagar de una vez (un plan por trastero, solo los que debe). */
  maxMonths: number;
  currency: string;
  /** Fin del periodo pagado: el pago lo extiende un mes desde aquí. */
  currentPeriodEnd: string | null;
  /** La suscripción tiene un pago pendiente. */
  pastDue: boolean;
  planName: string | null;
  /** El TPV admite guardar la tarjeta y cobrar solo cada mes. */
  cardOnFileAvailable: boolean;
  /** La suscripción se cobra sola con la tarjeta guardada. */
  autoCharge: boolean;
  savedCard: {
    last4: string | null;
    brand: string | null;
    expMonth: number | null;
    expYear: number | null;
    /** Motivo del último cobro automático rechazado. */
    lastError: string | null;
    /** Último día en que vale (null si el banco no dio la caducidad). */
    expiresOn?: string | null;
    /** `soon` = caduca en los próximos 30 días. */
    expiry?: RedsysCardExpiryState | null;
  } | null;
  /**
   * Importe de cada opción de «Pagar N meses» (el primero, un mes), tal como
   * lo cobra el TPV: con un cupón de cuotas limitadas no es la cuota por N.
   */
  monthOptions: { months: number; amount: number }[];
  /**
   * Lo mismo si guarda la tarjeta: desde ese pago la cuota lleva también los
   * extras (van en el mismo cargo del cobro automático).
   */
  monthOptionsWithCard: { months: number; amount: number }[];
  /**
   * Hay una tarjeta guardada pero el cobro automático está parado porque el
   * TPV o el pago por referencia están apagados: puede pagar a mano o quitarla.
   */
  autoChargePaused: boolean;
  /**
   * Cobro automático en marcha: `charging` (esperando al banco), `unanswered`
   * (sin respuesta del banco; lo revisamos) o `retrying` (el banco lo rechazó y
   * se reintenta el día `nextAttemptAt`).
   */
  pendingCharge: {
    state: 'charging' | 'unanswered' | 'retrying';
    nextAttemptAt: string | null;
  } | null;
  /**
   * Domiciliado con cuotas impagadas (adeudos devueltos o fuera de las
   * remesas): puede pagarlas con tarjeta o Bizum; no se guarda la tarjeta.
   */
  sepaArrears?: boolean;
  /** Por qué no se ofrece (cuando `available` es false). */
  reason:
    | 'not_configured'
    | 'not_manual'
    | 'free_plan'
    | 'exempt'
    | 'no_subscription'
    | 'cancelled'
    | null;
}

/** «Se cobró» / «No se cobró» de un cobro automático sin respuesta del banco. */
export const ResolveRedsysChargeSchema = z.object({ charged: z.boolean() });
export type ResolveRedsysChargeInput = z.infer<typeof ResolveRedsysChargeSchema>;

/**
 * Devolución o contracargo de un pago de la suscripción hecho por Redsys
 * (hecho en el panel del banco). Sin importe, todo el pago.
 */
export const RedsysRefundSchema = z.object({
  amount: z.number().positive().max(100_000).optional(),
  reason: z.string().trim().min(3).max(300),
});
export type RedsysRefundInput = z.infer<typeof RedsysRefundSchema>;

// ------------------------------------------------------------------------
// Caducidad de la tarjeta guardada
// ------------------------------------------------------------------------

/** Días antes de que caduque la tarjeta guardada en que se avisa al tenant. */
export const REDSYS_CARD_EXPIRY_NOTICE_DAYS = 30;

export type RedsysCardExpiryState = 'ok' | 'soon' | 'expired';

/**
 * Caducidad de una tarjeta (mes y año de la tarjeta): vale hasta el último día
 * de ese mes. `daysLeft` cuenta desde `todayKey` (`YYYY-MM-DD`, el día de
 * hoy en España); 0 = caduca hoy. `soon` = caduca en los próximos 30 días.
 * Sin mes o año válidos, null.
 */
export function redsysCardExpiry(
  expMonth: number | null | undefined,
  expYear: number | null | undefined,
  todayKey: string,
): { expiresOn: string; daysLeft: number; state: RedsysCardExpiryState } | null {
  if (!expMonth || !expYear || expMonth < 1 || expMonth > 12 || expYear < 2000) return null;
  const lastDay = new Date(Date.UTC(expYear, expMonth, 0));
  const expiresOn = lastDay.toISOString().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayKey);
  if (!m) return null;
  const today = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const daysLeft = Math.round((lastDay.getTime() - today) / 86_400_000);
  const state: RedsysCardExpiryState =
    daysLeft < 0 ? 'expired' : daysLeft <= REDSYS_CARD_EXPIRY_NOTICE_DAYS ? 'soon' : 'ok';
  return { expiresOn, daysLeft, state };
}

// ------------------------------------------------------------------------
// Actividad del TPV (pantalla del super admin)
// ------------------------------------------------------------------------

/**
 * Estado de un pedido tal como se enseña: además de los de la base, un cobro
 * automático que lleva 48 h sin respuesta (`unanswered`) y uno cobrado cuyo
 * pago no se pudo registrar (`unregistered`).
 */
export const REDSYS_ORDER_VIEW_STATUSES = [
  'pending',
  'charging',
  'unanswered',
  'paid',
  'unregistered',
  'failed',
  'replaced',
] as const;
export type RedsysOrderViewStatus = (typeof REDSYS_ORDER_VIEW_STATUSES)[number];

export const REDSYS_ORDER_STATUS_LABELS: Record<RedsysOrderViewStatus, string> = {
  pending: 'Sin terminar',
  charging: 'Cobrando',
  unanswered: 'Sin respuesta del banco',
  paid: 'Cobrado',
  unregistered: 'Cobrado sin registrar',
  failed: 'Rechazado',
  replaced: 'Sustituido',
};

/** Filtros de la lista de pedidos del TPV. */
export const PlatformRedsysOrdersQuerySchema = z.object({
  status: z.enum(REDSYS_ORDER_VIEW_STATUSES).optional(),
  kind: z.enum(['redirect', 'auto']).optional(),
  payMethod: z.enum(['card', 'bizum']).optional(),
  tenantId: z.string().uuid().optional(),
  /** Busca por número de pedido o nombre del tenant. */
  search: z.string().trim().max(80).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type PlatformRedsysOrdersQuery = z.infer<typeof PlatformRedsysOrdersQuerySchema>;

export interface PlatformRedsysOrderDto {
  order: string;
  tenantId: string;
  tenantName: string;
  /** `redirect` (paga el tenant en el TPV) | `auto` (cobro con la tarjeta guardada). */
  kind: 'redirect' | 'auto';
  payMethod: 'card' | 'bizum' | null;
  amount: number;
  months: number;
  status: RedsysOrderViewStatus;
  /** Código del banco tal cual (o `manual` / `sin respuesta` si lo resolvió el super admin). */
  dsResponse: string | null;
  /** El resultado en palabras (motivo del rechazo, quién lo resolvió…). */
  outcome: string | null;
  saveCard: boolean;
  createdAt: string;
  paidAt: string | null;
  /** Cuándo llegó el aviso del banco. */
  notifiedAt: string | null;
  paymentId: string | null;
  registerError: string | null;
}

export interface PlatformRedsysOrdersPageDto {
  items: PlatformRedsysOrderDto[];
  nextCursor: string | null;
}

/** Tenant que se cobra solo con su tarjeta guardada. */
export interface PlatformRedsysAutoChargeTenantDto {
  tenantId: string;
  tenantName: string;
  card: {
    last4: string | null;
    brand: string | null;
    expMonth: number | null;
    expYear: number | null;
    /** Último día en que vale (null si el banco no dio la caducidad). */
    expiresOn: string | null;
    expiry: RedsysCardExpiryState | null;
  };
  /** Cuota que se cobrará (IVA incluido; null si no se pudo calcular). */
  amount: number | null;
  /** Cuándo pasa el cobro (o el reintento); null si no se va a cobrar solo. */
  nextChargeAt: string | null;
  /**
   * `scheduled` (al día, se cobra el día que vence), `due` (vencido, se cobra
   * en la próxima pasada), `retrying`, `charging`, `unanswered`,
   * `unregistered`, `exhausted` (tres rechazos), `paused` (TPV o pago por
   * referencia apagados), `promise` (promesa de pago) o `cancel_scheduled`.
   */
  state:
    | 'scheduled'
    | 'due'
    | 'retrying'
    | 'charging'
    | 'unanswered'
    | 'unregistered'
    | 'exhausted'
    | 'paused'
    | 'promise'
    | 'cancel_scheduled';
  /** Rechazos de la cuota que toca (máximo 3). */
  failedAttempts: number;
  lastResult: {
    order: string;
    status: RedsysOrderViewStatus;
    at: string;
    amount: number;
    outcome: string | null;
  } | null;
}

export interface PlatformRedsysActivityDto {
  generatedAt: string;
  /** El TPV cobra solo (activo, con pago por referencia y una clave válida). */
  autoChargeRunning: boolean;
  /** Próxima pasada de la tarea del cobro automático. */
  nextRunAt: string;
  /** Últimos 30 días. */
  summary: {
    days: number;
    paidCount: number;
    paidAmount: number;
    failedCount: number;
    /** Cobros automáticos esperando al banco (menos de 48 h). */
    chargingCount: number;
    unansweredCount: number;
    unregisteredCount: number;
    autoChargeTenants: number;
    /** Cobros automáticos previstos en los próximos 7 días. */
    upcomingCount: number;
    upcomingAmount: number;
  };
  /** Último aviso recibido del banco (de cualquier pedido). */
  lastNotification: {
    at: string;
    order: string | null;
    result: 'approved' | 'denied' | 'bad_signature' | 'unknown_order' | 'mismatch' | 'no_key';
    tenantId: string | null;
    tenantName: string | null;
  } | null;
  /** Rechazos de los últimos 30 días agrupados por motivo. */
  rejections: { outcome: string; count: number; lastAt: string }[];
  /** Lo que hay que mirar: sin respuesta, cobrados sin registrar y cobrando. */
  attention: PlatformRedsysOrderDto[];
  autoChargeTenants: PlatformRedsysAutoChargeTenantDto[];
}

// ------------------------------------------------------------------------
// Avisos al tenant del cobro automático
// ------------------------------------------------------------------------

export type PlatformRedsysCardNoticeKind = 'charge_failed' | 'card_expiring' | 'card_expired';

export const REDSYS_CARD_NOTICE_LABELS: Record<PlatformRedsysCardNoticeKind, string> = {
  charge_failed: 'Primer rechazo del cobro',
  card_expiring: 'La tarjeta caduca pronto',
  card_expired: 'La tarjeta ha caducado',
};

export interface PlatformRedsysCardNoticeDto {
  id: string;
  tenantId: string;
  tenantName: string;
  kind: PlatformRedsysCardNoticeKind;
  detail: string | null;
  recipients: number;
  delivered: number;
  problem: string | null;
  sentAt: string;
}

export interface PlatformRedsysCardNoticesDto {
  enabled: boolean;
  recent: PlatformRedsysCardNoticeDto[];
}

export const UpdatePlatformRedsysCardNoticesSchema = z.object({ enabled: z.boolean() });
export type UpdatePlatformRedsysCardNoticesInput = z.infer<
  typeof UpdatePlatformRedsysCardNoticesSchema
>;

export interface PlatformRedsysCardNoticesRunDto {
  expiring: number;
  expired: number;
}
