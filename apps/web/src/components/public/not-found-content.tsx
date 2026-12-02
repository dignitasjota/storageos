import { isTenantFacingPath } from '@storageos/shared';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

import {
  landingForNotFound,
  localeForNotFound,
  TenantNotFoundPage,
  tenantSlugForNotFound,
} from '@/app/(public)/s/[slug]/tenant-not-found';

type HeaderReader = { get(name: string): string | null };

/** ¿Es una web de un negocio? Esas no llevan la marca de TrasterOS. */
export function isNeutralRequest(h: HeaderReader): boolean {
  return (
    Boolean(h.get('x-storageos-tenant-slug')) ||
    isTenantFacingPath(h.get('x-storageos-pathname') ?? '')
  );
}

/**
 * 404 de la web de un negocio: la suya (cabecera y pie de su plantilla) si se
 * sabe de qué negocio es, la neutral si no.
 */
export async function TenantFacingNotFound({ headers }: { headers: HeaderReader }) {
  const slug = tenantSlugForNotFound(headers);
  const landing = slug ? await landingForNotFound(slug) : null;
  if (landing) return <TenantNotFoundPage landing={landing} locale={localeForNotFound(headers)} />;
  return <NeutralNotFound />;
}

/** El cuerpo de la 404 de TrasterOS (sin cabecera). */
export function PlatformNotFoundMain() {
  return (
    <main className="container flex flex-1 flex-col items-center justify-center gap-6 py-16 text-center">
      <p className="text-sm font-semibold uppercase tracking-wider text-primary">Error 404</p>
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Esta página no existe</h1>
      <p className="max-w-md text-muted-foreground">
        La dirección que has escrito no está disponible o se ha movido. Vuelve a la portada de
        TrasterOS para encontrar lo que buscas.
      </p>
      <Link
        href="/"
        className="inline-flex items-center gap-2 rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90"
      >
        Ir a la portada
        <ArrowRight className="size-4" aria-hidden />
      </Link>
    </main>
  );
}

/** Página neutral, sin marca, si no se sabe de qué negocio es (en español, como la web). */
function NeutralNotFound() {
  return (
    <div
      style={{
        fontFamily: 'system-ui, sans-serif',
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <h1 style={{ margin: 0, fontSize: 14, fontWeight: 400 }}>404 · Página no encontrada</h1>
    </div>
  );
}
