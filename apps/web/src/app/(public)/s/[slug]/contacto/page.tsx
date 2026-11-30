import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { buildLandingMetadata } from '../landing-shared';
import { ContactPageBody } from '../section-pages';

import type { Metadata } from 'next';

import { isTenantSubdomainRequest } from '@/lib/seo/tenant-subdomain-request';

/**
 * `/contacto` de la web del negocio (SEO web D2): página propia con contenido
 * propio. Solo en su dominio propio y su subdominio (la cabecera del
 * middleware lo confirma); en la plataforma (`/s/<slug>/contacto`) no existe.
 */
async function onCustomDomain(slug: string): Promise<boolean> {
  return (await headers()).get('x-storageos-tenant-slug') === slug;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return buildLandingMetadata(slug, 'es', 'contacto', await isTenantSubdomainRequest());
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(await onCustomDomain(slug))) notFound();
  return <ContactPageBody slug={slug} locale="es" />;
}
