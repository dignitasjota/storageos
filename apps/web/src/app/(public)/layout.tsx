import { headers } from 'next/headers';

import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { PublicChrome } from '@/components/public/public-chrome';
import { PublicIntlProvider } from '@/lib/i18n/public-intl-provider';
import { fetchPlatformBlogPostsOrNull } from '@/lib/marketing/blog';
import { fetchSuccessStoriesOrNull } from '@/lib/marketing/success-stories';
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

/**
 * Metadatos comunes de las páginas de TrasterOS (no de las webs de los
 * negocios, que ponen los suyos): autor y editor, y, con la indexación apagada
 * en el panel admin (Web de TrasterOS → SEO), `noindex` en TODAS las páginas,
 * no solo en la portada: `Disallow` en robots.txt no basta (SEO rev. 2).
 */
export async function generateMetadata(): Promise<Metadata> {
  const h = await headers();
  if (isTenantSite(h)) return {};
  const { seo } = await fetchPlatformWebsite();
  return {
    applicationName: 'TrasterOS',
    authors: [{ name: 'TrasterOS' }],
    creator: 'TrasterOS',
    publisher: 'TrasterOS',
    ...(seo.indexable ? {} : { robots: { index: false, follow: false } }),
  };
}

export default async function PublicLayout({ children }: { children: ReactNode }) {
  const h = await headers();
  // Web de un negocio: ni el marco de la plataforma (cabecera, pie y aviso de
  // cookies de trasteros.pro, que ahí nunca se pintan) ni sus textos. Sin
  // `PublicChrome` en el árbol, su código tampoco se descarga (SEO web M5).
  if (isTenantSite(h)) {
    return <main className="flex min-h-screen flex-col">{children}</main>;
  }
  const [website, posts, stories] = await Promise.all([
    fetchPlatformWebsite(),
    fetchPlatformBlogPostsOrNull(),
    fetchSuccessStoriesOrNull(),
  ]);
  const chrome = (
    <PublicChrome
      logoUrl={website.logoUrl ?? null}
      hasContact={Boolean(website.contactForm)}
      // Si el API no responde, el enlace se queda (mejor que quitarlo de todas
      // las páginas durante una caída breve).
      hasBlog={posts === null || posts.length > 0}
      hasStories={stories === null || stories.length > 0}
      footer={website.footer ?? null}
      analyticsId={website.seo.ga4MeasurementId || null}
      analyticsServerEvents={website.seo.ga4ServerEvents === true}
    >
      {children}
    </PublicChrome>
  );
  // Los textos de la plataforma (unos 50 KB) solo donde se usan: en la web de
  // un negocio ocupaban casi la mitad del HTML sin servir para nada (SEO web M5).
  return <PublicIntlProvider>{chrome}</PublicIntlProvider>;
}
