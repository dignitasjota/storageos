import { CheckCircle2 } from 'lucide-react';
import { NextIntlClientProvider } from 'next-intl';

import { RedsysPaidTracker } from './redsys-paid-tracker';

import { getPublicWebMessages, intlLocaleFor } from '@/app/(public)/s/[slug]/i18n/messages';
import { PortalReturnLink } from '@/components/public/portal-return-link';
import { TenantMiniChrome } from '@/components/public/tenant-mini-chrome';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { fetchTenantBrand } from '@/lib/tenant-brand';

export default async function RedsysOkPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; m?: string }>;
}) {
  const { t, m } = await searchParams;
  const brand = await fetchTenantBrand(t);
  // Con GA4 del negocio, se mide el pago completado (aviso de cookies incluido).
  const messages = brand?.googleAnalyticsId ? await getPublicWebMessages('es') : null;
  return (
    <TenantMiniChrome brand={brand}>
      {brand && messages && (
        <NextIntlClientProvider locale={intlLocaleFor('es')} messages={messages}>
          <RedsysPaidTracker
            tenantSlug={brand.tenantSlug}
            customDomain={brand.customDomain}
            measurementId={brand.googleAnalyticsId}
            method={m}
          />
        </NextIntlClientProvider>
      )}
      <div className="flex flex-1 items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-green-600" /> Pago recibido
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            Gracias, tu pago se ha procesado correctamente. La factura se marcará como pagada en
            cuanto tu banco confirme la operación (normalmente al instante).
            {brand ? ' Puedes verla en tu área de clientes.' : ' Puedes cerrar esta ventana.'}
            {brand && (
              <PortalReturnLink
                tenantSlug={brand.tenantSlug}
                className="mt-5 inline-flex h-10 w-full items-center justify-center rounded-md px-4 text-sm font-medium text-white"
                style={{ backgroundColor: brand.brandColor ?? '#2563EB' }}
              >
                Volver a mis facturas
              </PortalReturnLink>
            )}
          </CardContent>
        </Card>
      </div>
    </TenantMiniChrome>
  );
}
