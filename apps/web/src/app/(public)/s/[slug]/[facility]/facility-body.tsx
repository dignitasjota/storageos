'use client';

import { storageCapacity, toEmbedVideoUrl } from '@storageos/shared';
import Image from 'next/image';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { AreaFaqs, AreaIntro } from '../area-content';
import { trackEvent } from '../google-analytics';
import {
  bookHref,
  cityPageHref,
  intlLocaleFor,
  landingHref,
  type PublicWebLocale,
} from '../i18n/messages';
import { RatingSummary } from '../rating-summary';
import { FacilityMeta, UnitTypeList } from '../templates';

import { buildFacilityJsonLd, facilityPagePathOf } from './facility-ld';
import {
  facilityFaqs,
  facilityIntro,
  mergeFaqs,
  nameRedundant,
  type PublicWebT,
} from './facility-seo';

import type { AreaPageFaq, PublicFacilityLandingDto } from '@storageos/shared';

import { safeJsonLd } from '@/lib/json-ld';

/** Vídeo del local: embebido si es un formato reconocido (YouTube/Vimeo), si no un enlace de respaldo. */
function FacilityVideo({ url, title }: { url: string; title: string }) {
  const embed = toEmbedVideoUrl(url);
  if (embed) {
    return (
      <iframe
        src={embed}
        loading="lazy"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        allowFullScreen
        className="mt-6 aspect-video w-full rounded-md border"
        title={title}
      />
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-6 inline-block text-sm text-primary underline"
    >
      {title}
    </a>
  );
}

/** Dotaciones de seguridad y acceso que se enseñan en la guía de la página de ciudad. */
const SECURITY_FEATURES: readonly string[] = ['24h', 'cctv'];

/**
 * Guía de la página de ciudad con un solo local: seguridad (solo con datos), qué
 * cabe en cada tamaño (con los m² reales) y cómo se reserva. Cada bloque tiene
 * su llamada a reservar.
 */
function CityGuide({
  f,
  city,
  tenantName,
  reserveHref,
  brandColor,
  locale,
}: {
  f: PublicFacilityLandingDto['facility'];
  city: string;
  tenantName: string;
  reserveHref: string;
  brandColor: string | null;
  locale: PublicWebLocale;
}) {
  const t = useTranslations('publicWeb.city.guide');
  const tf = useTranslations('publicWeb.features');
  const tCapacity = useTranslations('publicWeb.capacity');
  const tc = useTranslations('publicWeb.common');
  const safety = f.features.filter((k) => SECURITY_FEATURES.includes(k));
  const fits = f.unitTypes
    .flatMap((u) => {
      const key = storageCapacity(u.areaM2);
      return key && u.areaM2 ? [{ id: u.id, name: u.name, area: u.areaM2, key }] : [];
    })
    .sort((a, b) => a.area - b.area);
  const cta = (
    <Link
      href={reserveHref}
      onClick={() => trackEvent('cta_reservar_click', { location: 'city_guide' })}
      className="mt-4 inline-flex h-10 items-center rounded-md px-5 text-sm font-medium text-white shadow transition-opacity hover:opacity-90"
      style={{ backgroundColor: brandColor ?? '#2563EB' }}
    >
      {tc('reserveNow')}
    </Link>
  );
  return (
    <>
      {safety.length > 0 && (
        <section className="mt-10">
          <h2 className="text-xl font-semibold">{t('securityTitle')}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{t('securityIntro', { city })}</p>
          <ul className="mt-3 flex flex-wrap gap-1.5">
            {safety.map((key) => (
              <li key={key} className="rounded-full border px-2.5 py-0.5 text-xs font-medium">
                {tf(key)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {fits.length > 0 && (
        <section className="mt-10">
          <h2 className="text-xl font-semibold">{t('capacityTitle')}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{t('capacityIntro')}</p>
          <ul className="mt-3 space-y-1.5 text-sm">
            {fits.map((x) => (
              <li key={x.id}>
                {t('capacityLine', {
                  name: x.name,
                  area: new Intl.NumberFormat(intlLocaleFor(locale), {
                    maximumFractionDigits: 1,
                  }).format(x.area),
                  text: tCapacity(x.key),
                })}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="mt-10">
        <h2 className="text-xl font-semibold">{t('processTitle', { tenantName })}</h2>
        <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm">
          <li>{t('step1')}</li>
          <li>{t('step2')}</li>
          <li>{t('step3')}</li>
          <li>{t('step4')}</li>
        </ol>
        {cta}
      </section>
    </>
  );
}

function FacilityHeading({
  f,
  tenantName,
  own,
}: {
  f: PublicFacilityLandingDto['facility'];
  tenantName: string;
  /** H1 propio de la página de la ciudad (SEO web F5), ya con sus datos. */
  own?: string | null;
}) {
  const t = useTranslations('publicWeb.facility');
  return (
    <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
      {own?.trim()
        ? own.trim()
        : !f.city
          ? t('headingDefault', { name: f.name })
          : nameRedundant(f, tenantName)
            ? t('headingCityOnly', { city: f.city })
            : t('headingWithCity', { city: f.city, name: f.name })}
    </h1>
  );
}

export function FacilityBody({
  data,
  slug,
  facilitySlug,
  locale,
  asCityPage,
}: {
  data: PublicFacilityLandingDto;
  slug: string;
  facilitySlug: string;
  locale: PublicWebLocale;
  /**
   * La ficha se muestra en la página de su ciudad (es el único local): la
   * dirección es la de la ciudad y las preguntas son las de esa página.
   */
  asCityPage?: { path: string; faqs: AreaPageFaq[]; h1?: string | null };
}) {
  const t = useTranslations('publicWeb');
  const tt = t as unknown as PublicWebT;
  const f = data.facility;
  const city = data.areaPage?.name ?? f.city;
  const cityName = city ?? f.name;
  // En la página de su ciudad, las preguntas de la ciudad; si no, las propias
  // del negocio y las de este local con sus datos.
  const faqs = asCityPage
    ? asCityPage.faqs
    : mergeFaqs(data.areaPage?.content?.faqs ?? [], facilityFaqs(tt, f, data.tenantName, locale));
  const faqPlace =
    f.city && !nameRedundant(f, data.tenantName) ? `${f.name} (${f.city})` : cityName;
  // Párrafo con la localidad, salvo que el negocio haya escrito el suyo.
  const ownIntroText = data.areaPage?.content?.intro?.trim() ?? '';
  const ownIntro = !!ownIntroText;
  const intro = facilityIntro(tt, f, data.tenantName, locale, city);
  // En los datos estructurados, el texto que se ve: el propio (su primer
  // párrafo) o, sin él, el generado.
  const shownIntro = ownIntro ? (ownIntroText.split(/\n{2,}/)[0]?.trim() ?? intro) : intro;
  const jsonLd = buildFacilityJsonLd(
    data,
    slug,
    facilityPagePathOf(data, facilitySlug, asCityPage?.path),
    locale,
    {
      faqs,
      description: shownIntro,
      featureNames: f.features.map((key) => t(`features.${key}`)),
      ...(asCityPage ? { pageName: t('city.heading', { city: cityName }) } : {}),
    },
  );

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />

      <nav className="mb-4 text-sm text-muted-foreground">
        <Link
          href={landingHref(data.tenantSlug, locale, data.customDomain)}
          className="hover:text-foreground"
        >
          {data.tenantName}
        </Link>
        <span className="mx-1.5">/</span>
        {data.cityPage && (
          <>
            <Link
              href={cityPageHref(data.tenantSlug, data.cityPage.slug, locale, data.customDomain)}
              className="hover:text-foreground"
            >
              {t('city.heading', { city: data.cityPage.name })}
            </Link>
            <span className="mx-1.5">/</span>
          </>
        )}
        <span>{asCityPage ? t('city.heading', { city: cityName }) : f.name}</span>
      </nav>

      <FacilityHeading f={f} tenantName={data.tenantName} own={asCityPage?.h1 ?? null} />

      {!ownIntro && <p className="mt-3 text-base leading-relaxed text-foreground/90">{intro}</p>}

      <FacilityMeta f={f} tenantName={data.tenantName} />

      {/* Nota media visible (la misma que su JSON-LD) y el enlace a Google. */}
      <RatingSummary
        rating={data.aggregateRating}
        googleReviewUrl={data.googleReviewUrl}
        align="start"
        className="mt-4"
      />

      <AreaIntro content={data.areaPage?.content ?? null} />

      {f.imageUrls.length > 0 && (
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {f.imageUrls.map((url, index) => (
            <div
              key={url}
              className="relative aspect-video w-full overflow-hidden rounded-md border"
            >
              <Image
                src={url}
                alt={
                  f.imageAlts?.[index] ??
                  (city
                    ? t('facility.photoAltCity', { index: index + 1, name: f.name, city })
                    : t('facility.photoAlt', { index: index + 1, name: f.name }))
                }
                fill
                {...(index === 0 ? { priority: true } : { loading: 'lazy' as const })}
                sizes="(min-width: 640px) 33vw, 50vw"
                className="object-cover"
              />
            </div>
          ))}
        </div>
      )}

      {f.videoUrl && (
        <FacilityVideo
          url={f.videoUrl}
          title={city ? t('facility.videoCity', { name: f.name, city }) : t('facility.video')}
        />
      )}

      <Link
        href={bookHref(
          data.tenantSlug,
          locale,
          { facilityId: f.id, facilitySlug: f.publicSlug },
          data.customDomain,
        )}
        onClick={() => trackEvent('cta_reservar_click', { location: 'facility_page' })}
        className="mt-6 inline-flex h-11 items-center rounded-md px-6 text-sm font-medium text-white shadow transition-opacity hover:opacity-90"
        style={{ backgroundColor: data.brandColor ?? '#2563EB' }}
      >
        {t('common.reserveNow')}
      </Link>

      <h2 className="mt-10 text-xl font-semibold">
        {city ? t('facility.sizesAndPricesCity', { city }) : t('facility.sizesAndPrices')}
      </h2>
      <UnitTypeList
        f={f}
        locale={locale}
        site={{ tenantSlug: data.tenantSlug, customDomain: data.customDomain, facilities: [f] }}
      />

      {asCityPage && (
        <CityGuide
          f={f}
          city={cityName}
          tenantName={data.tenantName}
          brandColor={data.brandColor}
          locale={locale}
          reserveHref={bookHref(
            data.tenantSlug,
            locale,
            { facilityId: f.id, facilitySlug: f.publicSlug },
            data.customDomain,
          )}
        />
      )}

      {faqs.length > 0 && (
        <AreaFaqs
          title={
            asCityPage
              ? t('city.faqTitle', { city: cityName })
              : t('facility.faqTitle', { place: faqPlace })
          }
          faqs={faqs}
        />
      )}
    </div>
  );
}
