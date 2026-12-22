import Link from 'next/link';

import type { Metadata } from 'next';

import {
  Breadcrumbs,
  CtaBand,
  DemoSection,
  JsonLd,
  breadcrumbLd,
} from '@/components/marketing/blocks';
import { MarketingPageGrid } from '@/components/marketing/marketing-page';
import { StickyMobileCta } from '@/components/marketing/sticky-cta';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import { SOLUTION_PAGES } from '@/lib/marketing/pages';
import { shareMetadata } from '@/lib/seo/share';

// ≤60 caracteres: lo que Google enseña sin cortar.
const TITLE = 'Soluciones para cada negocio de trasteros | TrasterOS';
const DESCRIPTION =
  'Elige tu caso: centros de trasteros propios, carteras de varios propietarios o trasteros y viviendas en la misma cuenta, y mira qué resuelve TrasterOS.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: '/soluciones' },
  ...shareMetadata({ path: '/soluciones', title: TITLE, description: DESCRIPTION }),
};

const CRUMBS = [
  { name: 'Inicio', href: '/' },
  { name: 'Soluciones', href: '/soluciones' },
];

export default async function SolutionsIndexPage() {
  const core = await platformCoreLd();
  return (
    <>
      <PlatformAttribution />
      <JsonLd graph={[...core, breadcrumbLd(CRUMBS)]} />
      <section className="container py-12 md:py-16">
        <Breadcrumbs items={CRUMBS} />
        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-5xl">
            Un programa para cada forma de gestionar trasteros
          </h1>
          <p className="mt-4 text-lg text-muted-foreground">
            Tus propios locales, los de tus clientes o trasteros y viviendas en la misma cuenta.
          </p>
        </div>
        <div className="mt-10">
          <MarketingPageGrid pages={SOLUTION_PAGES} />
        </div>
        <div className="mx-auto mt-12 max-w-3xl space-y-4 text-muted-foreground">
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">
            En qué se diferencia cada caso
          </h2>
          <p>
            <strong className="text-foreground">Tus propios centros.</strong> Las facturas salen a
            nombre de tu empresa y los cobros llegan a tus cuentas. Lo que cambia de un plan a otro
            es cuántos trasteros y locales puedes llevar y qué se cobra o se abre solo.
          </p>
          <p>
            <strong className="text-foreground">Centros de otros propietarios.</strong> Cada
            propietario emite sus facturas con su NIF y su serie, y al cerrar el mes tienes su
            liquidación con tus honorarios. Va en el plan Administrador.
          </p>
          <p>
            <strong className="text-foreground">Trasteros y viviendas.</strong> Cada vivienda lleva
            su contrato y su IVA exento, junto a los trasteros. Es un extra que se añade a tu plan.
          </p>
          <p>
            Los tres usan el mismo{' '}
            <Link href="/" className="font-medium text-primary hover:underline">
              software de gestión de alquiler de trasteros
            </Link>
            . Compara lo que incluye cada plan en{' '}
            <Link href="/precios" className="font-medium text-primary hover:underline">
              la página de precios
            </Link>
            .
          </p>
        </div>
      </section>
      <DemoSection place="soluciones" />
      <CtaBand />
      <StickyMobileCta />
    </>
  );
}
