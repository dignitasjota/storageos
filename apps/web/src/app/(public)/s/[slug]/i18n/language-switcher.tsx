'use client';

import { swapLocaleSuffix, urlHasSecret } from '@storageos/shared';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { PUBLIC_WEB_LOCALE_SEGMENT, type PublicWebLocale } from './messages';

const LOCALE_LABEL: Record<PublicWebLocale, string> = { es: 'ES', en: 'EN' };

/** Reserva y firma: el idioma va al final de la ruta (`…/l/en`). */
const SUFFIX_LOCALE_PAGE = /^\/(?:book|sign|reservar)(?:\/|$)/;

/**
 * Construye la URL de la otra versión de idioma para el mismo local/landing.
 * Si el tenant tiene un dominio propio verificado, usa la forma corta bajo
 * ese dominio (`https://<dominio>[/l/en][/<local>]`) en vez de `/s/<slug>`.
 */
function hrefFor(
  locale: PublicWebLocale,
  tenantSlug: string,
  facilitySlug?: string,
  customDomain?: string | null,
): string {
  const suffix = facilitySlug ? `/${facilitySlug}` : '';
  if (customDomain) {
    const base = `https://${customDomain}`;
    if (locale === 'es') return `${base}${suffix}`;
    return `${base}/${PUBLIC_WEB_LOCALE_SEGMENT}/${locale}${suffix}`;
  }
  const base = `/s/${tenantSlug}`;
  if (locale === 'es') return `${base}${suffix}`;
  return `${base}/${PUBLIC_WEB_LOCALE_SEGMENT}/${locale}${suffix}`;
}

/**
 * Selector ES/EN de la web pública del tenant. Enlaza a la MISMA página en
 * el otro idioma (no solo a la home), para no perder el contexto del
 * visitante (ficha de local → sigue en la ficha de local, solo cambia el
 * idioma). `otherLocaleHref` permite reutilizarlo fuera de `/s/[slug]`
 * (reserva, firma) con la URL YA RESUELTA de esa ruta (`bookHref`/`signHref`)
 * — recibe el string, no la función que lo genera: este componente es
 * cliente y `TenantWebChrome` (su padre) es Server Component, así que una
 * función no podría cruzar esa frontera (no es serializable).
 *
 * En la reserva y la firma (`otherLocaleHref`), el cambio de idioma es una
 * carga completa que conserva la ruta (el centro de `/reservar/<centro>`) y
 * la query (trastero guardado `?hold=`, local, tamaño, cupón, origen): sin
 * recargar, Google Analytics mandaría la dirección nueva con el enlace de la
 * firma o el `?hold=` sin limpiar.
 */
export function LanguageSwitcher({
  tenantSlug,
  facilitySlug,
  currentLocale,
  otherLocaleHref,
  customDomain,
  onBrand = false,
}: {
  tenantSlug: string;
  facilitySlug?: string;
  currentLocale: PublicWebLocale;
  otherLocaleHref?: string;
  customDomain?: string | null;
  /** Sobre una cabecera del color de la marca (texto blanco). */
  onBrand?: boolean;
}) {
  const t = useTranslations('publicWeb.languageSwitcher');
  const other: PublicWebLocale = currentLocale === 'es' ? 'en' : 'es';
  const className = `inline-flex h-8 items-center rounded-md border px-2.5 text-xs font-medium transition-colors ${
    onBrand
      ? 'border-white/60 text-white hover:bg-white/15'
      : 'text-muted-foreground hover:text-foreground'
  }`;
  return (
    <Link
      href={otherLocaleHref ?? hrefFor(other, tenantSlug, facilitySlug, customDomain)}
      className={className}
      aria-label={t('label')}
      // Decide él mismo cómo navegar (`installFullLoadLinks` no lo toca).
      data-own-navigation=""
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        const { pathname, search, hash } = window.location;
        if (SUFFIX_LOCALE_PAGE.test(pathname)) {
          e.preventDefault();
          window.location.assign(`${swapLocaleSuffix(pathname, other)}${search}${hash}`);
        } else if (urlHasSecret(window.location.href)) {
          e.preventDefault();
          window.location.assign(e.currentTarget.href);
        }
      }}
    >
      {LOCALE_LABEL[other]}
    </Link>
  );
}
