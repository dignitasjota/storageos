'use client';

import { NextIntlClientProvider } from 'next-intl';

import type { ComponentProps } from 'react';

/**
 * Proveedor de textos de las páginas públicas de TrasterOS. Módulo propio (no
 * el `NextIntlClientProvider` de next-intl tal cual, que también usa el layout
 * del panel) para que el manifiesto de estas páginas no les haga descargar el
 * JavaScript del panel. Ver `intl-client-providers.tsx`.
 */
export function PublicIntlClientProvider(props: ComponentProps<typeof NextIntlClientProvider>) {
  return <NextIntlClientProvider {...props} />;
}
