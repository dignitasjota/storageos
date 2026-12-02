import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { buildFacilityMetadata, FacilityPageBody } from '../../../[facility]/facility-shared';
import { redirectToDefaultLocale } from '../../../i18n/default-locale-redirect';
import { DEFAULT_PUBLIC_WEB_LOCALE, isPublicWebLocale } from '../../../i18n/messages';

import type { Metadata } from 'next';

import { isTenantSubdomainRequest } from '@/lib/seo/tenant-subdomain-request';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; locale: string; facility: string }>;
}): Promise<Metadata> {
  const { slug, locale, facility } = await params;
  if (!isPublicWebLocale(locale)) return { robots: { index: false } };
  return buildFacilityMetadata(slug, facility, locale, false, await isTenantSubdomainRequest());
}

export default async function FacilityLandingLocalePage({
  params,
}: {
  params: Promise<{ slug: string; locale: string; facility: string }>;
}) {
  const { slug, locale, facility } = await params;
  if (!isPublicWebLocale(locale)) notFound();
  // El idioma por defecto ya vive en la ruta desnuda `/s/[slug]/[facility]` —
  // evita contenido duplicado indexable en `/l/es/[facility]`.
  if (locale === DEFAULT_PUBLIC_WEB_LOCALE) await redirectToDefaultLocale(slug, `/${facility}`);
  // Por su dominio propio o subdominio: la dirección antigua de un local
  // redirige a la nueva de ese mismo host en un salto (no vía `/s/<slug>`).
  const onCustomDomain = (await headers()).get('x-storageos-tenant-slug') === slug;
  return (
    <FacilityPageBody
      slug={slug}
      facilitySlug={facility}
      locale={locale}
      onCustomDomain={onCustomDomain}
    />
  );
}
