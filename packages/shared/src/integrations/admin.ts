import { z } from 'zod';

// ============================================================================
// «Webhooks de los tenants» (panel del super admin)
// ============================================================================

/** De peor a mejor: así se ordena la lista. */
export const ADMIN_WEBHOOK_STATES = ['paused', 'failing', 'stuck', 'ok', 'idle'] as const;
export type AdminWebhookState = (typeof ADMIN_WEBHOOK_STATES)[number];

export const ADMIN_WEBHOOK_STATE_LABELS: Record<AdminWebhookState, string> = {
  paused: 'En pausa',
  failing: 'Fallando',
  stuck: 'Con envíos atascados',
  ok: 'Funciona',
  idle: 'Sin actividad',
};

export interface AdminWebhookHealthDto {
  webhookId: string;
  name: string;
  /** Solo el servidor: la dirección completa puede llevar un token. */
  host: string;
  state: AdminWebhookState;
  pausedAt: string | null;
  failingSince: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  /** Últimos 7 días, sin contar las pruebas. */
  delivered7d: number;
  failed7d: number;
  pending: number;
  /** Pendientes que llevan más de una hora sin intentarse. */
  stuck: number;
}

export interface AdminTenantWebhooksDto {
  tenantId: string;
  tenantName: string;
  /** El peor estado de sus webhooks. */
  state: AdminWebhookState;
  webhooks: AdminWebhookHealthDto[];
}

export interface AdminWebhooksHealthDto {
  totals: {
    tenants: number;
    webhooks: number;
    paused: number;
    failing: number;
    pending: number;
    stuck: number;
    delivered7d: number;
    failed7d: number;
  };
  tenants: AdminTenantWebhooksDto[];
}

// ---------------------------------------------------------------- limpieza

export const WEBHOOK_RETENTION_MIN_DAYS = 7;
export const WEBHOOK_RETENTION_MAX_DAYS = 3650;

/** `null` = volver al plazo del servidor. */
export const UpdateWebhookRetentionSchema = z.object({
  retentionDays: z
    .number()
    .int('El número de días tiene que ser entero')
    .min(WEBHOOK_RETENTION_MIN_DAYS, `El mínimo son ${WEBHOOK_RETENTION_MIN_DAYS} días`)
    .max(WEBHOOK_RETENTION_MAX_DAYS, `El máximo son ${WEBHOOK_RETENTION_MAX_DAYS} días`)
    .nullable(),
});
export type UpdateWebhookRetentionInput = z.infer<typeof UpdateWebhookRetentionSchema>;

export interface AdminWebhookRetentionDto {
  /** El que se aplica. */
  retentionDays: number;
  /** El elegido en el panel; null = el del servidor. */
  customDays: number | null;
  serverDays: number;
}

export interface AdminIncomingEventsDto {
  provider: 'stripe' | 'gocardless';
  total: number;
  last24h: number;
  last7d: number;
  /** Recibidos hace más de 10 minutos y sin terminar de procesar. */
  unfinished: number;
  lastReceivedAt: string | null;
}

export interface AdminWebhookStorageDto extends AdminWebhookRetentionDto {
  /** Lo que ocupa la tabla de envíos en disco, con sus índices. */
  tableBytes: number;
  topTenants: { tenantId: string; tenantName: string; deliveries: number }[];
  incoming: AdminIncomingEventsDto[];
  /** Las últimas limpiezas, la más reciente primero. */
  runs: {
    at: string;
    automatic: boolean;
    retentionDays: number;
    deleted: number;
    durationMs: number;
    error: string | null;
  }[];
}
