'use client';

import { Globe } from 'lucide-react';
import Link from 'next/link';

import { useTenantBranding } from '@/lib/branding/hooks';

/**
 * Aviso «Tu web no sale en Google sin dominio propio» (SEO local, SEO Avanzado,
 * páginas de zona y la revisión de SEO). Desde los subdominios, la dirección en
 * la plataforma (`/s/<negocio>`) solo redirige y el subdominio va con
 * «noindex»: sin dominio propio verificado, Google no indexa ninguna página y
 * lo que se mida aquí se quedará sin datos. `hasCustomDomain` evita la
 * petición cuando la pantalla ya lo sabe.
 */
export function CustomDomainNotice({
  hasCustomDomain,
  what = 'Lo que configures aquí',
}: {
  hasCustomDomain?: boolean | undefined;
  what?: string;
}) {
  const branding = useTenantBranding();
  const known =
    hasCustomDomain ??
    (branding.data
      ? !!branding.data.customDomain && !!branding.data.customDomainVerifiedAt
      : undefined);
  if (known !== false) return null;
  return (
    <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/40">
      <Globe className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
      <p>
        Tu web no sale en Google sin dominio propio: tu dirección en TrasterOS solo redirige y no se
        indexa. {what} no tendrá datos de Google hasta que conectes tu dominio.{' '}
        <Link href="/settings/domain" className="font-medium underline">
          Conectar mi dominio
        </Link>
      </p>
    </div>
  );
}
