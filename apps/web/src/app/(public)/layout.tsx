import { headers } from 'next/headers';

import type { ReactNode } from 'react';

import { PublicChrome } from '@/components/public/public-chrome';
import { GlobalIntlProvider } from '@/lib/i18n/global-intl-provider';
import { fetchPlatformBlogPosts } from '@/lib/marketing/blog';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/**
 * ¿Es la web de un negocio (portada, locales, blog… y su reserva)? Llevan su
 * propio catálogo de textos y su propio marco: los de la plataforma no hacen
 * falta. En su dominio propio o subdominio lo marca el middleware al reescribir
 * la ruta; en la plataforma, la dirección que pidió el navegador.
 */
function isTenantSite(h: Awaited<ReturnType<typeof headers>>): boolean {
  if (h.get('x-storageos-tenant-public') === '1') return true;
  const path = h.get('x-storageos-pathname') ?? '';
  return path.startsWith('/s/') || path.startsWith('/book/');
}

export default async function PublicLayout({ children }: { children: ReactNode }) {
  const h = await headers();
  // Web de un negocio: ni el marco de la plataforma (cabecera, pie y aviso de
  // cookies de trasteros.pro, que ahí nunca se pintan) ni sus textos. Sin
  // `PublicChrome` en el árbol, su código tampoco se descarga (SEO web M5).
  if (isTenantSite(h)) {
    return <main className="flex min-h-screen flex-col">{children}</main>;
  }
  const [website, posts] = await Promise.all([fetchPlatformWebsite(), fetchPlatformBlogPosts()]);
  const chrome = (
    <PublicChrome
      logoUrl={website.logoUrl ?? null}
      hasContact={Boolean(website.contactForm)}
      hasBlog={posts.length > 0}
      footer={website.footer ?? null}
      analyticsId={website.seo.ga4MeasurementId || null}
    >
      {children}
    </PublicChrome>
  );
  // Los textos de la plataforma (unos 50 KB) solo donde se usan: en la web de
  // un negocio ocupaban casi la mitad del HTML sin servir para nada (SEO web M5).
  return <GlobalIntlProvider>{chrome}</GlobalIntlProvider>;
}
