'use client';

import { NextIntlClientProvider } from 'next-intl';

import type { ComponentProps } from 'react';

/**
 * Proveedor de textos del layout raíz.
 *
 * Es un módulo propio a propósito: Next junta en el manifiesto de cada página
 * los de todos los layouts de primer nivel (los grupos `(app)` y `(public)`
 * no separan nada) y, si dos layouts usan el mismo componente de cliente, se
 * queda con los ficheros que pide uno de ellos. Con el `NextIntlClientProvider`
 * de next-intl compartido con el layout del panel, las páginas públicas de
 * trasteros.pro descargaban el JavaScript del panel (135 KB gzip, SEO rev. 2
 * M8). Cada layout usa su propio módulo y cada uno pide solo lo suyo.
 */
export function RootIntlClientProvider(props: ComponentProps<typeof NextIntlClientProvider>) {
  return <NextIntlClientProvider {...props} />;
}
