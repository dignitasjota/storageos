'use client';

import { type PublicWebAnalyticsDto } from '@storageos/shared';
import { createContext, type ReactNode, useContext } from 'react';

export interface TenantAnalyticsConfig extends PublicWebAnalyticsDto {
  /** Dominio propio activo: GTM solo se carga en él. */
  customDomain: string | null;
}

const DEFAULT: TenantAnalyticsConfig = {
  gtmContainerId: null,
  ga4ViaGtm: false,
  googleAdsId: null,
  ecommerce: true,
  attribution: true,
  customDomain: null,
};

const Context = createContext<TenantAnalyticsConfig>(DEFAULT);

/**
 * Cómo mide este negocio, para toda su web y su reserva. La firma y la vuelta
 * del pago quedan fuera a propósito: ahí no se carga Google Tag Manager (sus
 * direcciones llevan enlaces secretos) y GA4 va directo.
 */
export function TenantAnalyticsProvider({
  config,
  children,
}: {
  config: TenantAnalyticsConfig | null;
  children: ReactNode;
}) {
  return <Context.Provider value={config ?? DEFAULT}>{children}</Context.Provider>;
}

export function useTenantAnalyticsConfig(): TenantAnalyticsConfig {
  return useContext(Context);
}
