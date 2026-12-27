/**
 * Qué puede revisar la limpieza de huérfanos y cómo busca un fichero en la base
 * de datos. Solo carpetas donde llegan subidas desde el navegador: lo que genera
 * el servidor (facturas, contratos en PDF, informes, exportaciones) queda fuera,
 * igual que las carpetas que ya tienen su propia limpieza (gastos, adjuntos de
 * mensajes y tickets, blog, guías y novedades de la plataforma).
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const HAS_UUID = new RegExp(UUID, 'i');

export type OrphanBucket = 'uploads' | 'public' | 'plans';

interface Folder {
  bucket: OrphanBucket;
  name: string;
  pattern: RegExp;
}

const tenantFolder = (bucket: OrphanBucket, name: string, path: string): Folder => ({
  bucket,
  name,
  pattern: new RegExp(`^(${UUID})/${path}/.+`, 'i'),
});

const platformFolder = (bucket: OrphanBucket, name: string, path: string): Folder => ({
  bucket,
  name,
  pattern: new RegExp(`^${path}/.+`, 'i'),
});

export const ORPHAN_FOLDERS: readonly Folder[] = [
  tenantFolder('uploads', 'documentos de inquilinos', 'customers'),
  tenantFolder(
    'uploads',
    'fotos y justificantes de contratos',
    `contracts/${UUID}/(?:checkin|checkout|deposit-registry)`,
  ),
  tenantFolder('uploads', 'incidencias', 'incidents'),
  tenantFolder('uploads', 'tareas', 'tasks'),
  tenantFolder('uploads', 'vencimientos', 'reminders'),
  tenantFolder('uploads', 'impagos', 'collections'),
  tenantFolder('uploads', 'documentos de locales', 'facilities'),
  tenantFolder('uploads', 'archivos de WhatsApp', 'whatsapp'),
  platformFolder('uploads', 'captura de contactos', 'platform/leads/capture'),
  platformFolder('uploads', 'materiales comerciales', 'platform/sales-materials'),
  tenantFolder('public', 'favicon', 'favicon'),
  tenantFolder('public', 'imagen para redes', 'og-image'),
  tenantFolder('public', 'logo', 'logo'),
  tenantFolder('public', 'portada de la web', 'web-hero'),
  tenantFolder('public', 'blog', 'blog'),
  tenantFolder('public', 'landings', 'promo'),
  tenantFolder('uploads', 'fotos de trasteros', `units/${UUID}/photos`),
  tenantFolder('public', 'fotos de trasteros (antiguas)', `units/${UUID}/images`),
  tenantFolder('public', 'fotos de locales', `${UUID}/images`),
  platformFolder('public', 'logo de la plataforma', 'platform/logo'),
  platformFolder('public', 'imagen para redes de la plataforma', 'platform/og'),
  platformFolder('public', 'casos de éxito', 'platform/success-stories'),
  tenantFolder('plans', 'planos', `${UUID}/floors`),
];

export function orphanFolderOf(
  bucket: OrphanBucket,
  key: string,
): { name: string; tenantId: string | null } | null {
  for (const folder of ORPHAN_FOLDERS) {
    if (folder.bucket !== bucket) continue;
    const match = folder.pattern.exec(key);
    if (match) return { name: folder.name, tenantId: match[1] ?? null };
  }
  return null;
}

/**
 * Lo que se busca en la base de datos para dar un fichero por usado: el nombre
 * del fichero (con su carpeta si el nombre no lleva identificador). Es más corto
 * que la clave a propósito: vale igual si está guardada entera, como URL o solo
 * por el nombre, y ante la duda el fichero se conserva.
 */
export function referenceToken(key: string): string {
  const parts = key.split('/');
  const last = parts[parts.length - 1] ?? key;
  return HAS_UUID.test(last) ? last : parts.slice(-2).join('/');
}
