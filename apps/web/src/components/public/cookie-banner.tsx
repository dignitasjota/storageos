'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import {
  CONSENT_EVENT,
  needsConsentPrompt,
  saveConsent,
  type CookieConsent,
} from '@/components/public/cookie-consent';
import { Button } from '@/components/ui/button';

/**
 * Aviso de cookies de la web de TrasterOS. Dos botones con el mismo peso:
 * «Solo necesarias» no guarda de dónde viene la visita ni envía nada; «Aceptar
 * todas» sí lo guarda (y carga Google Analytics si está configurada).
 */
export function CookieBanner() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(needsConsentPrompt(true));
    const onChange = (e: Event) => {
      if ((e as CustomEvent<CookieConsent | null>).detail === null) setVisible(true);
    };
    window.addEventListener(CONSENT_EVENT, onChange);
    return () => window.removeEventListener(CONSENT_EVENT, onChange);
  }, []);

  function choose(value: CookieConsent) {
    saveConsent(value);
    setVisible(false);
  }

  if (!visible) return null;

  return (
    <div className="fixed inset-x-0 bottom-0 z-50 p-3 sm:p-4 lg:right-auto lg:w-[22rem]">
      <div className="mx-auto flex max-w-3xl flex-col gap-3 rounded-xl border border-border bg-background/95 p-4 shadow-lg backdrop-blur sm:flex-row sm:items-center sm:justify-between lg:flex-col lg:items-start">
        <p className="text-sm text-muted-foreground">
          Usamos cookies necesarias para que la web funcione. Además, puedes elegir aceptar las de
          medición, que guardan de dónde vienes para saber qué te interesa; sin ellas no se guarda
          ese origen. Más información en nuestra{' '}
          <Link href="/cookies" className="font-medium text-foreground underline">
            Política de Cookies
          </Link>
          .
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => choose('necessary')}>
            Solo necesarias
          </Button>
          <Button variant="outline" size="sm" onClick={() => choose('all')}>
            Aceptar todas
          </Button>
        </div>
      </div>
    </div>
  );
}
