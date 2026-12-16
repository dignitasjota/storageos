/**
 * Permiso de cookies de la web de un negocio, por categorías: analítica
 * (Google Analytics) y publicidad (Google Ads, Meta). Nada está marcado de
 * inicio y, sin elección, no se carga nada de Google (modo básico).
 */
export type TenantConsent = 'all' | 'analytics' | 'ads' | 'necessary';

export interface ConsentCategories {
  analytics: boolean;
  ads: boolean;
}

export const NO_CONSENT: ConsentCategories = { analytics: false, ads: false };

export function consentCategories(value: TenantConsent | null | undefined): ConsentCategories {
  return {
    analytics: value === 'all' || value === 'analytics',
    ads: value === 'all' || value === 'ads',
  };
}

export function consentFromCategories(c: ConsentCategories): TenantConsent {
  if (c.analytics && c.ads) return 'all';
  if (c.analytics) return 'analytics';
  return c.ads ? 'ads' : 'necessary';
}

export function parseTenantConsent(value: string | null | undefined): TenantConsent | null {
  return value === 'all' || value === 'analytics' || value === 'ads' || value === 'necessary'
    ? value
    : null;
}

/**
 * Elección guardada con el aviso anterior, que solo hablaba de analítica: un
 * rechazo sigue valiendo; una aceptación no vale para publicidad, así que se
 * vuelve a preguntar (null).
 */
export function migrateLegacyConsent(value: string | null | undefined): TenantConsent | null {
  return value === 'necessary' ? 'necessary' : null;
}

export type ConsentModeValue = 'granted' | 'denied';

/** Los cuatro estados de Consent Mode v2. */
export interface ConsentModeState {
  analytics_storage: ConsentModeValue;
  ad_storage: ConsentModeValue;
  ad_user_data: ConsentModeValue;
  ad_personalization: ConsentModeValue;
}

export function consentModeState(c: ConsentCategories): ConsentModeState {
  const ads: ConsentModeValue = c.ads ? 'granted' : 'denied';
  return {
    analytics_storage: c.analytics ? 'granted' : 'denied',
    ad_storage: ads,
    ad_user_data: ads,
    ad_personalization: ads,
  };
}

/** Cookies de publicidad de Google que se borran al retirar ese permiso. */
export function isAdCookieName(name: string): boolean {
  return /^_gcl_[a-z]+$/.test(name) || /^_gac_/.test(name);
}
