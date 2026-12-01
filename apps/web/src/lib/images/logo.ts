/**
 * Origen del almacenamiento público de la plataforma, fijado al construir
 * (`next.config.mjs` → `STORAGEOS_FILES_ORIGIN`, sacado de `MINIO_PUBLIC_URL`).
 * Vacío si no se conocía: entonces `next/image` no optimiza ninguna imagen.
 */
const FILES_ORIGIN = process.env.STORAGEOS_FILES_ORIGIN ?? '';

/**
 * Calidad de los logos optimizados: más alta que la de las fotos (75 por
 * defecto) para que el texto del logo no se emborrone en AVIF/WebP.
 */
export const LOGO_QUALITY = 90;

/**
 * Props de `next/image` para el logo de la web de un negocio (SEO web M5). Un
 * logo subido vive en nuestro almacenamiento (el único dominio que admite el
 * optimizador) y se sirve redimensionado y en AVIF/WebP; uno pegado puede
 * estar en cualquier dominio y se sirve tal cual.
 */
export function logoImageProps(url: string): { unoptimized: true } | { quality: number } {
  return FILES_ORIGIN && url.startsWith(`${FILES_ORIGIN}/`)
    ? { quality: LOGO_QUALITY }
    : { unoptimized: true };
}
