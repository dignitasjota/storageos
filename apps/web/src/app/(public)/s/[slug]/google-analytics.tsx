'use client';

import { consentCategories, gtmAllowedOnHost } from '@storageos/shared';
import Link from 'next/link';
import Script from 'next/script';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { CookieNotice } from './cookie-notice';
import { facilityHref, legalHref } from './i18n/messages';
import { useTenantAnalyticsConfig } from './tenant-analytics';

import type { AreaPageLinkDto } from '@storageos/shared';

import { useConsentUpdate, useGaGuard, useGtmGuard } from '@/lib/analytics/ga-guard';
import { gaInitScript, gtmInitScript } from '@/lib/analytics/ga-init';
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

/** Capa de datos de GA4 cuando convive con Google Tag Manager. */
const GA4_LAYER = 'trasterosGa4';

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
 * Si el negocio usa Google Tag Manager, carga también su contenedor (solo en
 * su dominio propio). GA4 va por un único camino: directo o por el contenedor.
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
  const [onOwnDomain, setOnOwnDomain] = useState(false);
  const config = useTenantAnalyticsConfig();

  useEffect(() => {
    setOnOwnDomain(gtmAllowedOnHost(window.location.hostname, config.customDomain));
    setConsent(readConsent(site.tenantSlug));
    setSkip(isStaffBrowser() || new URLSearchParams(window.location.search).has('preview'));
    const onChange = (e: Event) => setConsent((e as CustomEvent<Consent | null>).detail);
    window.addEventListener(CONSENT_EVENT, onChange);
    return () => window.removeEventListener(CONSENT_EVENT, onChange);
  }, [site.tenantSlug, config.customDomain]);

  const categories = consentCategories(consent);
  const gtmId = onOwnDomain ? config.gtmContainerId : null;
  const gtmActive = !!gtmId && (categories.analytics || categories.ads) && !skip;
  const active = !!measurementId && categories.analytics && !skip;
  const viaGtm = !!gtmId && config.ga4ViaGtm;
  const { ecommerce } = config;
  useGaGuard(measurementId, active);
  useGtmGuard(gtmActive, consent ? categories : null);
  useConsentUpdate(consent === undefined ? null : categories);

  // Los eventos del negocio solo salen con su GA4 cargado y con el permiso dado.
  // (Una copia sin ID, p. ej. solo por las conversiones de anuncios, no lo toca.)
  useEffect(() => {
    if (!measurementId && !gtmId) return;
    const on = active || gtmActive;
    setTenantAnalyticsActive(on, {
      direct: active && !viaGtm,
      gtm: gtmActive ? { ga4MeasurementId: active && viaGtm ? measurementId : null } : null,
      ecommerce,
    });
    // Eligió sin analítica: lo que esperaba su permiso no se manda.
    if ((consent && !on) || skip) discardPendingTenantEvents();
  }, [active, gtmActive, viaGtm, ecommerce, consent, skip, measurementId, gtmId]);

  if ((!measurementId && !gtmId && !site.adConversions) || consent === undefined || skip) {
    return null;
  }
  if (consent === null) return <CookieNotice site={site} />;
  const gtm = gtmActive && (
    <Script id="gtm-init" strategy="afterInteractive">
      {gtmInitScript(gtmId, categories, {
        ga4MeasurementId: active && viaGtm ? measurementId : null,
        googleAdsId: config.googleAdsId,
      })}
    </Script>
  );
  if (!active || viaGtm) return gtm || null;
  return (
    <>
      {gtm}
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}${
          gtmId ? `&l=${GA4_LAYER}` : ''
        }`}
        strategy="afterInteractive"
      />
      <Script id="ga4-init" strategy="afterInteractive">
        {gaInitScript(measurementId, gaConfig, categories, gtmId ? GA4_LAYER : undefined)}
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
  const { gtmContainerId } = useTenantAnalyticsConfig();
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
      {(analytics || gtmContainerId || site.adConversions) && (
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
