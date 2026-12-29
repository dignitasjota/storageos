import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Inventario de las salidas al exterior del API y del worker (modo recuperación,
 * `RECOVERY_MODE`).
 *
 * Todo lo que va por TCP lo corta `egress-guard.ts`. Esta prueba falla cuando
 * aparece una salida nueva para que alguien compruebe que el freno la cubre y,
 * si tiene efectos que se apunten antes de conectar (un cobro, un fichero para
 * el banco, un formulario que envía el navegador), añada `assertNotRecovering()`.
 */
const ROOT = resolve(__dirname, '../../../../../..');
const SOURCES = ['apps/api/src', 'apps/worker/src'];

/** Fichero → a dónde sale. Todos por TCP salvo lo que se diga. */
const OUTBOUND_FILES: Record<string, string> = {
  'common/google/google-service-account.ts': 'Google',
  'common/filters/http-exception.filter.ts': 'Sentry',
  'common/security/safe-http-post.ts': 'URL configuradas por los negocios',
  'instrument.ts': 'Sentry',
  'modules/accounting/holded.client.ts': 'Holded',
  'modules/access/gateway/gateway-maintenance-hub.ts': 'concentrador WireGuard',
  'modules/access/providers/http-lock.provider.ts': 'cerraduras HTTP',
  'modules/access/providers/mqtt-lock.provider.ts': 'cerraduras MQTT',
  'modules/admin/admin-subdomains.service.ts': 'comprobación de subdominios',
  'modules/admin/chat-alerts.service.ts': 'Telegram y Slack',
  'modules/admin/custom-domain-probe.ts': 'comprobación de dominios',
  'modules/admin/email-watch.service.ts': 'Resend',
  'modules/ai/anthropic-ai-provider.ts': 'Anthropic',
  'modules/ai/anthropic-models.ts': 'Anthropic',
  'modules/billing-saas/billing-saas.service.ts': 'Stripe',
  'modules/billing-saas/platform-invoices.service.ts': 'Stripe',
  'modules/billing-saas/platform-redsys/platform-redsys.service.ts': 'Redsys',
  'modules/billing-saas/saas-addons.service.ts': 'Stripe',
  'modules/billing/aeat-client/real-aeat.client.ts': 'AEAT',
  'modules/billing/invoice-pdf.service.ts': 'almacén S3',
  'modules/communications/providers/meta-waba.provider.ts': 'WhatsApp',
  'modules/contracts/contract-pdf.service.ts': 'almacén S3',
  'modules/email-domains/brevo-domains.client.ts': 'Brevo',
  'modules/email/brevo-blocked-contacts.client.ts': 'Brevo',
  'modules/email/providers/brevo.provider.ts': 'Brevo',
  'modules/email/providers/resend.provider.ts': 'Resend',
  'modules/email/providers/smtp.provider.ts': 'SMTP',
  'modules/email/sender-domain-status.service.ts': 'Resend',
  'modules/files/files.service.ts': 'almacén S3',
  'modules/ga4-measurement/ga4-mp.client.ts': 'Google Analytics',
  'modules/integrations/webhooks.processor.ts': 'webhooks de los negocios',
  'modules/marketing/ad-platforms/google-ads.client.ts': 'Google Ads',
  'modules/marketing/ad-platforms/meta-ads.client.ts': 'Meta Ads',
  'modules/marketing/social/meta-graph.client.ts': 'Meta',
  'modules/payments/gocardless/gocardless-client.ts': 'GoCardless',
  'modules/payments/redsys/redsys-charge.service.ts': 'Redsys',
  'modules/payments/stripe-connect/stripe-connect.client.ts': 'Stripe',
  'modules/payments/stripe.gateway.ts': 'Stripe',
  'modules/platform/revalidate-web.interceptor.ts': 'web propia',
  'modules/push/push.service.ts': 'Web Push',
  'modules/reports/reports.service.ts': 'almacén S3',
  'modules/security-events/rate-limit-redis.ts': 'Redis propio',
  'modules/seo-advanced/crawler/seo-crawl-fetcher.ts': 'webs rastreadas',
  'modules/seo-advanced/sistrix/sistrix-api.client.ts': 'SISTRIX',
  'modules/seo-advanced/sistrix/sistrix-mcp.gateway.ts': 'SISTRIX',
  'modules/seo-advanced/technical/pagespeed.client.ts': 'PageSpeed',
  'modules/telegram/telegram.client.ts': 'Telegram',
  'modules/users/custom-domain-check.service.ts': 'comprobación de dominios',
  'modules/users/tenant-settings.service.ts': 'web propia',
  'modules/whatsapp-business/whatsapp-ai.client.ts': 'IA de WhatsApp',
  'modules/whatsapp-business/whatsapp-cloud.client.ts': 'WhatsApp',
  // Consultas DNS (UDP, no pasan por el cortafuegos): solo leen.
  'common/security/safe-outbound-url.ts': 'DNS (solo lectura)',
  'modules/email-domains/domain-ownership.checker.ts': 'DNS (solo lectura)',
  // Hilo vigilante del worker: no usa la red.
  'worker:watchdog.ts': 'sin red',
  'worker:instrument.ts': 'Sentry',
  'worker:healthcheck.ts': 'Redis propio',
};

