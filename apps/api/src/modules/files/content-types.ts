/**
 * Con qué tipo se sube y con cuál se sirve cada fichero del almacenamiento.
 *
 * El tipo nunca lo decide quien sube: la URL firmada lo fija (solo uno de
 * `UPLOAD_CONTENT_TYPES`) y la descarga firmada lo vuelve a fijar según la
 * extensión de la key, que la pone el servidor.
 */

/** Tipos para los que se puede firmar una subida desde el navegador. */
export const UPLOAD_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/x-icon',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  // Binarios del gateway.
  'application/octet-stream',
]);

/** Se ven en el navegador (sin SVG: puede llevar código). */
const INLINE_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  amr: 'audio/amr',
  mp4: 'video/mp4',
  '3gp': 'video/3gpp',
  webm: 'video/webm',
};

/** Se descargan conservando su tipo. */
const DOWNLOAD_BY_EXTENSION: Record<string, string> = {
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** Tipos que el navegador interpreta y pueden ejecutar código. */
const ACTIVE_CONTENT_TYPE = /html|xml|svg|javascript|ecmascript/i;

export interface ServedContentType {
  contentType: string;
  inline: boolean;
}

export function servedContentType(key: string): ServedContentType {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (Object.hasOwn(INLINE_BY_EXTENSION, ext)) {
    return { contentType: INLINE_BY_EXTENSION[ext]!, inline: true };
  }
  return {
    contentType: Object.hasOwn(DOWNLOAD_BY_EXTENSION, ext)
      ? DOWNLOAD_BY_EXTENSION[ext]!
      : 'application/octet-stream',
    inline: false,
  };
}

/**
 * Tipo que debería tener guardado un objeto, o `null` si el que tiene vale.
 * Con extensión conocida manda la extensión; sin ella, solo se cambia lo que el
 * navegador pudiera ejecutar.
 */
export function repairedContentType(key: string, stored: string): string | null {
  const served = servedContentType(key);
  const base = (value: string) => value.split(';')[0]!.trim().toLowerCase();
  if (served.contentType !== 'application/octet-stream') {
    return base(stored) === base(served.contentType) ? null : served.contentType;
  }
  return ACTIVE_CONTENT_TYPE.test(stored) ? served.contentType : null;
}

export function contentDispositionAttachment(filename: string): string {
  return `attachment; filename="${filename.replace(/[^\w.\- ]/g, '_')}"`;
}
