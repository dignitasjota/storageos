import path from 'node:path';
import { fileURLToPath } from 'node:url';

import bundleAnalyzer from '@next/bundle-analyzer';
import createNextIntlPlugin from 'next-intl/plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const withNextIntl = createNextIntlPlugin('./src/lib/i18n/request.ts');
// `ANALYZE=true pnpm --filter web analyze` genera un reporte HTML del tamaño
// de cada chunk/ruta (abre solo en local, no afecta al build normal).
const withBundleAnalyzer = bundleAnalyzer({ enabled: process.env.ANALYZE === 'true' });

/**
 * Content Security Policy.
 *
 * Desde Fase 13A.4 corre en modo **enforcement** (`Content-Security-Policy`)
 * tras pasar la auditoria en Report-Only sin violaciones inesperadas. El
 * endpoint `/api/csp-report` se mantiene activo: si el navegador bloquea
 * algun recurso real en produccion, los reportes seguiran llegando y nos
 * permitiran reaccionar (ver docs/ARCHITECTURE.md).
 *
 * Excepcion: /widget/[slug] mantiene `frame-ancestors *` para permitir
 * el embebido en webs de terceros. Esa cabecera se aplica en
 * src/middleware.ts y nunca debe heredar este CSP estricto. Por eso el
 * matcher `source` de abajo excluye `/widget`.
 *
 * Directivas:
 * - default-src 'self': solo recursos propios por defecto.
 * - script-src 'self' + 'unsafe-inline': Next.js inyecta scripts inline
 *   (RSC payload, hydration) sin nonces por defecto. Migrar a nonces
 *   queda fuera de scope (requiere App Router + middleware con
 *   generacion dinamica). Stripe.js (js.stripe.com) queda preparado
 *   por si en el futuro se integra Stripe Elements en cliente.
 * - style-src 'self' + 'unsafe-inline': shadcn/ui + Radix inyectan
 *   `style=""` inline en componentes (popovers, tooltips, sidebar...).
 * - img-src 'self' data: blob: https:: data: cubre QR Verifactu
 *   embebido como data URL; blob: cubre previews locales de uploads;
 *   https: cubre signed URLs MinIO/S3 (host arbitrario configurado
 *   por env en cada despliegue).
 * - font-src 'self' data:: next/font (Geist) puede inlinear fonts
 *   como data URI.
 * - connect-src 'self' https:: 'self' cubre RSC y rutas internas;
 *   https: cubre el backend API (NEXT_PUBLIC_API_URL, otro origin) +
 *   PUT directos a signed URLs MinIO/S3 desde uploads.
 * - frame-src 'self' + Stripe: 'self' permite el preview del widget
 *   en /settings/widget (iframe same-origin). Stripe queda preparado.
 *   Google Maps / YouTube / Vimeo: mapa y vídeo de los locales.
 * - frame-ancestors 'none': bloquea que cualquiera nos embeba (anti
 *   clickjacking). El widget publico se sirve desde otra ruta y su
 *   CSP se inyecta en el middleware.
 * - form-action 'self' + Redsys: impide submits a dominios externos salvo
 *   el TPV de Redsys (pruebas en sis-t.redsys.es:25443, real en
 *   sis.redsys.es), al que se envía el formulario de pago firmado. Sin él,
 *   el navegador bloquea el envío en silencio y el botón «no hace nada».
 * - object-src 'none': no flash, no plugins.
 * - base-uri 'self': impide <base href> a otros origenes.
 * - report-uri /api/csp-report: endpoint propio para recopilar
 *   violaciones en stdout (Loki/Grafana en prod).
 */
const isDev = process.env.NODE_ENV !== 'production';

