import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import { headers } from 'next/headers';
import { getLocale } from 'next-intl/server';

import { Providers } from './providers';

import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import { StagingBadge } from '@/components/staging-badge';
import { IS_STAGING } from '@/lib/app-env';
import { intlClientConfig } from '@/lib/i18n/intl-client-config';
import { RootIntlClientProvider } from '@/lib/i18n/intl-client-providers';
import { SITE_URL } from '@/lib/marketing/site';

import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'TrasterOS — Software de gestión para self-storage y trasteros',
    template: '%s · TrasterOS',
  },
  description:
    'Software todo-en-uno para self-storage: inquilinos, contratos, facturación Veri*Factu, cobros por SEPA, tarjeta y Bizum, control de accesos, CRM y analítica. En español y multi-local.',
  // Sin `applicationName`, `authors`, `creator` ni `publisher`: los pone el
  // layout de las páginas de TrasterOS. Aquí los heredaban también las webs de
  // los negocios, que no son de TrasterOS (SEO rev. 2).
  formatDetection: { telephone: false, email: false, address: false },
  robots: IS_STAGING
    ? { index: false, follow: false }
    : {
        index: true,
        follow: true,
        googleBot: {
          index: true,
          follow: true,
          'max-image-preview': 'large',
          'max-snippet': -1,
          'max-video-preview': -1,
        },
      },
  openGraph: {
    type: 'website',
    siteName: 'TrasterOS',
    locale: 'es_ES',
    url: SITE_URL,
    title: 'TrasterOS — Software de gestión para self-storage y trasteros',
    description:
      'Software todo-en-uno para self-storage: inventario, contratos, facturación Veri*Factu, cobros, control de accesos, CRM y analítica. En español y multi-local.',
  },
  // Solo el formato de la tarjeta. Con título y texto aquí, una página que no
  // declarase `twitter` (p. ej. las de ciudad de los negocios) salía en X con
  // los de TrasterOS; sin ellos, Next los toma del Open Graph de cada página.
  twitter: { card: 'summary_large_image' },
  icons: {
    icon: [
      { url: '/favicon.png', type: 'image/png', sizes: '48x48' },
      { url: '/icon.svg', type: 'image/svg+xml' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180' }],
  },
};

// `viewport-fit=cover` es imprescindible para que iOS rellene las safe-areas
// (`env(safe-area-inset-*)`) en modo standalone (PWA con notch/home indicator).
// themeColor con variantes light/dark para la barra de estado del navegador.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#0f172a' },
  ],
};

/**
 * Versión inglesa de la web de un negocio (`/l/en/…`, también en su dominio
 * propio o subdominio y en la reserva): el `<html lang>` va en inglés desde el
 * servidor. Antes salía `es-ES` y lo corregía un script en el navegador. Leer la
 * petición aquí no cambia nada: casi todas las páginas ya son dinámicas (el
 * layout público y el panel la leen).
 */
const ENGLISH_PATH = /(^|\/)l\/en(\/|$)/;

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [locale, intl, h] = await Promise.all([getLocale(), intlClientConfig(), headers()]);
  const lang = ENGLISH_PATH.test(h.get('x-storageos-pathname') ?? '') ? 'en-GB' : locale;

  return (
    <html
      lang={lang}
      suppressHydrationWarning
      className={`${GeistSans.variable} ${GeistMono.variable}`}
    >
      <body className="min-h-screen bg-background font-sans antialiased">
        {/*
          Sin los textos de la plataforma: los pone cada sección que los usa
          (`GlobalIntlProvider`), así no viajan en el HTML de las webs de los
          negocios, que llevan su propio catálogo (SEO web M5).
        */}
        <RootIntlClientProvider {...intl}>
          <Providers>{children}</Providers>
          {IS_STAGING ? <StagingBadge /> : null}
        </RootIntlClientProvider>
      </body>
    </html>
  );
}
