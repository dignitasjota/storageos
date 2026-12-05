import {
  featureAvailability,
  featureAvailabilitySentence,
  localsLimitSentence,
  type DefaultAddon,
  type SepaTiersCatalogDto,
  type SubscriptionPlanDto,
} from '@storageos/shared';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

import type { MarketingPage } from '@/lib/marketing/pages';

/**
 * «En qué plan está» lo que describe una página de funcionalidad o de solución
 * (SEO web M8). Todo sale del catálogo: los planes públicos con sus funciones
 * (panel admin → Planes) y los complementos. Sin catálogo (API caída o build
 * sin API) no se pinta: mejor nada que un plan equivocado.
 */
export function PlanAvailability({
  page,
  plans,
  addons,
  sepaTiers,
}: {
  page: MarketingPage;
  plans: SubscriptionPlanDto[] | null;
  /** Complementos del catálogo público (precio de hoy); null = los de serie. */
  addons: DefaultAddon[] | null;
  /** Tramos de la domiciliación SEPA (la nota del asterisco). */
  sepaTiers?: SepaTiersCatalogDto;
}) {
  if (!plans || plans.length === 0) return null;
  const rows = (page.plans?.features ?? []).flatMap((f) => {
    const a = addons ? featureAvailability(f, plans, addons) : featureAvailability(f, plans);
    return a ? [{ label: a.label, text: featureAvailabilitySentence(a, plans) }] : [];
  });
  const base = page.plans?.base ?? true;
  const locals = page.plans?.localsLimit ? localsLimitSentence(plans) : '';
  if (!base && rows.length === 0) return null;
  const allPlans = plans.map((p) => p.name);

  return (
    <section className="container pb-8" aria-labelledby="plans-title">
      <div className="rounded-2xl border bg-card p-6 md:p-10">
        <h2 id="plans-title" className="text-xl font-semibold tracking-tight md:text-2xl">
          En qué plan está
        </h2>
        <ul className="mt-4 space-y-3 text-sm">
          {base && (
            <li>
              <span className="font-medium">{page.plans?.baseLabel ?? page.navTitle}:</span>{' '}
              <span className="text-muted-foreground">
                {allPlans.length > 1
                  ? `incluido en todos los planes (${allPlans.join(', ')}).`
                  : `incluido en el plan ${allPlans[0]}.`}
              </span>
            </li>
          )}
          {rows.map((r) => (
            <li key={r.label}>
              <span className="font-medium">{r.label}:</span>{' '}
              <span className="text-muted-foreground">
                {r.text.charAt(0).toLowerCase() + r.text.slice(1)}
              </span>
            </li>
          ))}
          {locals && (
            <li>
              <span className="font-medium">Locales:</span>{' '}
              <span className="text-muted-foreground">{locals}</span>
            </li>
          )}
        </ul>
        {sepaTiers && page.plans?.features?.includes('sepa') && (
          <div className="mt-4 space-y-1 text-xs text-muted-foreground">
            <p>
              <span className="font-medium">Con el extra (planes sin SEPA):</span>{' '}
              {sepaTiers.noteAddon.replace(/^\* Domiciliación SEPA: /, '')}
            </p>
            <p>
              <span className="font-medium">En los planes que la incluyen:</span>{' '}
              {sepaTiers.noteIncluded.replace(/^\* Domiciliación SEPA /, '')}
            </p>
          </div>
        )}
        <Link
          href="/precios"
          className="mt-6 inline-flex items-center text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          Ver planes y precios
          <ArrowRight className="ml-1 size-4" aria-hidden />
        </Link>
      </div>
    </section>
  );
}
