'use client';

import { consentCategories } from '@storageos/shared';
import Link from 'next/link';
import Script from 'next/script';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { CookieNotice } from './cookie-notice';
import { facilityHref, legalHref } from './i18n/messages';

import type { AreaPageLinkDto } from '@storageos/shared';

import { useConsentUpdate, useGaGuard } from '@/lib/analytics/ga-guard';
import { gaInitScript } from '@/lib/analytics/ga-init';
import { discardPendingTenantEvents, setTenantAnalyticsActive } from '@/lib/analytics/tenant-track';
import {
  isStaffBrowser,
  readTenantConsent,
  TENANT_CONSENT_EVENT,
  type TenantConsent,
  writeTenantConsent,
} from '@/lib/tenant-consent';

/** Eventos de GA4 de la web del negocio (`lib/analytics/tenant-track.ts`). */
export { trackEvent } from '@/lib/analytics/tenant-track';

/** Lo mínimo de la web del tenant para el aviso de cookies y los enlaces legales. */
export interface TenantSiteRef {
  tenantSlug: string;
  customDomain?: string | null;
  /** Páginas de zona («trasteros en …») que se enlazan en el pie. */
  areaLinks?: AreaPageLinkDto[];
  /** Devuelve los contratos a Google Ads o a Meta: pide permiso para guardar el clic. */
  adConversions?: boolean;
}

type Consent = TenantConsent;
const CONSENT_EVENT = TENANT_CONSENT_EVENT;
const readConsent = readTenantConsent;
const writeConsent = writeTenantConsent;

/**
 * Google Analytics 4 de la web del tenant (si lo configuró en Ajustes → Marca y
 * SEO), **solo con el consentimiento del visitante**: hasta que elige, se
 * muestra el aviso de cookies y no se carga nada de Google (LSSI art. 22.2).
 * También se pregunta si el negocio devuelve los contratos a Google Ads o a
 * Meta (el clic en el anuncio solo se guarda con la publicidad aceptada). Va en
 * modo básico de Consent Mode v2: sin permiso no se carga nada, y con él se
 * manda a Google el estado de cada categoría. Sin nada de eso no hay cookies que no sean necesarias: ni aviso ni script.
 *
 * No se carga en el navegador del equipo del negocio ni en una vista previa
 * (`?preview=`): no son visitas. Al salir de la zona medida o retirar el
 * permiso, GA4 se para (`useGaGuard`).
 */
export function GoogleAnalyticsScript({
  measurementId,
  site,
  gaConfig,
}: {
  measurementId: string | null;
  site: TenantSiteRef;
  /** Parámetros extra del `config` de GA4 (p. ej. `ignore_referrer` en la vuelta del pago). */
  gaConfig?: Record<string, unknown>;
}) {
  const [consent, setConsent] = useState<Consent | null | undefined>(undefined);
  const [skip, setSkip] = useState(false);

  useEffect(() => {
    setConsent(readConsent(site.tenantSlug));
    setSkip(isStaffBrowser() || new URLSearchParams(window.location.search).has('preview'));
    const onChange = (e: Event) => setConsent((e as CustomEvent<Consent | null>).detail);
    window.addEventListener(CONSENT_EVENT, onChange);
    return () => window.removeEventListener(CONSENT_EVENT, onChange);
  }, [site.tenantSlug]);

  const categories = consentCategories(consent);
  const active = !!measurementId && categories.analytics && !skip;
  useGaGuard(measurementId, active);
  useConsentUpdate(consent === undefined ? null : categories);

  // Los eventos del negocio solo salen con su GA4 cargado y con el permiso dado.
  // (Una copia sin ID, p. ej. solo por las conversiones de anuncios, no lo toca.)
  useEffect(() => {
    if (!measurementId) return;
    setTenantAnalyticsActive(active);
    // Eligió sin analítica: lo que esperaba su permiso no se manda.
    if ((consent && !active) || skip) discardPendingTenantEvents();
  }, [active, consent, skip, measurementId]);

  if ((!measurementId && !site.adConversions) || consent === undefined || skip) return null;
  if (consent === null) return <CookieNotice site={site} />;
  if (!active) return null;
  return (
    <>
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}`}
        strategy="afterInteractive"
      />
      <Script id="ga4-init" strategy="afterInteractive">
        {gaInitScript(measurementId, gaConfig, categories)}
      </Script>
    </>
  );
}

/**
 * Enlaces legales del pie de la web del tenant (aviso legal, privacidad,
 * cookies, condiciones de contratación y, con analítica, «Configurar cookies»). Hereda el color del pie.
 */
export function TenantLegalLinks({
  site,
  analytics,
  className = '',
}: {
  site: TenantSiteRef;
  analytics: boolean;
  className?: string;
}) {
  const t = useTranslations('publicWeb.legal');
  const tWeb = useTranslations('publicWeb');
  const locale = useLocale().startsWith('en') ? 'en' : 'es';
  const link = 'transition hover:underline';
  const legal = (
    <nav
      aria-label={t('navLabel')}
      className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${className}`}
    >
      <Link href={legalHref(site.tenantSlug, 'aviso-legal', site.customDomain)} className={link}>
        {t('notice')}
      </Link>
      <Link href={legalHref(site.tenantSlug, 'privacidad', site.customDomain)} className={link}>
        {t('privacy')}
      </Link>
      <Link href={legalHref(site.tenantSlug, 'cookies', site.customDomain)} className={link}>
        {t('cookies')}
      </Link>
      <Link
        href={legalHref(site.tenantSlug, 'condiciones-contratacion', site.customDomain)}
        className={link}
      >
        {t('terms')}
      </Link>
      {(analytics || site.adConversions) && (
        <button type="button" onClick={() => writeConsent(site.tenantSlug, null)} className={link}>
          {t('cookieSettings')}
        </button>
      )}
    </nav>
  );
  const areas = site.areaLinks ?? [];
  if (areas.length === 0) return legal;
  // Enlaces a las páginas de zona: Google las encuentra y entiende de qué van.
  return (
    <div className="flex flex-col gap-1">
      <nav aria-label={t('areasLabel')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {areas.map((a) => (
          <Link
            key={a.path}
            href={facilityHref(site.tenantSlug, a.path, locale, site.customDomain)}
            className={link}
          >
            {a.kind === 'nearby'
              ? tWeb('area.nearHeading', { city: a.name })
              : tWeb('city.heading', { city: a.name })}
          </Link>
        ))}
      </nav>
      {legal}
    </div>
  );
}