const cspDirectives = {
  'default-src': ["'self'"],
  // 'unsafe-eval' SOLO en dev (Next/HMR + react-konva ocasionalmente).
  // En prod queda fuera.
  'script-src': [
    "'self'",
    "'unsafe-inline'",
    ...(isDev ? ["'unsafe-eval'"] : []),
    'https://js.stripe.com',
    // Google Analytics 4 (web de TrasterOS y webs de los tenants que lo configuran).
    // También Google Tag Manager (dominio propio de los negocios); tagmanager.google.com,
    // solo para su modo de vista previa. Sin 'unsafe-eval': las variables de
    // JavaScript personalizado de un contenedor no funcionan, a propósito.
    'https://www.googletagmanager.com',
    'https://tagmanager.google.com',
  ],
  'style-src': [
    "'self'",
    "'unsafe-inline'",
    'https://www.googletagmanager.com',
    'https://tagmanager.google.com',
    'https://fonts.googleapis.com',
  ],
  'img-src': ["'self'", 'data:', 'blob:', 'https:'],
  // Audios y vídeos de WhatsApp (URL firmada de MinIO, host por despliegue).
  'media-src': ["'self'", 'blob:', 'https:'],
  'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
  // 'self' cubre RSC y rutas internas. https: cubre el backend API
  // (NEXT_PUBLIC_API_URL, otro origin) + PUT directos a signed URLs
  // MinIO/S3. En dev anadimos http: + ws: para HMR y backend local.
  'connect-src': ["'self'", 'https:', ...(isDev ? ['http:', 'ws:'] : [])],
  // Google Maps, YouTube y Vimeo: mapa y vídeo del local en las webs de los
  // tenants (`mapEmbedUrl`/`toEmbedVideoUrl`); sin ellos el navegador los bloquea.
  // youtube-nocookie: los vídeos de las entradas del blog (sin cookies hasta reproducir).
  'frame-src': [
    "'self'",
    'https://js.stripe.com',
    'https://hooks.stripe.com',
    'https://www.googletagmanager.com',
    'https://www.google.com',
    'https://www.youtube.com',
    'https://www.youtube-nocookie.com',
    'https://player.vimeo.com',
  ],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'", 'https://sis.redsys.es', 'https://sis-t.redsys.es:25443'],
  'base-uri': ["'self'"],
  'object-src': ["'none'"],
  'report-uri': ['/api/csp-report'],
};

const cspHeader = Object.entries(cspDirectives)
  .map(([k, v]) => `${k} ${v.join(' ')}`)
  .join('; ');

/** Configuración de `next/image` según `MINIO_PUBLIC_URL` (ver más abajo). */
function imagesConfig() {
  const raw = process.env.MINIO_PUBLIC_URL;
  if (!raw) return { unoptimized: true };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { unoptimized: true };
  }
  return {
    formats: ['image/avif', 'image/webp'],
    minimumCacheTTL: 60 * 60 * 24 * 7,
    remotePatterns: [
      {
        protocol: url.protocol.replace(':', ''),
        hostname: url.hostname,
        ...(url.port ? { port: url.port } : {}),
        pathname: '/**',
      },
    ],
  };
}

/**
 * Origen del almacenamiento público (`MINIO_PUBLIC_URL`), o '' si no se conoce
 * al construir. Lo usan los logos de las webs de los negocios: los subidos (en
 * ese origen) se optimizan con `next/image`; los pegados (cualquier dominio),
 * no (`src/lib/images/logo.ts`).
 */
