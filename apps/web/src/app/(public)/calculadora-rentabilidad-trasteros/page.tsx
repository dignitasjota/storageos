import Link from 'next/link';

import type { Metadata } from 'next';

import {
  Breadcrumbs,
  CtaBand,
  DemoSection,
  FaqList,
  JsonLd,
  breadcrumbLd,
  faqPageLd,
} from '@/components/marketing/blocks';
import { ProfitabilityCalculator } from '@/components/marketing/profitability-calculator';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import { fetchPlatformBlogPostsOrNull } from '@/lib/marketing/blog';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import { ORGANIZATION_ID, SITE_URL } from '@/lib/marketing/site';
import { shareMetadata } from '@/lib/seo/share';

const PATH = '/calculadora-rentabilidad-trasteros';
// ≤60 caracteres: lo que Google enseña sin cortar.
const TITLE = 'Calculadora de rentabilidad de trasteros | TrasterOS';
const DESCRIPTION =
  'Calcula gratis cuánto puede darte un local de trasteros: ingresos, gastos, beneficio, ocupación para cubrir gastos y meses para recuperar la inversión.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: PATH },
  ...shareMetadata({ path: PATH, title: TITLE, description: DESCRIPTION }),
};

const CRUMBS = [
  { name: 'Inicio', href: '/' },
  { name: 'Calculadora de rentabilidad', href: PATH },
];

const FAQ = [
  {
    q: '¿Qué ocupación es normal en un negocio de trasteros?',
    a: 'Depende de la zona y de la antigüedad del local: los primeros meses la ocupación crece poco a poco y un centro consolidado suele moverse en ocupaciones altas. Lo importante es saber con qué ocupación cubres gastos: eso te dice cuánto margen tienes.',
  },
  {
    q: '¿El precio va con IVA o sin IVA?',
    a: 'Pon el precio sin IVA: es lo que realmente ingresas. El alquiler de trasteros lleva un 21 % de IVA que cobras al cliente y declaras a Hacienda.',
  },
  {
    q: '¿Qué gastos debo incluir?',
    a: 'Alquiler o hipoteca del local, luz, agua, internet, alarma y vigilancia, limpieza y personal, seguros, mantenimiento, software y comisiones de cobro. No incluye impuestos sobre el beneficio ni amortizaciones.',
  },
  {
    q: '¿Cómo mejoro la rentabilidad?',
    a: 'Llenando antes los trasteros vacíos (web, reserva online y reseñas), ajustando los precios según la ocupación de cada tamaño y reduciendo los impagos con cobros automáticos.',
  },
];

/** Guía «cómo montar un negocio» (borrador hasta su revisión editorial). */
const GUIDE_SLUG = 'como-montar-un-negocio-de-trasteros';

/**
 * Ejemplo ilustrativo: cifras inventadas para enseñar la cuenta, no datos del
 * producto ni una previsión. Cada negocio tendrá sus propios costes y precios.
 */
const EXAMPLE = {
  units: 40,
  pricePerUnit: 80,
  costs: [
    { label: 'Alquiler del local', amount: 800 },
    { label: 'Luz, agua e internet', amount: 250 },
    { label: 'Vigilancia y alarma', amount: 150 },
    { label: 'Seguro', amount: 80 },
    { label: 'Software de gestión', amount: 50 },
    { label: 'Otros gastos', amount: 70 },
  ],
  scenarios: [20, 30, 36],
};

// `useGrouping: 'always'`: en `es-ES` las cifras de cuatro dígitos no llevan
// punto por defecto y el ejemplo mezclaba «1400 €» con «12.000 €».
const eur = new Intl.NumberFormat('es-ES', {
  style: 'currency',
  currency: 'EUR',
  maximumFractionDigits: 0,
  useGrouping: 'always',
} as unknown as Intl.NumberFormatOptions);

function resolveExample() {
  const totalCosts = EXAMPLE.costs.reduce((sum, c) => sum + c.amount, 0);
  const rows = EXAMPLE.scenarios.map((rented) => {
    const income = rented * EXAMPLE.pricePerUnit;
    return {
      rented,
      occupancy: Math.round((rented / EXAMPLE.units) * 100),
      income,
      profit: income - totalCosts,
    };
  });
  // Trasteros que hay que alquilar para no perder dinero (redondeando hacia arriba).
  const breakEvenUnits = Math.ceil(totalCosts / EXAMPLE.pricePerUnit);
  return {
    totalCosts,
    rows,
    breakEvenUnits,
    breakEvenOccupancy: Math.round((breakEvenUnits / EXAMPLE.units) * 100),
  };
}

