'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';

import { TenantLegalLinks, type TenantSiteRef } from './google-analytics';
import { sectionPageHref } from './site-links';

/**
 * Enlaces del pie de la web del negocio: `/precios` y `/contacto` (las páginas
 * propias del dominio propio, SEO web D2: así reciben enlaces internos y no
 * solo el sitemap), las páginas de zona y los textos legales. En la plataforma
 * esas dos páginas no existen y no se enlazan.
 */
export function TenantFooterLinks({
  site,
  analytics,
  className = '',
}: {
  site: TenantSiteRef;
  analytics: boolean;
  className?: string;
}) {
  const t = useTranslations('publicWeb.legal');
  const locale = useLocale().startsWith('en') ? 'en' : 'es';
  const legal = <TenantLegalLinks site={site} analytics={analytics} className={className} />;
  if (!site.customDomain) return legal;
  const link = 'transition hover:underline';
  return (
    <div className="flex flex-col gap-1">
      <nav aria-label={t('pagesLabel')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Link href={sectionPageHref(site.customDomain, 'precios', locale)} className={link}>
          {t('pricesPage')}
        </Link>
        <Link href={sectionPageHref(site.customDomain, 'contacto', locale)} className={link}>
          {t('contactPage')}
        </Link>
      </nav>
      {legal}
    </div>
  );
}
