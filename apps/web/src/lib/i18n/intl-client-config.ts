import { getLocale, getNow, getTimeZone } from 'next-intl/server';

import { formats } from '@/lib/i18n/formats';

/**
 * Lo que necesita un `NextIntlClientProvider` de cliente (el de servidor de
 * next-intl lo calcula solo; nuestros proveedores propios, no): idioma, hora,
 * zona horaria y formatos con nombre.
 */
export async function intlClientConfig() {
  const [locale, now, timeZone] = await Promise.all([getLocale(), getNow(), getTimeZone()]);
  return { locale, now, timeZone, formats };
}
