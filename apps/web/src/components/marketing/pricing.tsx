import { getTranslations } from 'next-intl/server';

import { PricingCards, type PricingPlanView } from '@/components/marketing/pricing-cards';
import {
  catalogIncludesVat,
  fetchPublicAddons,
  fetchPublicPlans,
  mergeLandingPlans,
  sepaTiersOrDefault,
  type LandingPlan,
  type LandingPlanCopy,
} from '@/lib/platform-plans';

/** Planes de la portada cruzados con el catálogo (precio y anualidad del panel admin → Planes). */
export async function loadLandingPlans(): Promise<{
  plans: LandingPlan[];
  includesVat: boolean | null;
}> {
  const t = await getTranslations('landing');
  const copy = t.raw('pricing.plans') as LandingPlanCopy[];
  const [catalog, addons] = await Promise.all([fetchPublicPlans(), fetchPublicAddons()]);
  const generic = { tagline: t('pricing.genericTagline'), cta: t('pricing.genericCta') };
  return {
    plans: mergeLandingPlans(copy, catalog, generic, sepaTiersOrDefault(addons)),
    includesVat: catalogIncludesVat(catalog),
  };
}

/** Las tarjetas de los planes ya preparadas (las usan `/precios`, la portada y el blog). */
export async function loadPricingViews(): Promise<{
  plans: PricingPlanView[];
  vatNote: string;
  mostPopular: string;
}> {
  const t = await getTranslations('landing');
  const { plans, includesVat } = await loadLandingPlans();
  const views: PricingPlanView[] = plans.map((p) => ({
    ...(p.slug ? { slug: p.slug } : {}),
    name: p.name,
    tagline: p.tagline,
    cta: p.cta,
    highlight: Boolean(p.highlight),
    features: p.features,
    monthly: p.priceValue,
    yearly: p.yearly ?? null,
    perUnit: p.perUnit ?? null,
    footnote: p.footnote ?? null,
  }));
  return {
    plans: views,
    vatNote: includesVat === false ? t('pricing.ivaNote') : t('pricing.ivaIncludedNote'),
    mostPopular: t('pricing.mostPopular'),
  };
}

/** Tarjetas de precios con el cambio mensual / anual. */
export async function PricingSection() {
  const { plans, vatNote, mostPopular } = await loadPricingViews();
  return <PricingCards plans={plans} vatNote={vatNote} mostPopular={mostPopular} />;
}
