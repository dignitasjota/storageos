import {
  areaM2Label,
  pricesPageFaqs,
  pricesPageGroups,
  pricesPageSummary,
  type AreaPageFaq,
  type PricesPageGroup,
  type PricesPageSummary,
  type PublicLandingDto,
} from '@storageos/shared';

import { intlLocaleFor, type PublicWebLocale } from './i18n/messages';
import { formatPrice } from './price-format';

/** Traductor de un espacio de `publicWeb` (el del servidor o el del cliente). */
export type SectionT = (key: string, values?: Record<string, string | number>) => string;

/**
 * Textos de `/precios` y `/contacto` (SEO web D2), sacados de los datos de la
 * web del negocio. Puro: lo usan el servidor (los datos estructurados deben
 * decir lo mismo que se ve) y la página. Si un dato no está, su frase no sale.
 */

function citiesOf(data: Pick<PublicLandingDto, 'facilities'>): string[] {
  return [
    ...new Set(
      data.facilities.map((f) => f.city?.trim()).filter((c): c is string => !!c && c.length > 0),
    ),
  ];
}

/** «Mislata, Valencia y Paterna» / «Mislata, Valencia and Paterna». */
export function listCities(cities: string[], locale: PublicWebLocale): string {
  if (cities.length <= 1) return cities[0] ?? '';
  const and = locale === 'en' ? 'and' : 'y';
  return `${cities.slice(0, -1).join(', ')} ${and} ${cities[cities.length - 1]}`;
}

export interface PricesPageTexts {
  heading: string;
  intro: string;
  groups: PricesPageGroup[];
  summary: PricesPageSummary | null;
  faqs: AreaPageFaq[];
}

export function pricesPageTexts(
  t: SectionT,
  data: PublicLandingDto,
  locale: PublicWebLocale,
): PricesPageTexts {
  const groups = pricesPageGroups(data.facilities);
  const summary = pricesPageSummary(groups);
  const cities = summary ? summary.cities : citiesOf(data);
  const where = listCities(cities, locale);
  const price = (n: number) => formatPrice(n, locale);
  const area = (n: number) => areaM2Label(n, intlLocaleFor(locale)) ?? '';
  const heading = where ? t('headingCity', { city: where }) : t('heading');

  if (!summary) return { heading, intro: t('noSizes'), groups, summary, faqs: [] };

  const vat = summary.sharedTaxRate != null ? 'shared' : summary.anyExempt ? 'mixed' : 'none';
  const parts = [
    where
      ? t('introSizesCity', {
          tenantName: data.tenantName,
          count: summary.sizeCount,
          cities: where,
        })
      : t('introSizes', { tenantName: data.tenantName, count: summary.sizeCount }),
  ];
  if (summary.minArea != null && summary.maxArea != null) {
    parts.push(
      summary.minArea === summary.maxArea
        ? t('introAreaOne', { min: area(summary.minArea) })
        : t('introAreaRange', { min: area(summary.minArea), max: area(summary.maxArea) }),
    );
  }
  parts.push(
    summary.minPrice === summary.maxPrice
      ? t('introPriceOne', { price: price(summary.minPrice), vat })
      : t('introPriceRange', {
          min: price(summary.minPrice),
          max: price(summary.maxPrice),
          vat,
        }),
  );
  if (summary.minPricePerM2 != null && summary.sizeCount > 1) {
    parts.push(t('introPerM2', { price: price(summary.minPricePerM2) }));
  }
  parts.push(t('introAvailability', { available: summary.availableSizeCount }));

  const faqs = pricesPageFaqs(summary, data.rentalConditions ?? null).map((item): AreaPageFaq => {
    const v = item.values;
    const num = (k: string) => Number(v[k]);
    switch (item.kind) {
      case 'cost': {
        const answer = [
          v.samePrice
            ? t('costAOne', { price: price(num('minPrice')) })
            : t('costARange', { min: price(num('minPrice')), max: price(num('maxPrice')) }),
        ];
        if (v.minArea != null && v.maxArea != null && num('minArea') !== num('maxArea')) {
          answer.push(t('costAArea', { min: area(num('minArea')), max: area(num('maxArea')) }));
        }
        return {
          question: where ? t('costQCity', { cities: where }) : t('costQ'),
          answer: answer.join(' '),
        };
      }
      case 'vat':
        return { question: t('vatQ'), answer: t('vatA', { rate: num('rate') }) };
      case 'deposit': {
        const values = {
          same: v.sameDeposit ? 'true' : 'false',
          min: price(num('minDeposit')),
          max: price(num('maxDeposit')),
        };
        return {
          question: t('depositQ'),
          answer: v.allSizes ? t('depositAAll', values) : t('depositASome', values),
        };
      }
      case 'deposit_return':
        return {
          question: t('depositReturnQ'),
          answer: t('depositReturnA', { days: num('days') }),
        };
      case 'move_out':
        return {
          question: t('moveOutQ'),
          answer: v.endOfMonth ? t('moveOutAEndOfMonth') : t('moveOutAAnyDay'),
        };
      case 'sold_out':
        return { question: t('soldOutQ'), answer: t('soldOutA') };
    }
  });

  return { heading, intro: parts.join(' '), groups, summary, faqs };
}

export interface ContactPageTexts {
  heading: string;
  intro: string;
}

export function contactPageTexts(
  t: SectionT,
  data: PublicLandingDto,
  locale: PublicWebLocale,
): ContactPageTexts {
  const where = listCities(citiesOf(data), locale);
  const count = data.facilities.length;
  return {
    heading: t('heading', { tenantName: data.tenantName }),
    intro:
      count === 0
        ? t('introNoFacilities')
        : where
          ? t('introCity', { count, cities: where })
          : t('intro', { count }),
  };
}