function filesPublicOrigin() {
  const raw = process.env.MINIO_PUBLIC_URL;
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Sin `X-Powered-By: Next.js`: no hace falta anunciar con qué está hecho.
  poweredByHeader: false,
  // La barra final la quita el middleware (con un 308, como Next): así
  // `trasteros.pro/s/<slug>/` va en un solo salto a la web del negocio en vez
  // de dos (Next la quitaba antes de que el middleware viera la petición).
  skipTrailingSlashRedirect: true,
  transpilePackages: ['@storageos/ui'],
  // Bots que deben recibir `<title>`, descripción, robots y canónica en el
  // `<head>` (y no en el `<body>` con el resto del streaming). Es la lista de
  // serie de Next (`HTML_LIMITED_BOT_UA_RE`: `-Google`, `Google-…` —como
  // Google-Site-Verification, que exige la etiqueta en el `<head>`—, Lighthouse,
  // Yeti…) más Googlebot y GoogleOther, que no traía, y cualquier rastreador que
  // se anuncie como bot, crawler o spider (buscadores de IA, herramientas SEO).
  htmlLimitedBots:
    /Googlebot|GoogleOther|[\w-]+-Google|Google-[\w-]+|Chrome-Lighthouse|bot\b|crawler|spider|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight|ChatGPT-User|Perplexity|Screaming Frog|SISTRIX/i,
  // pnpm + Next dev (webpack): con `resolve.symlinks` por defecto (true),
  // webpack resuelve el symlink de los paquetes del workspace a su ruta
  // real (`packages/*`, FUERA de node_modules), por lo que el loader de
  // react-refresh —que excluye node_modules— sí les aplica el transform
  // de HMR e inyecta `import.meta.webpackHot.accept()` en el dist CJS de
  // `@storageos/shared` (`type: commonjs`), rompiendo el parse en `pnpm dev`
  // con "Cannot use 'import.meta' outside a module". Desactivar la
  // resolución de symlinks mantiene la ruta bajo node_modules → excluida del
  // HMR.
  //
  // ⚠️ SOLO en dev: en el build de producción `resolve.symlinks = false`
  // hace que el tracer del `output: 'standalone'` genere un symlink ROTO
  // para `apps/web/node_modules/next` (apunta a una ruta `.pnpm` que no se
  // copia con esa relativa), de modo que el server standalone crashea en
  // arranque con `Cannot find module 'next'` (502 en prod). CI no lo detecta
  // porque compila pero no arranca el server. Por eso lo gateamos a dev.
  webpack: (config, { dev }) => {
    if (dev) config.resolve.symlinks = false;
    return config;
  },
  // Output `standalone` empaqueta el servidor Next con sus dependencias
  // minimas en `.next/standalone`, lo que permite imagenes Docker mucho
  // mas pequenas (solo copiamos esa carpeta + .next/static + public).
  // Ver apps/web/Dockerfile y docs/DEPLOYMENT.md.
  output: 'standalone',
  // Fotos de locales, blog y landings: vienen del almacenamiento público
  // (MinIO), cuyo dominio (`MINIO_PUBLIC_URL`) cambia por despliegue. Si se
  // conoce al construir (argumento de build del Dockerfile), `next/image` las
  // sirve redimensionadas a cada pantalla y en AVIF/WebP; si no, se sirven tal
  // cual. Los logos subidos también se optimizan; los pegados (pueden estar en
  // cualquier dominio) van sin optimizar (`logoImageProps`).
  images: imagesConfig(),
  // Una sola clave `env` (había dos y la segunda pisaba a la primera).
  env: { STORAGEOS_FILES_ORIGIN: filesPublicOrigin() },
  // En el build de Docker el root del monorepo esta dos niveles arriba
  // de apps/web; lo declaramos explicitamente para que el tracer de
  // archivos del standalone funcione correctamente con pnpm workspaces.
  outputFileTracingRoot: path.join(__dirname, '../../'),
  async headers() {
    return [
      {
        // El widget publico DEBE poder embeberse en cualquier origen.
        // La cabecera CSP definitiva la inyecta src/middleware.ts (con
        // `frame-ancestors *`), aqui solo dejamos X-Frame-Options
        // permisivo. NO aplicamos el CSP estricto a esta ruta.
        source: '/widget/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'ALLOWALL' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // El valor por defecto de los navegadores, dicho de forma explícita.
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
      // Idioma de la versión inglesa de la web de un negocio (SEO web D6): una
      // señal del servidor además del `<html lang>` que corrige la página (el
      // layout raíz no puede leer la petición sin volver dinámicas las páginas
      // estáticas). En su dominio propio (`/l/en…`) y en la plataforma. Menos
      // el blog: sus entradas están en español (canónica a la española).
      ...[
        '/l/en',
        '/l/en/:path((?!blog(?:/|$)).*)',
        '/s/:slug/l/en',
        '/s/:slug/l/en/:path((?!blog(?:/|$)).*)',
      ].map((source) => ({
        source,
        headers: [{ key: 'Content-Language', value: 'en-GB' }],
      })),
      {
        // Todo el resto del panel. Excluimos /widget, /api/csp-report
        // (este ultimo no necesita las cabeceras y evitamos posibles
        // bucles si el report-uri redirige) y /tenant-site (proxy de la
        // web EXTERNA del tenant — es contenido suyo, no de la plataforma;
        // nuestro CSP no debe restringir lo que su web referencia).
        source: '/((?!widget|api/csp-report|tenant-site).*)',
        headers: [
          // Fase 13A.4: enforcement activo (`Content-Security-Policy`).
          // El endpoint `/api/csp-report` sigue recibiendo violaciones
          // reales gracias a la directiva `report-uri`.
          { key: 'Content-Security-Policy', value: cspHeader },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default withBundleAnalyzer(withNextIntl(nextConfig));
