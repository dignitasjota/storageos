import {
  FEATURE_LABELS,
  TenantFeatures,
  commercialExtras,
  localsLimitSentence,
  type PublicAddonCatalogDto,
  type SubscriptionPlanDto,
} from '@storageos/shared';
import { Check, Minus } from 'lucide-react';

import type { Metadata } from 'next';

import {
  Breadcrumbs,
  CtaBand,
  DemoSection,
  FaqList,
  JsonLd,
  Testimonials,
  breadcrumbLd,
  faqPageLd,
} from '@/components/marketing/blocks';
import { PricingSection } from '@/components/marketing/pricing';
import { StickyMobileCta } from '@/components/marketing/sticky-cta';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import { fetchFounderOffer } from '@/lib/founder-offer';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import { SITE_URL } from '@/lib/marketing/site';
import { catalogIncludesVat, fetchPublicAddons, fetchPublicPlans } from '@/lib/platform-plans';
import { fetchPlatformWebsite } from '@/lib/platform-website';
import { shareMetadata } from '@/lib/seo/share';

const TITLE = 'Precios del software de gestión de trasteros | TrasterOS';
// ≤160 caracteres: lo que Google enseña sin cortar (SEO M9).
const DESCRIPTION =
  'Precios claros: desde 1 € por trastero al mes (mínimo 19 €) y planes por trasteros y locales. Prueba 30 días gratis, sin tarjeta ni permanencia.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: '/precios' },
  ...shareMetadata({ path: '/precios', title: TITLE, description: DESCRIPTION }),
};

const CRUMBS = [
  { name: 'Inicio', href: '/' },
  { name: 'Precios', href: '/precios' },
];

const BASE_PRICING_FAQ = [
  {
    q: '¿Hay permanencia?',
    a: 'No. Pagas mes a mes (o por año, con descuento, salvo en Basic) y puedes cambiar de plan o darte de baja cuando quieras.',
  },
  {
    q: '¿Cómo funciona el plan Basic?',
    a: 'Pagas 1 € al mes por cada trastero, con un mínimo de 19 €. Contamos los trasteros que tienes antes de cada cobro (con la domiciliación y con Redsys, en el momento; con tarjeta por Stripe, esa misma mañana o la anterior), sin prorrateos. Llega hasta 50 trasteros, 1 local y 1 usuario. Si más adelante necesitas otro usuario, lo añades como extra desde Configuración → Suscripción (10 € al mes).',
  },
  {
    q: '¿Cómo funciona la prueba gratuita?',
    a: 'Eliges el plan al registrarte y lo pruebas 30 días con sus funciones y sus límites, sin poner tarjeta. Al terminar, eliges cómo pagar; si no, tu cuenta queda en solo lectura: no se pierde nada y vuelve a funcionar en cuanto pagas.',
  },
  {
    q: '¿Qué pasa si supero los trasteros de mi plan?',
    a: 'No puedes dar de alta más hasta subir de plan; nunca se borra nada de lo que ya tienes. En Pro (hasta 1.000 trasteros) y Administrador (hasta 1.500) te contactamos para darte un precio a medida.',
  },
  {
    q: '¿Hay cuota de alta o de integración?',
    a: 'No. Puedes importar tus datos tú mismo desde CSV o Excel, con el asistente de importación.',
  },
  {
    q: '¿Cobráis comisión por los cobros a mis inquilinos?',
    a: 'Con la domiciliación SEPA por remesas y con tu propio TPV de Redsys, no: el dinero va directo a tu cuenta. Si cobras con tarjeta a través de Stripe, se aplica una pequeña comisión por cobro que verás antes de activarlo.',
  },
];

/** Preguntas de precios. El límite de locales sale del catálogo de planes, no de un texto fijo. */
function pricingFaq(plans: SubscriptionPlanDto[]) {
  const locales =
    localsLimitSentence(plans) ||
    'Basic incluye 1 local, Starter llega a 3 y Pro y Administrador no tienen límite.';
  return [
    ...BASE_PRICING_FAQ.slice(0, 2),
    { q: '¿Cuántos locales puedo gestionar?', a: locales },
    ...BASE_PRICING_FAQ.slice(2),
  ];
}

// Con punto de miles también en 4 cifras («1.000»).
const limit = (n: number | null, noun: string) =>
  n === null ? 'Ilimitados' : `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} ${noun}`;

const eur = (n: number) =>
  `${n.toLocaleString('es-ES', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2 })} €`;

/** Precio de cada plan en la comparativa («1 € por trastero, mínimo 19 €» en Basic). */
const planPrice = (p: SubscriptionPlanDto) =>
  (p.includedUnits != null && p.extraUnitPrice != null
    ? `${eur(p.extraUnitPrice)} por trastero (mínimo ${eur(p.priceMonthly)})`
    : `${eur(p.priceMonthly)} al mes`) + (p.pricesIncludeVat === false ? ' + IVA' : ', IVA incl.');

/**
 * Complementos de pago aparte (add-ons), con su precio mensual. Salen del
 * catálogo público (panel admin → Complementos: precio de hoy y solo los
 * activos); sin API, los de serie. Dicen si el precio lleva IVA, como los planes.
 */
