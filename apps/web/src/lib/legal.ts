import type { LegalDocumentDto, LegalSlug, LegalVersionContentDto } from '@storageos/shared';

import { SERVER_API_URL, internalApiHeaders, serverApiTimeout } from '@/lib/server-api';

const API_URL = SERVER_API_URL;

/**
 * Carga un documento legal desde la API (editable por el super admin). Si la API
 * no responde se lanza un error: enseñar el texto de serie en su lugar sería
 * publicar unas condiciones que no son las vigentes. Con datos en caché, Next
 * sigue sirviendo los últimos buenos.
 */
export async function fetchLegalDoc(slug: LegalSlug): Promise<LegalDocumentDto> {
  const res = await fetch(`${API_URL}/v1/platform-legal/${slug}`, {
    headers: internalApiHeaders(),
    signal: serverApiTimeout(),
    next: { revalidate: 60 },
  });
  if (!res.ok) throw new Error(`Texto legal no disponible (${res.status})`);
  const doc = (await res.json()) as LegalDocumentDto;
  if (!doc?.content?.trim()) throw new Error('Texto legal vacío');
  return doc;
}

/** Una versión anunciada de un texto legal; null si no existe. */
export async function fetchLegalVersionText(id: string): Promise<LegalVersionContentDto | null> {
  const res = await fetch(`${API_URL}/v1/platform-legal/versions/${encodeURIComponent(id)}`, {
    headers: internalApiHeaders(),
    signal: serverApiTimeout(),
    cache: 'no-store',
  });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Texto legal no disponible (${res.status})`);
  return (await res.json()) as LegalVersionContentDto;
}
