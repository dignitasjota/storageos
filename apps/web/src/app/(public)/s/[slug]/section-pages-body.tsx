'use client';

import { areaM2Label, tenantSizeParams } from '@storageos/shared';
import { MessageCircle } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { AreaFaqs } from './area-content';
import { ContactForm } from './contact-form';
import { otherFacilityPageHref } from './facility-links';
import { trackEvent } from './google-analytics';
import { bookHrefFor, intlLocaleFor, landingHref, type PublicWebLocale } from './i18n/messages';
import { formatPrice } from './price-format';
import { FacilityMeta, PromoBanner } from './templates';

import type { AreaPageFaq, PricesPageGroup, PublicLandingDto } from '@storageos/shared';

/** Miga de pan de las páginas de sección: portada › sección. */
function Crumbs({
  data,
  locale,
  current,
}: {
  data: PublicLandingDto;
  locale: PublicWebLocale;
  current: string;
}) {
  return (
    <nav className="mb-4 text-sm text-muted-foreground">
      <Link
        href={landingHref(data.tenantSlug, locale, data.customDomain)}
        className="hover:text-foreground"
      >
        {data.tenantName}
      </Link>
      <span className="mx-1.5">/</span>
      <span>{current}</span>
    </nav>
  );
}

/** `/precios` o `/contacto` en el idioma de la página (mismo host: rutas relativas). */
function sectionPath(section: 'precios' | 'contacto', locale: PublicWebLocale): string {
  return locale === 'en' ? `/l/en/${section}` : `/${section}`;
}

