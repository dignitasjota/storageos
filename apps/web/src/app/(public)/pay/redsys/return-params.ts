import { isRedsysReturnParam } from '@storageos/shared';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import type { Metadata } from 'next';

import { tenantIconsMetadata } from '@/lib/tenant-favicon';

export type RedsysReturnSearch = Record<string, string | string[] | undefined>;

export interface RedsysReturn {
  /** Negocio: el del dominio (propio o subdominio) manda sobre `?t=`. */
  slug: string | undefined;
  /** `m`: tarjeta o Bizum. */
  method: string | undefined;
  /** `c`: `booking` si es el primer pago de una contratación. */
  context: string | undefined;
  /** `r`: identificador de un solo uso de esta vuelta. */
  ref: string | undefined;
  locale: 'es' | 'en';
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Lee la vuelta del TPV de Redsys. Si el banco del negocio tiene activados los
 * «parámetros en las URLs», Redsys añade `Ds_SignatureVersion`,
 * `Ds_MerchantParameters` (importe, pedido, tarjeta enmascarada…) y
 * `Ds_Signature`: se redirige a la misma página sin ellos antes de pintar
 * nada, para que no lleguen a Google Analytics ni al historial.
 */
export async function readRedsysReturn(
  path: '/pay/redsys/ok' | '/pay/redsys/ko',
  searchParams: Promise<RedsysReturnSearch>,
): Promise<RedsysReturn> {
  const sp = await searchParams;
  if (Object.keys(sp).some(isRedsysReturnParam)) {
    const keep = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) {
      if (isRedsysReturnParam(k)) continue;
      const value = first(v);
      if (value !== undefined) keep.set(k, value);
    }
    const query = keep.toString();
    redirect(query ? `${path}?${query}` : path);
  }
  const domainSlug = (await headers()).get('x-storageos-tenant-slug');
  return {
    slug: domainSlug || first(sp.t),
    method: first(sp.m),
    context: first(sp.c),
    ref: first(sp.r),
    locale: first(sp.l) === 'en' ? 'en' : 'es',
  };
}

/** Título con el negocio (no el de TrasterOS), su favicon y sin indexar. */
export async function redsysReturnMetadata(
  slug: string | undefined,
  tenantName: string | undefined,
  title: string,
): Promise<Metadata> {
  const icons = slug ? await tenantIconsMetadata(slug) : {};
  return {
    ...icons,
    title: { absolute: tenantName ? `${title} · ${tenantName}` : title },
    description: null,
    robots: { index: false, follow: false },
  };
}

export const REDSYS_RETURN_TEXTS = {
  es: {
    okTitle: 'Pago recibido',
    okBody:
      'Gracias, tu pago se ha procesado correctamente. La factura se marcará como pagada en cuanto tu banco confirme la operación (normalmente al instante).',
    okWithPortal: ' Puedes verla en tu área de clientes.',
    okClose: ' Puedes cerrar esta ventana.',
    okBack: 'Volver a mis facturas',
    backToBooking: 'Volver a mi reserva',
    koTitle: 'Pago no completado',
    koBody:
      'El pago no se ha podido procesar o se ha cancelado. No se ha realizado ningún cargo. Vuelve a intentarlo o contacta con',
    koFallbackName: 'el local',
    koBack: 'Volver a intentarlo',
  },
  en: {
    okTitle: 'Payment received',
    okBody:
      'Thank you, your payment has been processed. The invoice will be marked as paid as soon as your bank confirms it (usually straight away).',
    okWithPortal: ' You can see it in your customer area.',
    okClose: ' You can close this window.',
    okBack: 'Back to my invoices',
    backToBooking: 'Back to my booking',
    koTitle: 'Payment not completed',
    koBody:
      'The payment could not be processed or was cancelled. You have not been charged. Try again or contact',
    koFallbackName: 'the facility',
    koBack: 'Try again',
  },
} as const;
