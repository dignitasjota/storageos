import { TenantAnalyticsProvider } from '../../s/[slug]/tenant-analytics';

import type { Metadata } from 'next';

import { AttributionRecorder } from '@/components/public/attribution-recorder';
import { TenantUnavailable } from '@/components/public/tenant-unavailable';
import { fetchTenantBrand } from '@/lib/tenant-brand';
import { tenantIconsMetadata } from '@/lib/tenant-favicon';

/** Favicon del tenant en todas las páginas de su web (si lo ha subido). */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return tenantIconsMetadata(slug);
}

export default async function TenantWebLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const brand = await fetchTenantBrand(slug);
  if (brand?.portalUnavailable) {
    return <TenantUnavailable brand={brand} kind="booking" />;
  }
  if (brand?.bookingPending) {
    return <TenantUnavailable brand={brand} kind="booking-pending" />;
  }
  return (
    <TenantAnalyticsProvider
      config={
        brand?.webAnalytics ? { ...brand.webAnalytics, customDomain: brand.customDomain } : null
      }
    >
      <AttributionRecorder slug={slug} attribution={brand?.webAnalytics?.attribution ?? true} />
      {children}
    </TenantAnalyticsProvider>
  );
}
