import { createLastGoodCache, type PublicServiceStatusDto } from '@storageos/shared';

import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

/**
 * Estado del servicio para la página pública y la pantalla de acceso, leído por
 * el servidor del web. Guarda en memoria la última respuesta buena: si el API
 * va mal (que es justo cuando se consulta), se sigue enseñando lo último que se
 * supo y se dice que ahora no responde. Solo para código de servidor.
 */
export const readPublicServiceStatus = createLastGoodCache<PublicServiceStatusDto>(
  async () => {
    const res = await fetch(`${SERVER_API_URL}/v1/platform-status`, {
      headers: internalApiHeaders(),
      signal: AbortSignal.timeout(3_000),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    return (await res.json()) as PublicServiceStatusDto;
  },
  { ttlMs: 30_000, retryMs: 10_000 },
);
