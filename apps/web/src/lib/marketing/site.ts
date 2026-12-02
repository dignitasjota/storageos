/**
 * Dirección pública de la web de TrasterOS (para URLs absolutas). Una variable
 * vacía (el `ARG` del Dockerfile sin valor) cuenta como ausente: con `??` se
 * colaba la cadena vacía y salían direcciones relativas.
 */
export function platformSiteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXT_PUBLIC_WEB_URL ||
    'https://trasteros.pro'
  ).replace(/\/$/, '');
}

export const SITE_URL = platformSiteUrl();

export const ORGANIZATION_ID = `${SITE_URL}/#organization`;
export const WEBSITE_ID = `${SITE_URL}/#website`;
export const SOFTWARE_ID = `${SITE_URL}/#software`;
