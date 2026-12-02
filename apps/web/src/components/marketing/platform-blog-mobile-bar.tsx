'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { trackPlatformBlogCta } from './platform-blog-track';

import { BlogMobileBarShell, useBlogMobileBarVisible } from '@/components/blog/blog-cta-ui';
import { CONSENT_EVENT, needsConsentPrompt } from '@/components/public/cookie-consent';
import { Button } from '@/components/ui/button';

/**
 * Barra fija del móvil en una entrada del blog de trasteros.pro («Probar
 * gratis» y, si la página tiene la sección de demo, «Pedir demo»). Aparece al
 * pasar el 30 % de la entrada, se esconde al llegar al final y mientras está el
 * aviso de cookies. Se activa en el panel admin → Blog de TrasterOS.
 */
export function PlatformBlogMobileBar({
  postSlug,
  articleId,
  demo,
}: {
  postSlug: string;
  articleId: string;
  demo: boolean;
}) {
  const visible = useBlogMobileBarVisible(articleId);
  const [consentPending, setConsentPending] = useState(true);
  useEffect(() => {
    // Mientras el aviso de cookies está abajo (el mismo criterio que el aviso), no se enseña.
    const check = () => setConsentPending(needsConsentPrompt(true));
    check();
    window.addEventListener(CONSENT_EVENT, check);
    return () => window.removeEventListener(CONSENT_EVENT, check);
  }, []);
  const show = visible && !consentPending;
  return (
    <BlogMobileBarShell show={show}>
      <Button asChild className="flex-1" tabIndex={show ? 0 : -1}>
        <Link href="/register" onClick={() => trackPlatformBlogCta(postSlug, 'end', '/register')}>
          Probar gratis
        </Link>
      </Button>
      {demo && (
        <Button asChild variant="outline" className="flex-1" tabIndex={show ? 0 : -1}>
          <Link href="#demo" onClick={() => trackPlatformBlogCta(postSlug, 'end', '#demo')}>
            Pedir demo
          </Link>
        </Button>
      )}
    </BlogMobileBarShell>
  );
}
