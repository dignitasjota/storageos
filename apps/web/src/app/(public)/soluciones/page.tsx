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
const TITLE = 'Software de trasteros para operadores y gestores | TrasterOS';
const DESCRIPTION =
  'TrasterOS para operadores de self-storage, administradores de trasteros de varios propietarios y negocios que alquilan trasteros y viviendas.';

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
      </section>
      <DemoSection place="soluciones" />
      <CtaBand />
      <StickyMobileCta />
    </>
  );
}
