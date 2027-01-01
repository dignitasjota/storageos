/** Imagen compilada para staging (`NEXT_PUBLIC_APP_ENV=staging`, ver docs/STAGING.md). */
export const IS_STAGING = process.env.NEXT_PUBLIC_APP_ENV === 'staging';

/**
 * Cookie que dice al middleware que hay sesión. En staging es una marca propia: la de
 * producción (`refresh_token`, para todo `.trasteros.pro`) también llega hasta aquí.
 */
export const SESSION_COOKIE = IS_STAGING ? 'stg_session' : 'refresh_token';
