import { z } from 'zod';

import type { PlatformNewsOptOutDto } from './platform-news';
import type { EmailSuppressionDto } from '../communications/schemas';

/**
 * Salud de la entrega de los correos: tasas de rebotes, quejas de spam y
 * fallos de los últimos 30 días, en total, por proveedor y por tipo de correo,
 * y avisos en «Hoy» del super admin cuando una pasa de su umbral. La cuenta de
 * envío (Brevo/Resend) es compartida por la plataforma y todos los tenants:
 * una mala racha afecta a todos.
 */
export const EMAIL_HEALTH_WINDOW_DAYS = 30;

export interface EmailHealthThresholds {
  /** Rebotes sobre los correos que salieron, en %. */
  bouncePct: number;
  /** Quejas de spam sobre los correos que salieron, en %. */
  complaintPct: number;
  /** Fallos (el proveedor no lo aceptó) sobre los correos que salieron, en %. */
  failurePct: number;
  /** Correos mínimos en el periodo para avisar (con menos no hay racha). */
  minVolume: number;
}

/**
 * Por defecto: 3 % de rebotes y 5 % de fallos (Brevo y Resend empiezan a
 * revisar una cuenta por encima de eso) y 0,1 % de quejas (Google y Yahoo
 * piden quedarse por debajo del 0,3 %).
 */
export const DEFAULT_EMAIL_HEALTH_THRESHOLDS: EmailHealthThresholds = {
  bouncePct: 3,
  complaintPct: 0.1,
  failurePct: 5,
  minVolume: 50,
};

const pct = z.number().gt(0, 'Tiene que ser mayor que 0').max(100, 'Como mucho 100');

export const UpdateEmailHealthSettingsSchema = z.object({
  bouncePct: pct,
  complaintPct: pct,
  failurePct: pct,
  minVolume: z.number().int().min(1).max(1_000_000),
});
export type UpdateEmailHealthSettingsInput = z.infer<typeof UpdateEmailHealthSettingsSchema>;

/** Recuentos de un grupo de correos en el periodo. */
export interface EmailHealthCounts {
  /** Todos los registrados (también los que no salieron por estar bloqueados). */
  total: number;
  /** Los que se entregaron al proveedor: el total menos los bloqueados y los pendientes. */
  sent: number;
  delivered: number;
  bounced: number;
  failed: number;
  complained: number;
  /** No salieron porque la dirección está bloqueada. */
  suppressed: number;
}

export interface EmailHealthRates {
  /** En % de `sent`; null si no salió ninguno. */
  bounceRate: number | null;
  complaintRate: number | null;
  failureRate: number | null;
}

export type EmailHealthMetric = 'bounce' | 'complaint' | 'failure';

export const EMAIL_HEALTH_METRICS: readonly EmailHealthMetric[] = [
  'bounce',
  'complaint',
  'failure',
];

export const EMAIL_HEALTH_METRIC_LABELS: Record<EmailHealthMetric, string> = {
  bounce: 'rebotes',
  complaint: 'quejas de spam',
  failure: 'fallos',
};

/** De qué grupo es una fila: la plataforma entera, un proveedor, un tipo o los tenants. */
export type EmailHealthScope = 'platform' | 'provider' | 'kind' | 'tenants';

export interface PlatformEmailHealthRowDto extends EmailHealthCounts, EmailHealthRates {
  /** Clave estable del grupo (`platform`, `provider:brevo`, `kind:invoice`, `tenants`…). */
  key: string;
  scope: EmailHealthScope;
  label: string;
  /** Métricas por encima de su umbral (solo con el volumen mínimo). */
  over: EmailHealthMetric[];
}

/** Un aviso de «Hoy»: una tasa de un grupo por encima de su umbral. */
export interface PlatformEmailHealthAlertDto {
  /** `<clave del grupo>:<métrica>`: lo que se aparta en «Hoy». */
  key: string;
  scope: EmailHealthScope;
  label: string;
  metric: EmailHealthMetric;
  ratePct: number;
  thresholdPct: number;
  count: number;
  sent: number;
  /** Apartado que ha vuelto a salir porque ha empeorado. */
  reappeared?: boolean;
  reappearedReason?: string;
}

