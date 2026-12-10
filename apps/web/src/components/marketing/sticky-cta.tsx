'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { CONSENT_EVENT, needsConsentPrompt } from '@/components/public/cookie-consent';
import { Button } from '@/components/ui/button';

/**
 * Barra fija abajo en el móvil con «Probar gratis» y «Demo». Aparece al bajar
 * un poco (no tapa la portada) y se esconde al llegar al formulario de demo.
 */
export function StickyMobileCta() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const inView = (id: string) => {
      const rect = document.getElementById(id)?.getBoundingClientRect();
      return !!rect && rect.top < window.innerHeight && rect.bottom > 0;
    };
    const update = () => {
      // Con el aviso de cookies sin contestar se taparían entre sí.
      setVisible(
        window.scrollY > 500 && !inView('demo') && !inView('contacto') && !needsConsentPrompt(true),
      );
    };
    // Al contestar el aviso, la elección se guarda antes de lanzar el evento.
    const afterChoice = () => window.setTimeout(update, 0);
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener(CONSENT_EVENT, afterChoice);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener(CONSENT_EVENT, afterChoice);
    };
  }, []);

  return (
    <div
      className={`pb-safe fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 px-4 pt-3 shadow-[0_-4px_16px_rgba(0,0,0,0.08)] backdrop-blur transition-transform duration-200 md:hidden ${visible ? 'translate-y-0' : 'translate-y-full'}`}
      aria-hidden={!visible}
    >
      <div className="flex gap-2 pb-3">
        <Button asChild className="flex-1" tabIndex={visible ? 0 : -1}>
          <Link href="/register">Probar gratis</Link>
        </Button>
        <Button asChild variant="outline" className="flex-1" tabIndex={visible ? 0 : -1}>
          <Link href="#demo">Pedir demo</Link>
        </Button>
      </div>
    </div>
  );
}