function Complements({
  plans,
  catalog,
}: {
  plans: SubscriptionPlanDto[];
  catalog: PublicAddonCatalogDto | null;
}) {
  const extras = catalog ? commercialExtras(catalog.addons) : commercialExtras();
  const includesVat = catalog ? catalog.pricesIncludeVat : catalogIncludesVat(plans);
  const vat = includesVat === false ? ' + IVA' : includesVat ? ', IVA incl.' : '';
  const planName = (slug: string) =>
    plans.find((p) => p.slug === slug)?.name ?? slug.charAt(0).toUpperCase() + slug.slice(1);
  return (
    <section className="container pb-12" aria-labelledby="complements-title">
      <h2 id="complements-title" className="mb-3 text-2xl font-semibold tracking-tight">
        Complementos de pago aparte
      </h2>
      <p className="mb-6 max-w-3xl text-sm text-muted-foreground">
        Lo que en esta web lleva un * depende de un plan concreto o de un complemento. Los
        complementos se contratan además de tu plan, desde Configuración → Suscripción, y se cobran
        al mes.
      </p>
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {extras.map((extra) => (
          <li key={extra.slug} className="rounded-2xl border p-5">
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="font-semibold">{extra.name}</h3>
              <span className="whitespace-nowrap text-sm font-semibold">
                {eur(extra.priceMonthly)} al mes{vat}
              </span>
            </div>
            <p className="mt-2 text-sm text-muted-foreground">{extra.description}</p>
            {extra.planSlugs && (
              <p className="mt-2 text-xs text-muted-foreground">
                Solo para el plan {extra.planSlugs.map(planName).join(', ')}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Tabla de lo que incluye cada plan (sale del catálogo: panel admin → Planes). */
function PlanComparison({ plans }: { plans: SubscriptionPlanDto[] }) {
  const features = TenantFeatures.filter((f) => plans.some((p) => p.tenantFeatures.includes(f)));
  const rows: { label: string; values: (string | boolean)[] }[] = [
    { label: 'Precio', values: plans.map((p) => planPrice(p)) },
    { label: 'Trasteros', values: plans.map((p) => limit(p.maxUnits, '')) },
    { label: 'Locales', values: plans.map((p) => limit(p.maxFacilities, '')) },
    { label: 'Usuarios del equipo', values: plans.map((p) => limit(p.maxUsers, '')) },
    {
      label: 'Contratos, facturación Veri*Factu, cobros y área de clientes',
      values: plans.map(() => true),
    },
    ...features.map((f) => ({
      label: FEATURE_LABELS[f],
      values: plans.map((p) => p.tenantFeatures.includes(f)),
    })),
  ];
  return (
    <div className="overflow-x-auto rounded-2xl border">
      <table className="w-full min-w-[640px] text-sm">
        <caption className="sr-only">Comparativa de los planes de TrasterOS</caption>
        <thead className="bg-muted/50">
          <tr>
            <th scope="col" className="p-3 text-left font-medium">
              Qué incluye
            </th>
            {plans.map((p) => (
              <th key={p.slug} scope="col" className="p-3 text-center font-semibold">
                {p.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="p-3 text-left font-normal">
                {row.label}
              </th>
              {row.values.map((v, i) => (
                <td key={plans[i]?.slug ?? i} className="p-3 text-center">
                  {typeof v === 'string' ? (
                    v.trim()
                  ) : v ? (
                    <Check className="mx-auto size-4 text-primary" aria-label="Incluido" />
                  ) : (
                    <Minus
                      className="mx-auto size-4 text-muted-foreground"
                      aria-label="No incluido"
                    />
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function PricingPage() {
  const [catalog, addons, offer, { home }, core] = await Promise.all([
    fetchPublicPlans(),
    fetchPublicAddons(),
    fetchFounderOffer(),
    fetchPlatformWebsite(),
    platformCoreLd(),
  ]);
  const plans = (catalog ?? [])
    .filter((p) => p.isActive && p.isPublic !== false)
    .sort((a, b) => a.priceMonthly - b.priceMonthly);
  const faq = pricingFaq(plans);

  return (
    <>
      <PlatformAttribution />
      <JsonLd graph={[...core, breadcrumbLd(CRUMBS), faqPageLd(faq, `${SITE_URL}/precios`)]} />
      <section className="container py-12 md:py-16">
        <Breadcrumbs items={CRUMBS} />
        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-5xl">
            Precios del software de gestión de trasteros
          </h1>
          <p className="mt-4 text-lg text-muted-foreground">
            Sin cuota de alta ni permanencia. Desde 1 € por trastero al mes: pruébalo 30 días gratis
            y elige el plan que encaja con tu negocio.
          </p>
        </div>
        {offer && (
          <div className="mx-auto mt-8 max-w-3xl rounded-2xl border border-primary/30 bg-primary/5 p-5 text-center">
            <p className="text-sm font-semibold text-primary">🚀 {offer.title}</p>
            <p className="mt-1 text-sm text-muted-foreground">{offer.text}</p>
          </div>
        )}
        <div className="mt-10">
          {/* Sin este título, del H1 se pasaba al H3 de cada plan. */}
          <h2 className="sr-only">Planes</h2>
          <PricingSection />
        </div>
        <p className="mt-6 text-center text-sm text-muted-foreground">
          Prueba 30 días gratis, sin tarjeta. Importa tus datos desde CSV o Excel.
        </p>
      </section>

      {plans.length > 1 && (
        <section className="container pb-12" aria-labelledby="compare-title">
          <h2 id="compare-title" className="mb-6 text-2xl font-semibold tracking-tight">
            Compara los planes
          </h2>
          <PlanComparison plans={plans} />
        </section>
      )}

      <Complements plans={plans} catalog={addons} />

      <Testimonials items={home.testimonials ?? []} />

      <section className="container py-12" aria-labelledby="pricing-faq-title">
        <div className="mx-auto max-w-3xl">
          <h2
            id="pricing-faq-title"
            className="mb-6 text-center text-2xl font-semibold tracking-tight"
          >
            Preguntas sobre los precios
          </h2>
          <FaqList items={faq} />
        </div>
      </section>

      <DemoSection place="precios" />
      <CtaBand />
      <StickyMobileCta />
    </>
  );
}
