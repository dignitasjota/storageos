/**
 * Envoltorio de `fetch` para el canje del código de autorización con SISTRIX.
 *
 * SISTRIX ha cambiado de comportamiento con `redirect_uri` en el canje
 * (`grant_type=authorization_code`). En la prueba de concepto rechazaba la
 * petición si lo llevaba («did not match»); en diciembre de 2026 la rechaza si
 * NO lo lleva («redirect_uri did not match the one used when creating auth
 * code»), que es lo que dice el estándar OAuth.
 *
 * Se envía como manda el estándar, idéntico al de la autorización. Si SISTRIX
 * contesta con un error que habla de `redirect_uri`, se repite una sola vez
 * sin él. Un canje rechazado por un parámetro no consume el código, así que el
 * reintento puede funcionar. La renovación, el registro y el resto de llamadas
 * pasan tal cual.
 */
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

function formBody(body: RequestInit['body']): URLSearchParams | null {
  if (body instanceof URLSearchParams) return new URLSearchParams(body);
  if (typeof body === 'string') {
    try {
      return new URLSearchParams(body);
    } catch {
      return null;
    }
  }
  return null;
}

/** ¿El error del servidor habla de la dirección de vuelta? */
const REDIRECT_URI_ERROR = /redirect[_ ]?ur[il]/i;

export function codeExchangeWithRedirectUriFallback(inner: FetchLike): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const form = method === 'POST' ? formBody(init?.body) : null;
    if (!form || form.get('grant_type') !== 'authorization_code' || !form.has('redirect_uri')) {
      return inner(url, init);
    }
    const first = await inner(url, init);
    if (first.ok) return first;
    const text = await first
      .clone()
      .text()
      .catch(() => '');
    if (!REDIRECT_URI_ERROR.test(text)) return first;
    form.delete('redirect_uri');
    return inner(url, { ...init, body: form });
  };
}