export default async function ProfitabilityCalculatorPage() {
  const [posts, core] = await Promise.all([fetchPlatformBlogPostsOrNull(), platformCoreLd()]);
  const guide = (posts ?? []).find((p) => p.slug === GUIDE_SLUG);
  const example = resolveExample();
  return (
    <>
      <PlatformAttribution />
      <JsonLd
        graph={[
          ...core,
          breadcrumbLd(CRUMBS),
          {
            '@type': 'WebApplication',
            '@id': `${SITE_URL}${PATH}#calculadora`,
            name: 'Calculadora de rentabilidad de trasteros',
            url: `${SITE_URL}${PATH}`,
            applicationCategory: 'BusinessApplication',
            operatingSystem: 'Web',
            inLanguage: 'es-ES',
            isAccessibleForFree: true,
            offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
            publisher: { '@id': ORGANIZATION_ID },
          },
          faqPageLd(FAQ, `${SITE_URL}${PATH}`),
        ]}
      />
      <section className="container py-12 md:py-16">
        <Breadcrumbs items={CRUMBS} />
        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-5xl">
            Calculadora de rentabilidad de un negocio de trasteros
          </h1>
          <p className="mt-4 text-lg text-muted-foreground">
            Pon los datos de tu local (o del que quieres abrir) y mira al momento los ingresos, el
            beneficio y con qué ocupación cubres gastos.
          </p>
        </div>
        <div className="mt-10">
          <ProfitabilityCalculator />
        </div>
      </section>

      <section className="container max-w-3xl pb-12">
        <h2 className="text-2xl font-semibold tracking-tight">Cómo se calcula</h2>
        <div className="mt-4 space-y-3 leading-relaxed text-muted-foreground">
          <p>
            Los <strong className="text-foreground">ingresos</strong> son los trasteros alquilados
            (el total por la ocupación) por el precio medio. Los{' '}
            <strong className="text-foreground">gastos</strong> son la suma de los costes fijos del
            mes, y el <strong className="text-foreground">beneficio</strong>, la diferencia.
          </p>
          <p>
            La ocupación para cubrir gastos te dice cuántos trasteros necesitas tener alquilados
            para no perder dinero; por encima de ella, cada trastero que alquilas es beneficio. Si
            pones la inversión inicial, verás en cuántos meses la recuperas con el beneficio de ese
            momento.
          </p>
          <p>
            ¿Estás empezando?{' '}
            {guide ? (
              <>
                Lee la guía{' '}
                <Link href={`/blog/${guide.slug}`} className="text-primary underline">
                  {guide.title}
                </Link>{' '}
                y las demás del blog.
              </>
            ) : (
              <>
                En nuestro{' '}
                <Link href="/blog" className="text-primary underline">
                  blog
                </Link>{' '}
                tienes guías para montar y gestionar un negocio de trasteros.
              </>
            )}
          </p>
        </div>
      </section>

      <section className="container max-w-3xl pb-12" aria-labelledby="calc-example">
        <h2 id="calc-example" className="text-2xl font-semibold tracking-tight">
          Un ejemplo resuelto
        </h2>
        <p className="mt-4 leading-relaxed text-muted-foreground">
          <strong className="text-foreground">Son cifras inventadas para ilustrar la cuenta</strong>
          : no son datos de TrasterOS ni una previsión para ningún local. Tu negocio tendrá sus
          propios costes, precios y ocupación.
        </p>
        <p className="mt-4 leading-relaxed text-muted-foreground">
          Un local de {EXAMPLE.units} trasteros, con un precio medio de{' '}
          {eur.format(EXAMPLE.pricePerUnit)} al mes sin IVA y {eur.format(example.totalCosts)} de
          gastos fijos al mes (
          {EXAMPLE.costs.map((c, i) => (
            <span key={c.label}>
              {i > 0 && ', '}
              {c.label.toLowerCase()} {eur.format(c.amount)}
            </span>
          ))}
          ).
        </p>
        <div className="mt-6 overflow-x-auto rounded-xl border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Trasteros alquilados
                </th>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Ocupación
                </th>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Ingresos al mes
                </th>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Beneficio al mes
                </th>
              </tr>
            </thead>
            <tbody>
              {example.rows.map((r) => (
                <tr key={r.rented} className="border-t">
                  <td className="px-4 py-3">
                    {r.rented} de {EXAMPLE.units}
                  </td>
                  <td className="px-4 py-3">{r.occupancy} %</td>
                  <td className="px-4 py-3">{eur.format(r.income)}</td>
                  <td className="px-4 py-3">{eur.format(r.profit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-4 leading-relaxed text-muted-foreground">
          Con estos gastos, cubres lo que cuesta el local alquilando{' '}
          <strong className="text-foreground">
            {example.breakEvenUnits} trasteros ({example.breakEvenOccupancy} %)
          </strong>
          : {eur.format(example.totalCosts)} de gastos entre {eur.format(EXAMPLE.pricePerUnit)} por
          trastero. Cada trastero alquilado por encima de esa cifra suma beneficio. Los ingresos no
          incluyen el IVA ni la fianza, y la cuenta no tiene en cuenta impuestos sobre el beneficio
          ni amortizaciones.
        </p>
      </section>

      <section className="container max-w-3xl pb-12" aria-labelledby="calc-faq">
        <h2 id="calc-faq" className="mb-6 text-2xl font-semibold tracking-tight">
          Preguntas frecuentes
        </h2>
        <FaqList items={FAQ} />
      </section>

      <DemoSection place="calculadora" />
      <CtaBand title="Llena tus trasteros y cóbralos sin perseguir a nadie" />
    </>
  );
}
