import { z } from 'zod';

/**
 * Firma dibujada (contratos, anexos, mandatos SEPA del inquilino y de la
 * plataforma): un data URL PNG o JPEG.
 *
 * El pad de la web la reduce antes de enviarla (recorta el trazo y la exporta a
 * la resolución de pantalla, y si aun así pesa mucho la pasa a JPEG) para que
 * quede por debajo de `SIGNATURE_IMAGE_TARGET_CHARS`. El servidor admite algo
 * más (`SIGNATURE_IMAGE_MAX_CHARS`) para no rechazar las de un navegador con la
 * versión anterior del pad, y las rutas de firma aceptan un cuerpo de
 * `SIGNATURE_REQUEST_BODY_LIMIT` (el resto de la API, 100 KB).
 *
 * Solo PNG o JPEG en base64: es lo que pintan los PDF (un SVG o una dirección
 * externa no se aceptan).
 */

/** Tamaño al que el pad intenta dejar la firma (caracteres del data URL, ~150 KB). */
export const SIGNATURE_IMAGE_TARGET_CHARS = 150_000;

/** Máximo que admite el servidor (caracteres del data URL, ~700 KB). */
export const SIGNATURE_IMAGE_MAX_CHARS = 700_000;

/** Límite del cuerpo de las peticiones de firma (formato de `body-parser`). */
export const SIGNATURE_REQUEST_BODY_LIMIT = '1mb';

const SIGNATURE_DATA_URL = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

/** ¿Es un data URL de imagen que los PDF saben pintar (PNG o JPEG en base64)? */
export function isSignatureImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SIGNATURE_IMAGE_MAX_CHARS &&
    SIGNATURE_DATA_URL.test(value)
  );
}

export const SignatureImageSchema = z
  .string()
  .max(
    SIGNATURE_IMAGE_MAX_CHARS,
    'La firma dibujada ocupa demasiado: bórrala y vuelve a firmar con un trazo más sencillo.',
  )
  .regex(SIGNATURE_DATA_URL, 'La firma dibujada no es una imagen válida: vuelve a firmar.');
