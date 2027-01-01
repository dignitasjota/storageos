import { XCircle } from 'lucide-react';

import {
  readRedsysReturn,
  REDSYS_RETURN_TEXTS,
  redsysReturnMetadata,
  type RedsysReturnSearch,
} from '../return-params';

import type { Metadata } from 'next';

import { PortalReturnLink } from '@/components/public/portal-return-link';
import { TenantMiniChrome } from '@/components/public/tenant-mini-chrome';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { fetchTenantBrand } from '@/lib/tenant-brand';

type Props = { searchParams: Promise<RedsysReturnSearch> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const ret = await readRedsysReturn('/pay/redsys/ko', searchParams);
  const brand = await fetchTenantBrand(ret.slug);
  return redsysReturnMetadata(ret.slug, brand?.tenantName, REDSYS_RETURN_TEXTS[ret.locale].koTitle);
}

export default async function RedsysKoPage({ searchParams }: Props) {
  const ret = await readRedsysReturn('/pay/redsys/ko', searchParams);
  const brand = await fetchTenantBrand(ret.slug);
  const t = REDSYS_RETURN_TEXTS[ret.locale];
  return (
    <TenantMiniChrome brand={brand}>
      <div className="flex flex-1 items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <XCircle className="size-5 text-destructive" /> {t.koTitle}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {t.koBody} {brand ? brand.tenantName : t.koFallbackName}.
            {brand && (
              <PortalReturnLink
                tenantSlug={brand.tenantSlug}
                bookingLabel={t.backToBooking}
                className="mt-5 inline-flex h-10 w-full items-center justify-center rounded-md px-4 text-sm font-medium text-white"
                style={{ backgroundColor: brand.brandColor ?? '#2563EB' }}
              >
                {t.koBack}
              </PortalReturnLink>
            )}
          </CardContent>
        </Card>
      </div>
    </TenantMiniChrome>
  );
}
