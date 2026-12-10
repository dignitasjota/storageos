'use client';

import { useCallback, useEffect, useRef } from 'react';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * Sello antispam de los formularios de trasteros.pro: se pide al cargar y se
 * manda con el envío. Si no se consigue, el formulario se envía igual.
 */
export function useContactFormToken(): () => { formToken?: string } {
  const token = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetch(`${API_URL}/v1/platform-contact/token`, { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<{ token?: string }>) : null))
      .then((body) => {
        if (alive && body?.token) token.current = body.token;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  return useCallback(() => (token.current ? { formToken: token.current } : {}), []);
}
