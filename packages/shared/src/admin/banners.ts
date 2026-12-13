/**
 * Banners de la plataforma en el panel del tenant: quién los ve y en qué orden.
 * Funciones puras (las usan el API y la pantalla del super admin).
 */

/** Situación del tenant para el público de un banner (una sola por tenant). */
export const PLATFORM_BANNER_AUDIENCE_STATES = [
  'trial',
  'active',
  'past_due',
  'read_only',
  'suspended',
  'cancelled',
] as const;
export type PlatformBannerAudienceState = (typeof PLATFORM_BANNER_AUDIENCE_STATES)[number];

export const PLATFORM_BANNER_AUDIENCE_LABELS: Record<PlatformBannerAudienceState, string> = {
  trial: 'En prueba',
  active: 'Al día',
  past_due: 'Con un pago pendiente',
  read_only: 'Solo lectura',
  suspended: 'Suspendidos',
  cancelled: 'Dados de baja',
};

/**
 * Sin estados elegidos, el banner es para todos salvo los dados de baja: un
 * aviso general no les sirve (solo pueden consultar y exportar). Para
 * escribirles hay que marcarlos a propósito.
 */
export const PLATFORM_BANNER_DEFAULT_STATES: readonly PlatformBannerAudienceState[] =
  PLATFORM_BANNER_AUDIENCE_STATES.filter((s) => s !== 'cancelled');

/** Orden de los niveles: un crítico va siempre antes que un aviso o una información. */
export const PLATFORM_BANNER_LEVEL_RANK: Record<string, number> = {
  critical: 3,
  warning: 2,
  info: 1,
};

export interface PlatformBannerOrderFields {
  level: string;
  priority: number;
  /** ISO o Date: a igualdad de nivel y prioridad, el más reciente. */
  contentUpdatedAt: string | Date;
  id: string;
}

