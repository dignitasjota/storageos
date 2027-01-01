import { CheckCircle2 } from 'lucide-react';
import { NextIntlClientProvider } from 'next-intl';

import {
  readRedsysReturn,
  REDSYS_RETURN_TEXTS,
  redsysReturnMetadata,
  type RedsysReturnSearch,
} from '../return-params';

import { RedsysPaidTracker } from './redsys-paid-tracker';

import type { Metadata } from 'next';

import { getPublicWebMessages, intlLocaleFor } from '@/app/(public)/s/[slug]/i18n/messages';
import { PortalReturnLink } from '@/components/public/portal-return-link';
import { TenantMiniChrome } from '@/components/public/tenant-mini-chrome';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { fetchTenantBrand } from '@/lib/tenant-brand';

type Props = { searchParams: Promise<RedsysReturnSearch> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const ret = await readRedsysReturn('/pay/redsys/ok', searchParams);
  const brand = await fetchTenantBrand(ret.slug);
  return redsysReturnMetadata(ret.slug, brand?.tenantName, REDSYS_RETURN_TEXTS[ret.locale].okTitle);
}

export default async function RedsysOkPage({ searchParams }: Props) {
  const ret = await readRedsysReturn('/pay/redsys/ok', searchParams);
  const brand = await fetchTenantBrand(ret.slug);
  const t = REDSYS_RETURN_TEXTS[ret.locale];
  // Con GA4 del negocio, se mide el pago completado (aviso de cookies incluido).
  const messages = brand?.googleAnalyticsId ? await getPublicWebMessages(ret.locale) : null;
  return (
    <TenantMiniChrome brand={brand}>
      {brand && messages && (
        <NextIntlClientProvider locale={intlLocaleFor(ret.locale)} messages={messages}>
          <RedsysPaidTracker
            tenantSlug={brand.tenantSlug}
            customDomain={brand.customDomain}
            measurementId={brand.googleAnalyticsId}
            method={ret.method}
            context={ret.context}
            returnRef={ret.ref}
            serverConversion={brand.serverConversion === true}
          />
        </NextIntlClientProvider>
      )}
      <div className="flex flex-1 items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-green-600" /> {t.okTitle}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {t.okBody}
            {brand ? t.okWithPortal : t.okClose}
            {brand && (
              <PortalReturnLink
                paid
                tenantSlug={brand.tenantSlug}
                bookingLabel={t.backToBooking}
                className="mt-5 inline-flex h-10 w-full items-center justify-center rounded-md px-4 text-sm font-medium text-white"
                style={{ backgroundColor: brand.brandColor ?? '#2563EB' }}
              >
                {t.okBack}
              </PortalReturnLink>
            )}
          </CardContent>
        </Card>
      </div>
    </TenantMiniChrome>
  );
}