export interface PlatformEmailHealthDto {
  windowDays: number;
  /** Desde cuándo (inicio del periodo). */
  since: string;
  thresholds: EmailHealthThresholds;
  /** Correos de la plataforma (los de «Correos enviados»). */
  platform: PlatformEmailHealthRowDto;
  byProvider: PlatformEmailHealthRowDto[];
  byKind: PlatformEmailHealthRowDto[];
  /** Correos de los tenants a sus inquilinos, propietarios y asesoría (Comunicaciones). */
  tenants: PlatformEmailHealthRowDto;
  tenantsByProvider: PlatformEmailHealthRowDto[];
  /** Lo que sale en «Hoy». */
  alerts: PlatformEmailHealthAlertDto[];
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

/** Tasas en % sobre los correos que salieron (sin los bloqueados). */
export function emailHealthRates(c: EmailHealthCounts): EmailHealthRates {
  if (c.sent <= 0) return { bounceRate: null, complaintRate: null, failureRate: null };
  return {
    bounceRate: round((c.bounced / c.sent) * 100),
    complaintRate: round((c.complained / c.sent) * 100),
    failureRate: round((c.failed / c.sent) * 100),
  };
}

const RATE_OF: Record<EmailHealthMetric, keyof EmailHealthRates> = {
  bounce: 'bounceRate',
  complaint: 'complaintRate',
  failure: 'failureRate',
};
const COUNT_OF: Record<EmailHealthMetric, keyof EmailHealthCounts> = {
  bounce: 'bounced',
  complaint: 'complained',
  failure: 'failed',
};
const THRESHOLD_OF: Record<EmailHealthMetric, keyof EmailHealthThresholds> = {
  bounce: 'bouncePct',
  complaint: 'complaintPct',
  failure: 'failurePct',
};

/** Las métricas que pasan de su umbral (nada si no llega al volumen mínimo). */
export function emailHealthOver(
  row: EmailHealthCounts & EmailHealthRates,
  t: EmailHealthThresholds,
): EmailHealthMetric[] {
  if (row.sent < t.minVolume) return [];
  return EMAIL_HEALTH_METRICS.filter((m) => {
    const rate = row[RATE_OF[m]];
    return rate !== null && row[COUNT_OF[m]] > 0 && rate > t[THRESHOLD_OF[m]];
  });
}

/** Fila completa (tasas y métricas por encima del umbral) a partir de los recuentos. */
export function emailHealthRow(
  base: { key: string; scope: EmailHealthScope; label: string },
  counts: EmailHealthCounts,
  t: EmailHealthThresholds,
): PlatformEmailHealthRowDto {
  const rates = emailHealthRates(counts);
  const row = { ...base, ...counts, ...rates };
  return { ...row, over: emailHealthOver(row, t) };
}

/**
 * Avisos de «Hoy»: el total de la plataforma, cada proveedor y los correos de
 * los tenants. Los tipos de correo no avisan (salen en la pantalla): con pocos
 * correos por tipo darían avisos por un solo rebote.
 */
export function emailHealthAlerts(
  rows: readonly PlatformEmailHealthRowDto[],
  t: EmailHealthThresholds,
): PlatformEmailHealthAlertDto[] {
  const out: PlatformEmailHealthAlertDto[] = [];
  for (const row of rows) {
    if (row.scope === 'kind') continue;
    for (const metric of row.over) {
      out.push({
        key: `${row.key}:${metric}`,
        scope: row.scope,
        label: row.label,
        metric,
        ratePct: row[RATE_OF[metric]] ?? 0,
        thresholdPct: t[THRESHOLD_OF[metric]],
        count: row[COUNT_OF[metric]],
        sent: row.sent,
      });
    }
  }
  // Las quejas primero (lo que más daña), después lo más alejado del umbral.
  const weight: Record<EmailHealthMetric, number> = { complaint: 0, bounce: 1, failure: 2 };
  return out.sort(
    (a, b) =>
      weight[a.metric] - weight[b.metric] ||
      b.ratePct / b.thresholdPct - a.ratePct / a.thresholdPct,
  );
}

/** «3,25 %» (o «—» sin correos). */
export function formatHealthRate(rate: number | null): string {
  if (rate === null) return '—';
  const digits = rate > 0 && rate < 1 ? 2 : 1;
  return `${rate.toLocaleString('es-ES', { maximumFractionDigits: digits })} %`;
}

/** Texto del aviso: «Brevo: 4,2 % de rebotes (umbral 3 %) · 21 de 500 correos». */
export function emailHealthAlertText(a: PlatformEmailHealthAlertDto): string {
  return `${a.label}: ${formatHealthRate(a.ratePct)} de ${EMAIL_HEALTH_METRIC_LABELS[a.metric]} (umbral ${formatHealthRate(a.thresholdPct)}) · ${a.count} de ${a.sent} correos`;
}

const PROVIDER_LABELS: Record<string, string> = {
  brevo: 'Brevo',
  resend: 'Resend',
  smtp: 'SMTP',
  mailpit: 'Mailpit',
  auto: 'Automático',
};

/** «Brevo», «Resend»… (o «Sin proveedor» si no salió). */
export function emailProviderLabel(provider: string | null): string {
  if (!provider) return 'Sin proveedor';
  return PROVIDER_LABELS[provider.toLowerCase()] ?? provider;
}

// ---------------------------------------------------------------- dirección

/** Usuario de un tenant con esa dirección (para corregirla desde la ficha). */
export interface PlatformEmailAddressUserDto {
  id: string;
  tenantId: string;
  tenantName: string;
  fullName: string;
  role: string;
  isActive: boolean;
  emailVerified: boolean;
}

/** Ficha de una dirección en «Correos enviados». */
export interface PlatformEmailAddressDto {
  email: string;
  /** La dirección parece mal escrita: la corregida (`suggestEmailFix`). */
  suggestion: string | null;
  /** Bloqueo total (rebote permanente, email inválido…): no recibe nada. */
  blocked: EmailSuppressionDto | null;
  /** Bloqueos de comunicaciones comerciales de un tenant concreto (queja a una campaña). */
  tenantSuppressions: EmailSuppressionDto[];
  /** De baja de las novedades y ofertas de TrasterOS, y por qué. */
  newsOptOut: PlatformNewsOptOutDto | null;
  users: PlatformEmailAddressUserDto[];
  /** Tenants que la tienen como email de facturación. */
  billingTenants: { tenantId: string; tenantName: string }[];
  counts: {
    total: number;
    delivered: number;
    bounced: number;
    failed: number;
    suppressed: number;
    complained: number;
    lastAt: string | null;
  };
}

export const EmailAddressSchema = z.object({
  email: z.string().trim().toLowerCase().email('Email no válido').max(320),
});
export type EmailAddressInput = z.infer<typeof EmailAddressSchema>;

/** Qué pasó al quitar el bloqueo en Brevo. */
export type BrevoUnblockResult = 'removed' | 'not_blocked' | 'not_configured' | 'failed';

export const BREVO_UNBLOCK_LABELS: Record<BrevoUnblockResult, string> = {
  removed: 'También se ha quitado en Brevo.',
  not_blocked: 'Brevo no la tenía bloqueada.',
  not_configured: 'Brevo no está configurado: solo se ha quitado aquí.',
  failed: 'No se ha podido quitar en Brevo: quítala a mano en Brevo (Contactos → Bloqueados).',
};

/** Desbloquear el email de un inquilino desde su ficha. */
export interface ClearEmailBlockResultDto {
  removed: number;
  /** Qué pasó en Brevo (null si no había un bloqueo total que quitar allí). */
  brevo: BrevoUnblockResult | null;
  /** Lo bloqueó Resend: su lista no se puede quitar desde aquí. */
  checkResend: boolean;
}

/** Resend tiene su propia lista de bloqueo y la app no la cambia. */
export const RESEND_SUPPRESSION_NOTE =
  'Resend tiene su propia lista: si la bloqueó, quítala también en su panel (Suppressions).';

export interface UnblockEmailAddressResultDto {
  email: string;
  /** Bloqueos quitados de la lista de la plataforma. */
  removed: number;
  brevo: BrevoUnblockResult;
}

/** Reenviar un correo, a la misma dirección o a otra (p. ej. la corregida). */
export const ResendPlatformEmailSchema = z.object({
  to: z.string().trim().toLowerCase().email('Email no válido').max(320).optional(),
});
export type ResendPlatformEmailInput = z.infer<typeof ResendPlatformEmailSchema>;