/** Comparador: nivel (crítico > aviso > información), prioridad, contenido más reciente. */
export function comparePlatformBanners(
  a: PlatformBannerOrderFields,
  b: PlatformBannerOrderFields,
): number {
  const level =
    (PLATFORM_BANNER_LEVEL_RANK[b.level] ?? 0) - (PLATFORM_BANNER_LEVEL_RANK[a.level] ?? 0);
  if (level !== 0) return level;
  if (b.priority !== a.priority) return b.priority - a.priority;
  const ta = new Date(a.contentUpdatedAt).getTime();
  const tb = new Date(b.contentUpdatedAt).getTime();
  if (tb !== ta) return tb - ta;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export interface PlatformBannerAudience {
  plans: string[];
  statuses: string[];
}

/** Estados a los que llega un banner (vacío = todos salvo los dados de baja). */
export function bannerAudienceStates(statuses: string[]): string[] {
  return statuses.length > 0 ? statuses : [...PLATFORM_BANNER_DEFAULT_STATES];
}

/** ¿Le toca este banner a un tenant con este plan y esta situación? */
export function bannerMatchesTenant(
  banner: PlatformBannerAudience,
  tenant: { plan: string | null; state: PlatformBannerAudienceState; demo?: boolean },
): boolean {
  // La cuenta de demostración de los comerciales no recibe banners.
  if (tenant.demo) return false;
  if (banner.plans.length > 0 && (tenant.plan == null || !banner.plans.includes(tenant.plan))) {
    return false;
  }
  return bannerAudienceStates(banner.statuses).includes(tenant.state);
}

/** ¿El público de `a` contiene entero el de `b`? (Entonces `a` lo tapa si va antes.) */
export function bannerAudienceCovers(
  a: PlatformBannerAudience,
  b: PlatformBannerAudience,
): boolean {
  const plansOk =
    a.plans.length === 0 || (b.plans.length > 0 && b.plans.every((p) => a.plans.includes(p)));
  if (!plansOk) return false;
  const aStates = bannerAudienceStates(a.statuses);
  return bannerAudienceStates(b.statuses).every((s) => aStates.includes(s));
}

/**
 * ¿Cambió lo que se lee? Solo entonces un banner cerrado vuelve a verse (no por
 * guardar sin cambios ni por tocar la prioridad, el público o las fechas).
 */
export function bannerContentChanged(
  before: { message: string; level: string; linkUrl: string | null; linkLabel: string | null },
  after: { message: string; level: string; linkUrl: string | null; linkLabel: string | null },
): boolean {
  return (
    before.message.trim() !== after.message.trim() ||
    before.level !== after.level ||
    (before.linkUrl ?? null) !== (after.linkUrl ?? null) ||
    ((before.linkUrl ? before.linkLabel : null) ?? null) !==
      ((after.linkUrl ? after.linkLabel : null) ?? null)
  );
}

// ── Banner automático de «Estado del servicio» ───────────────────────────────

/**
 * Quién crea el banner: el super admin, «Estado del servicio» (una incidencia)
 * o un mantenimiento programado.
 */
export const PLATFORM_BANNER_SOURCES = ['manual', 'service_status', 'maintenance'] as const;
export type PlatformBannerSource = (typeof PLATFORM_BANNER_SOURCES)[number];

/** Dónde ve el negocio el estado del servicio (su página de Soporte). */
export const SERVICE_STATUS_BANNER_LINK = '/support';

/** Texto del banner antes del mensaje, según la gravedad. */
export const SERVICE_STATUS_BANNER_PREFIX: Record<'degraded' | 'incident', string> = {
  degraded: 'Funcionamiento degradado',
  incident: 'Incidencia',
};

const BANNER_MESSAGE_MAX = 500;

export interface ServiceStatusBannerFields {
  message: string;
  level: 'warning' | 'critical';
  dismissible: boolean;
  linkUrl: string;
  linkLabel: string;
  plans: string[];
  statuses: PlatformBannerAudienceState[];
  priority: number;
}

/**
 * Banner que sale solo al publicar «funcionamiento degradado» (aviso, se puede
 * cerrar) o «incidencia» (crítico, no se cierra) en Estado del servicio: para
 * todos los tenants, también los dados de baja (pueden entrar a consultar y
 * exportar), con la prioridad máxima y un enlace a su Soporte.
 */
export function serviceStatusBanner(
  status: 'degraded' | 'incident',
  message: string | null,
): ServiceStatusBannerFields {
  const prefix = SERVICE_STATUS_BANNER_PREFIX[status];
  const text = (message ?? '').trim();
  let full = text ? `${prefix}: ${text}` : `${prefix}. Estamos en ello.`;
  if (full.length > BANNER_MESSAGE_MAX)
    full = `${full.slice(0, BANNER_MESSAGE_MAX - 1).trimEnd()}…`;
  return {
    message: full,
    level: status === 'incident' ? 'critical' : 'warning',
    dismissible: status !== 'incident',
    linkUrl: SERVICE_STATUS_BANNER_LINK,
    linkLabel: 'Ver el estado',
    plans: [],
    statuses: [...PLATFORM_BANNER_AUDIENCE_STATES],
    priority: 100,
  };
}

/** A cuántos tenants llega un público, por situación (sin la demo, que se cuenta aparte). */
export function bannerReachByState(
  banner: PlatformBannerAudience,
  tenants: { plan: string | null; state: PlatformBannerAudienceState; demo?: boolean }[],
): { tenants: number; byState: Record<PlatformBannerAudienceState, number>; demoExcluded: number } {
  const byState = Object.fromEntries(PLATFORM_BANNER_AUDIENCE_STATES.map((s) => [s, 0])) as Record<
    PlatformBannerAudienceState,
    number
  >;
  let count = 0;
  let demoExcluded = 0;
  for (const t of tenants) {
    if (bannerMatchesTenant(banner, t)) {
      count += 1;
      byState[t.state] += 1;
    } else if (t.demo && bannerMatchesTenant(banner, { ...t, demo: false })) {
      demoExcluded += 1;
    }
  }
  return { tenants: count, byState, demoExcluded };
}
