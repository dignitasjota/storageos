import { getMessages } from 'next-intl/server';

import type { ReactNode } from 'react';

import { intlClientConfig } from '@/lib/i18n/intl-client-config';
import { PublicIntlClientProvider } from '@/lib/i18n/public-intl-client-provider';

/**
 * Textos de la plataforma (`messages/es.json`) para las páginas públicas de
 * TrasterOS. Igual que `GlobalIntlProvider`, pero con un proveedor de cliente
 * propio: así estas páginas no comparten módulo con el layout del panel y no
 * descargan su JavaScript (SEO rev. 2 M8).
 */
export async function PublicIntlProvider({ children }: { children: ReactNode }) {
  const [messages, config] = await Promise.all([getMessages(), intlClientConfig()]);
  return (
    <PublicIntlClientProvider {...config} messages={messages}>
      {children}
    </PublicIntlClientProvider>
  );
}