const NETWORK_IMPORT =
  /(?:from\s+|import\(\s*|require\(\s*)'(?:node:)?(?:http|https|http2|net|tls|dgram|dns|dns\/promises|child_process|cluster|worker_threads|nodemailer|stripe|web-push|mqtt|resend|ioredis|axios|got|undici|node-fetch|ws|@aws-sdk\/client-[^']+|@sentry\/[^']+|@anthropic-ai\/[^']+|@modelcontextprotocol\/sdk\/client[^']*)'/;
/** `fetch(` global (no el método de otro objeto) o las llamadas a URL configurables. */
const FETCH_CALL = /(?<![.\w])(?<!async )fetch\(|typeof fetch\b|\bsafe(?:PostJson|Request)\(/;
/** Lo que el cortafuegos no cubre. */
const UNCOVERED =
  /(?:from\s+|require\(\s*)'(?:node:)?(?:dgram|child_process|cluster|worker_threads)'/;
/** Utilidades puras de `node:net` (validar una IP): no abren nada. */
const ONLY_HELPERS =
  /import\s+\{\s*(?:BlockList|isIP|isIPv4|isIPv6)(?:,\s*(?:BlockList|isIP|isIPv4|isIPv6))*\s*\}\s+from\s+'node:net';/g;

/** Paquetes que hablan con la red; un paquete nuevo hay que clasificarlo aquí. */
const NETWORK_PACKAGES = [
  '@aws-sdk/client-s3',
  '@aws-sdk/s3-presigned-post',
  '@aws-sdk/s3-request-presigner',
  '@modelcontextprotocol/sdk',
  '@nestjs/bullmq',
  '@sentry/nestjs',
  'bullmq',
  'ioredis',
  'mqtt',
  'nodemailer',
  // Chrome (subproceso): solo genera PDF a partir de nuestro HTML.
  'puppeteer',
  'stripe',
  'web-push',
];
const LOCAL_PACKAGES = [
  '@nestjs/common',
  '@nestjs/config',
  '@nestjs/core',
  '@nestjs/event-emitter',
  '@nestjs/jwt',
  '@nestjs/passport',
  '@nestjs/platform-express',
  '@nestjs/schedule',
  '@nestjs/swagger',
  '@nestjs/throttler',
  '@node-rs/argon2',
  '@react-email/components',
  '@react-email/render',
  '@simplewebauthn/server',
  '@storageos/database',
  '@storageos/shared',
  'cookie-parser',
  'exceljs',
  'express',
  'handlebars',
  'helmet',
  'jszip',
  'multer',
  'nestjs-pino',
  'nestjs-zod',
  'node-forge',
  'otpauth',
  'papaparse',
  'passport',
  'passport-jwt',
  'pino-http',
  'pino-pretty',
  'prisma',
  'qrcode',
  'react',
  'reflect-metadata',
  'rxjs',
  'swagger-ui-express',
  'zod',
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return /\.tsx?$/.test(name) && !/\.(spec|test)\.tsx?$/.test(name) ? [path] : [];
  });
}

const code = (path: string): string =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^import type .*$/gm, '')
    .replace(ONLY_HELPERS, '');

const all = SOURCES.flatMap((source) =>
  files(join(ROOT, source)).map((path) => ({
    key:
      (source.startsWith('apps/worker') ? 'worker:' : '') +
      relative(join(ROOT, source), path).replaceAll('\\', '/'),
    code: code(path),
  })),
).filter((f) => !f.key.startsWith('common/recovery/'));

describe('inventario de salidas al exterior', () => {
  it('no hay ninguna salida sin apuntar (ni apuntada que ya no exista)', () => {
    const found = all
      .filter((f) => NETWORK_IMPORT.test(f.code) || FETCH_CALL.test(f.code))
      .map((f) => f.key)
      .sort();
    expect(found).toEqual(Object.keys(OUTBOUND_FILES).sort());
  });

  it('nada usa UDP, subprocesos ni hilos, que el cortafuegos no cubre', () => {
    const found = all.filter((f) => UNCOVERED.test(f.code)).map((f) => f.key);
    expect(found).toEqual(['worker:watchdog.ts']);
  });

  it('toda dependencia del API y del worker está clasificada', () => {
    const known = new Set([...NETWORK_PACKAGES, ...LOCAL_PACKAGES]);
    const unknown = ['apps/api', 'apps/worker'].flatMap((app) => {
      const pkg = JSON.parse(readFileSync(join(ROOT, app, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>;
      };
      return Object.keys(pkg.dependencies).filter((name) => !known.has(name));
    });
    expect(unknown).toEqual([]);
  });

  it('cobros del navegador y ficheros para el banco se frenan antes de prepararse', () => {
    // El cortafuegos no ve estas salidas: las hace el navegador o una persona.
    const prepares = all.filter((f) => /DS_MERCHANT_AMOUNT:|buildPain008\(/.test(f.code));
    const unguarded = prepares
      .filter((f) => !f.code.includes('assertNotRecovering()'))
      .map((f) => f.key)
      .sort();
    expect(unguarded).toEqual([
      // Datos inventados de la demo: nada va al banco.
      'modules/admin/sales/sales-demo-banking.ts',
      // Rehace el fichero de una remesa ya creada (solo descarga).
      'modules/billing-saas/platform-sepa/platform-sepa-debits.service.ts',
      // El cargo lo envía el servidor (lo corta el cortafuegos) y entra por `chargeInvoice`.
      'modules/payments/redsys/redsys-charge.service.ts',
      // El generador del XML; quien crea la remesa lo frena.
      'modules/sepa/sepa-pain008.ts',
    ]);
  });

  it('el API y el worker instalan el freno antes que nada', () => {
    for (const app of ['apps/api/src', 'apps/worker/src']) {
      const instrument = readFileSync(join(ROOT, app, 'instrument.ts'), 'utf8');
      const first = instrument.split('\n').find((line) => line.startsWith('import'));
      expect(first).toContain('common/recovery/install');
      const main = readFileSync(join(ROOT, app, 'main.ts'), 'utf8');
      const imports = main.split('\n').filter((line) => line.startsWith('import'));
      expect(imports[0]).toBe("import './instrument';");
    }
  });
});
