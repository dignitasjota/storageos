/**
 * Lógica pura de «Estado del servicio»: el formulario del super admin y qué
 * banner tapa al de una incidencia.
 */
import { bannerMatchesTenant, type PlatformBannerAudienceState } from './banners';

import type { AdminServiceStatusDto, ServiceBannerShadowDto, ServiceStatusValue } from './support';

export interface ServiceStatusForm {
  status: ServiceStatusValue;
  message: string;
  showBanner: boolean;
}

export interface ServiceStatusFormState {
  /** `updatedAt` de lo publicado sobre lo que se está escribiendo. */
  version: string;
  /** Cómo estaba el formulario al cargar esa versión. */
  base: ServiceStatusForm;
  form: ServiceStatusForm;
}

type ServerStatus = Pick<AdminServiceStatusDto, 'status' | 'message' | 'showBanner' | 'updatedAt'>;

/** El formulario que corresponde a lo publicado. */
export function serviceStatusForm(server: ServerStatus): ServiceStatusForm {
  return {
    status: server.status,
    message: server.message ?? '',
    // La casilla del banner solo se recuerda mientras dura la incidencia: la
    // siguiente empieza siempre marcada.
    showBanner: server.status === 'ok' ? true : server.showBanner,
  };
}

export function loadServiceStatusForm(server: ServerStatus): ServiceStatusFormState {
  const form = serviceStatusForm(server);
  return { version: server.updatedAt, base: form, form };
}

export function serviceStatusFormTouched(state: ServiceStatusFormState): boolean {
  const { form, base } = state;
  return (
    form.status !== base.status ||
    form.message !== base.message ||
    form.showBanner !== base.showBanner
  );
}

/**
 * Qué hacer cuando la pantalla vuelve a pedir el estado (al recuperar el foco,
 * o porque cambian las cifras del banner): lo que se está escribiendo no se
 * pisa. Solo se rellena de nuevo si se ha publicado otra cosa y no se había
 * tocado nada.
 */
export function syncServiceStatusForm(
  state: ServiceStatusFormState | null,
  server: ServerStatus,
): ServiceStatusFormState {
  if (!state) return loadServiceStatusForm(server);
  if (state.version === server.updatedAt) return state;
  return serviceStatusFormTouched(state) ? state : loadServiceStatusForm(server);
}

export interface ServiceBannerAhead {
  message: string;
  dismissible: boolean;
  plans: string[];
  statuses: string[];
}

/**
 * De los banners visibles que van por delante del de la incidencia, el que se
 * lo tapa a alguien: primero uno que no se puede cerrar, y de esos el que a más
 * tenants afecta.
 */
export function serviceBannerShadow(
  target: { plans: string[]; statuses: string[] },
  ahead: ServiceBannerAhead[],
  tenants: { plan: string | null; state: PlatformBannerAudienceState; demo?: boolean }[],
): ServiceBannerShadowDto | null {
  const audience = tenants.filter((t) => bannerMatchesTenant(target, t));
  const covering = ahead
    .map((b) => ({
      message: b.message,
      dismissible: b.dismissible,
      tenants: audience.filter((t) => bannerMatchesTenant(b, t)).length,
    }))
    .filter((b) => b.tenants > 0)
    .sort((a, b) => Number(a.dismissible) - Number(b.dismissible) || b.tenants - a.tenants);
  return covering[0] ?? null;
}

/** Días que un banner automático ya terminado sigue en la lista de Banners. */
export const SERVICE_STATUS_BANNER_KEEP_DAYS = 7;

/** Un banner de una incidencia resuelta hace tiempo: se recoge aparte. */
export function isOldServiceStatusBanner(
  banner: { source: string; state: string; endsAt: string | null },
  now = new Date(),
): boolean {
  if (banner.source === 'manual' || banner.state !== 'ended' || !banner.endsAt) {
    return false;
  }
  return now.getTime() - Date.parse(banner.endsAt) > SERVICE_STATUS_BANNER_KEEP_DAYS * 86_400_000;
}

/** A partir de cuántas horas sin publicar nada «Hoy» lo recuerda en tono de alerta. */
export const SERVICE_INCIDENT_STALE_HOURS = 4;

/** Horas completas sin actualizar una incidencia abierta (null si es reciente). */
export function staleIncidentHours(updatedAt: string, now = new Date()): number | null {
  const hours = Math.floor((now.getTime() - Date.parse(updatedAt)) / 3_600_000);
  return hours >= SERVICE_INCIDENT_STALE_HOURS ? hours : null;
}