function PriceRows({
  group,
  data,
  locale,
  brand,
}: {
  group: PricesPageGroup;
  data: PublicLandingDto;
  locale: PublicWebLocale;
  brand: string;
}) {
  const t = useTranslations('publicWeb.pricesPage');
  return (
    <ul className="mt-4 divide-y rounded-lg border bg-card">
      {group.rows.map((row) => {
        const soldOut = row.status === 'sold_out';
        const area = areaM2Label(row.areaM2, intlLocaleFor(locale));
        return (
          <li
            key={`${row.unitTypeId}@${row.areaM2 ?? ''}`}
            className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <p className="font-medium">
                {row.name}
                {area && <span className="ml-2 text-sm text-muted-foreground">{area}</span>}
              </p>
              <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs">
                <span
                  className={
                    soldOut
                      ? 'font-medium text-destructive'
                      : row.status === 'few'
                        ? 'font-semibold text-amber-600 dark:text-amber-400'
                        : 'text-muted-foreground'
                  }
                >
                  {soldOut
                    ? t('soldOut')
                    : row.status === 'few'
                      ? row.available === 1
                        ? t('urgentOne')
                        : t('urgentFew', { count: row.available })
                      : t('available', { count: row.available })}
                </span>
                {row.depositAmount != null && (
                  <span className="text-muted-foreground">
                    {t('deposit', { amount: formatPrice(row.depositAmount, locale) })}
                  </span>
                )}
              </p>
            </div>
            <div className="flex items-center justify-between gap-4 sm:justify-end">
              <p className="text-right">
                <span className="text-lg font-semibold">
                  {formatPrice(row.grossMonthly, locale)}
                </span>
                <span className="text-sm text-muted-foreground">{t('perMonth')}</span>
                <span className="block text-xs text-muted-foreground">
                  {row.taxRate > 0 ? t('vatIncluded') : t('vatExempt')}
                </span>
              </p>
              {soldOut ? (
                <Link
                  href={bookHrefFor(data, locale, {
                    facilityId: group.facilityId,
                    unitTypeId: row.unitTypeId,
                    areaM2: row.areaM2,
                    waitlist: true,
                  })}
                  onClick={() =>
                    trackEvent('waitlist_notify_click', {
                      location: 'prices_page',
                      ...tenantSizeParams(row),
                    })
                  }
                  className="inline-flex h-10 shrink-0 items-center rounded-md border px-4 text-sm font-medium transition-colors hover:bg-accent"
                >
                  {t('notifyMe')}
                </Link>
              ) : (
                <Link
                  href={bookHrefFor(data, locale, {
                    facilityId: group.facilityId,
                    unitTypeId: row.unitTypeId,
                    areaM2: row.areaM2,
                  })}
                  onClick={() =>
                    trackEvent('cta_reservar_click', {
                      location: 'prices_page',
                      ...tenantSizeParams(row),
                    })
                  }
                  className="inline-flex h-10 shrink-0 items-center rounded-md px-4 text-sm font-medium text-white shadow transition-opacity hover:opacity-90"
                  style={{ backgroundColor: brand }}
                >
                  {t('reserve')}
                </Link>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Cuerpo de `/precios`: tamaños de cada local con su precio real y sus preguntas. */
export function PricesPageContent({
  data,
  locale,
  brand,
  heading,
  intro,
  groups,
  faqs,
}: {
  data: PublicLandingDto;
  locale: PublicWebLocale;
  brand: string;
  heading: string;
  intro: string;
  groups: PricesPageGroup[];
  faqs: AreaPageFaq[];
}) {
  const t = useTranslations('publicWeb.pricesPage');
  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <Crumbs data={data} locale={locale} current={t('breadcrumb')} />
      <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">{heading}</h1>
      <p className="mt-3 text-base leading-relaxed text-foreground/90">{intro}</p>

      {data.activePromotion && (
        <div className="mt-6">
          <PromoBanner data={data} />
        </div>
      )}

      {groups.map((group) => (
        <section key={group.facilityId} className="mt-10">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-semibold">
              {group.city && group.city !== group.facilityName
                ? t('facilityHeadingCity', { name: group.facilityName, city: group.city })
                : group.facilityName}
            </h2>
            {facilityLinkFor(data, group.facilityId, locale) && (
              <Link
                href={facilityLinkFor(data, group.facilityId, locale)!}
                className="text-sm font-medium text-primary underline-offset-2 hover:underline"
              >
                {t('viewFacility')}
              </Link>
            )}
          </div>
          <PriceRows group={group} data={data} locale={locale} brand={brand} />
        </section>
      ))}

      <AreaFaqs title={t('faqTitle')} faqs={faqs} />

      <p className="mt-10 text-sm">
        <Link
          href={sectionPath('contacto', locale)}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          {t('contactLink')}
        </Link>
      </p>
    </div>
  );
}

/** Cuerpo de `/contacto`: datos de cada local, WhatsApp y el formulario. */
export function ContactPageContent({
  data,
  locale,
  brand,
  heading,
  intro,
}: {
  data: PublicLandingDto;
  locale: PublicWebLocale;
  brand: string;
  heading: string;
  intro: string;
}) {
  const t = useTranslations('publicWeb.contactPage');
  const tc = useTranslations('publicWeb.contact');
  const tcommon = useTranslations('publicWeb.common');
  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <Crumbs data={data} locale={locale} current={t('breadcrumb')} />
      <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">{heading}</h1>
      <p className="mt-3 text-base leading-relaxed text-foreground/90">{intro}</p>

      {data.whatsappNumber && (
        <p className="mt-6 text-sm text-muted-foreground">{t('whatsappText')}</p>
      )}
      {data.whatsappNumber && (
        <a
          href={`https://wa.me/${data.whatsappNumber}?text=${encodeURIComponent(
            tcommon('whatsappMessage'),
          )}`}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-flex h-11 items-center gap-2 rounded-md bg-[#25D366] px-5 text-sm font-medium text-white shadow transition-opacity hover:opacity-90"
        >
          <MessageCircle className="h-4 w-4" />
          {tcommon('whatsappButton')}
        </a>
      )}

      {data.facilities.length > 0 && (
        <section className="mt-10">
          <h2 className="text-xl font-semibold">
            {t('facilitiesTitle', { count: data.facilities.length })}
          </h2>
          <div className="mt-4 space-y-6">
            {data.facilities.map((f) => (
              <article key={f.id} className="rounded-lg border bg-card p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-lg font-semibold">
                    {f.city && f.city !== f.name
                      ? t('facilityHeadingCity', { name: f.name, city: f.city })
                      : f.name}
                  </h3>
                  {otherFacilityPageHref(data, f, locale) && (
                    <Link
                      href={otherFacilityPageHref(data, f, locale)!}
                      className="text-sm font-medium text-primary underline-offset-2 hover:underline"
                    >
                      {t('viewFacility')}
                    </Link>
                  )}
                </div>
                <FacilityMeta f={f} tenantName={data.tenantName} />
              </article>
            ))}
          </div>
        </section>
      )}

      {data.contactEnabled && (
        <section id="contacto" className="mt-12 scroll-mt-20">
          <h2 className="text-xl font-semibold">{tc('title')}</h2>
          <p className="mb-6 mt-1 text-sm text-muted-foreground">{tc('subtitle')}</p>
          <ContactForm slug={data.tenantSlug} customDomain={data.customDomain} brand={brand} />
        </section>
      )}

      <p className="mt-10 text-sm">
        <Link
          href={sectionPath('precios', locale)}
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          {t('pricesLink')}
        </Link>
      </p>
    </div>
  );
}

/** «Ver el centro» de un grupo de `/precios` (null si el local no tiene página aparte). */
function facilityLinkFor(
  data: PublicLandingDto,
  facilityId: string,
  locale: PublicWebLocale,
): string | null {
  const f = data.facilities.find((x) => x.id === facilityId);
  return f ? otherFacilityPageHref(data, f, locale) : null;
}
