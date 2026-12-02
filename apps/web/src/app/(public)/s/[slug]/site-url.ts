/**
 * URL pública del sitio (para IDs y URLs absolutas en el JSON-LD). Pura: la
 * usan las páginas del servidor y los componentes del navegador.
 */
export function siteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ??
    process.env.NEXT_PUBLIC_WEB_URL ??
    'http://localhost:3000'
  ).replace(/\/$/, '');
}
