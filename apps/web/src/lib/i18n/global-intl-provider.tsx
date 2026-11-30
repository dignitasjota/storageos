import { NextIntlClientProvider } from 'next-intl';
import { getMessages } from 'next-intl/server';

import type { ReactNode } from 'react';

import { formats } from '@/lib/i18n/formats';

/**
 * Textos de la plataforma (`messages/es.json`) para los componentes cliente
 * del panel, el panel admin, el widget y las páginas públicas de TrasterOS.
 *
 * Antes iban en el layout raíz y viajaban en el HTML de TODAS las páginas,
 * también en las webs de los negocios, que no los usan: llevan su propio
 * catálogo (`s/[slug]/i18n`). Ahora cada sección que los necesita los pone
 * con este proveedor y las webs de los negocios no los cargan (SEO web M5).
 */
export async function GlobalIntlProvider({ children }: { children: ReactNode }) {
  const messages = await getMessages();
  return (
    <NextIntlClientProvider messages={messages} formats={formats}>
      {children}
    </NextIntlClientProvider>
  );
}
