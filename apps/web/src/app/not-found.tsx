import { headers } from 'next/headers';
import Link from 'next/link';

import type { Metadata } from 'next';

import {
  landingForNotFound,
  localeForNotFound,
  tenantSlugForNotFound,
} from '@/app/(public)/s/[slug]/tenant-not-found';
import {
  isNeutralRequest,
  PlatformNotFoundMain,
  TenantFacingNotFound,
} from '@/components/public/not-found-content';
import { PlatformLogo } from '@/components/public/platform-logo';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/**
 * Página 404 de la plataforma de TrasterOS, en español y con la marca, para las
 * direcciones que no casan con ninguna ruta.
 *
 * Las webs de los negocios (`/s/…`, `/book/…`, los dominios propios…) también
 * pasan por aquí cuando algo no existe: en ese caso no es la marca de TrasterOS
 * la que tiene que verse. Si se sabe de qué negocio es, su propia 404 con la
 * cabecera y el pie de su web (SEO web F9); si no, la neutral de siempre.
 * Quién pide la página se sabe por la cabecera que pone el middleware.
 *
 * El `notFound()` de una página lo recoge `(public)/not-found.tsx`.
 */
export async function generateMetadata(): Promise<Metadata> {
  const h = await headers();
  if (isNeutralRequest(h)) {
    const slug = tenantSlugForNotFound(h);
    const landing = slug ? await landingForNotFound(slug) : null;
    if (landing) {
      const en = localeForNotFound(h) === 'en';
      const title = en
        ? `Page not found · ${landing.tenantName}`
        : `Página no encontrada · ${landing.tenantName}`;
      return { title: { absolute: title }, robots: { index: false, follow: false } };
    }
    return { title: { absolute: 'Página no encontrada' }, robots: { index: false } };
  }
  return { title: { absolute: 'Página no encontrada · TrasterOS' }, robots: { index: false } };
}

export default async function NotFound() {
  const h = await headers();
  if (isNeutralRequest(h)) return <TenantFacingNotFound headers={h} />;
  const { logoUrl } = await fetchPlatformWebsite();
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="bg-primary text-primary-foreground">
        <div className="container flex h-16 items-center">
          <Link href="/" aria-label="TrasterOS">
            <PlatformLogo logoUrl={logoUrl} className="h-8" fallbackClassName="h-7" />
          </Link>
        </div>
      </header>
      <PlatformNotFoundMain />
    </div>
  );
}
