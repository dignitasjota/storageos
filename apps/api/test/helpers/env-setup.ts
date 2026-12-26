import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

import { RELEASE_PUBLIC_KEY, RELEASE_TOKEN } from './gateway-release-key';

/**
 * Carga el `.env` de apps/api antes de instanciar el AppModule. Si los
 * tests se corren via `pnpm test:e2e`, el cwd es `apps/api` y este path
 * resuelve correctamente.
 *
 * IMPORTANTE: hacemos OVERRIDE explicito de las variables. `process.loadEnvFile`
 * no sobrescribe las que ya estan en `process.env`, y Prisma/turbo pueden
 * haber cargado antes el `.env` de `packages/database` que apunta a
 * `DATABASE_URL=storageos` (admin owner, bypass RLS). Si no forzamos el
 * override, los tests corren con el rol admin y la RLS queda desactivada
 * silenciosamente → fugas cross-tenant en los listados.
 */
const envPath = resolve(__dirname, '..', '..', '.env');
// `REDIS_DB` de la línea de comandos sí manda: separa la cola de un API de
// desarrollo que esté corriendo, que si no se lleva los jobs de los tests.
const shellRedisDb = process.env.REDIS_DB;
// También la base de datos, si se pasa en la línea de comandos
// (`DATABASE_URL=… DATABASE_ADMIN_URL=… pnpm test:e2e`): así una tanda puede
// usar una base propia sin tocar el `.env` (varias tandas a la vez comparten la
// local y `cleanupTestTenants` borra lo de las demás). Ojo: `DATABASE_URL` tiene
// que ser la del rol de la aplicación (`storageos_app`), no la del
// administrador, o la RLS no se aplica en los tests. Aquí nadie ha cargado aún
// el `.env` de `packages/database` (Prisma lo lee al importarse, después).
const shellDatabaseUrl = process.env.DATABASE_URL;
const shellDatabaseAdminUrl = process.env.DATABASE_ADMIN_URL;
if (existsSync(envPath)) {
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
if (shellRedisDb) process.env.REDIS_DB = shellRedisDb;
if (shellDatabaseUrl) process.env.DATABASE_URL = shellDatabaseUrl;
if (shellDatabaseAdminUrl) process.env.DATABASE_ADMIN_URL = shellDatabaseAdminUrl;

// Marcar como test para que ThrottlerModule aplique skipIf y el resto del
// codigo pueda comprobar `process.env.NODE_ENV === 'test'`.
process.env.NODE_ENV = 'test';

// Silencia el output de pino-pretty durante los e2e (los logs se pueden
// activar puntualmente con LOG_LEVEL=debug pnpm test:e2e).
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'fatal';
process.env.LOG_PRETTY = 'false';
// SEO Avanzado: la carga inicial de un dominio, con 20 días en vez de 16 meses
// (en los tests va simulada, pero son muchos días que escribir).
process.env.SEO_GSC_INITIAL_DAYS = process.env.SEO_GSC_INITIAL_DAYS || '20';
// Casi todos los e2e usan la web y la reserva sin dejar el negocio configurado.
process.env.E2E_SKIP_READINESS = 'true';
// Al conectar un dominio, SEO Avanzado lanza solo un rastreo y una medición: en los e2e, apagado
// (lo prueba un test unitario; los demás cuentan con los rastreos que lanzan ellos).
process.env.SEO_AUTO_START = 'off';

// Inbound de mensajes: secrets de test para los webhooks de WhatsApp/email
// (el ConfigModule tiene `cache: true`, así que deben estar antes de compilar).
process.env.WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'verify-token-e2e';
process.env.EMAIL_INBOUND_SECRET = process.env.EMAIL_INBOUND_SECRET || 'email-inbound-secret-e2e';
// Avisos de entrega de Brevo (token en la URL) y Resend (firma Svix).
process.env.EMAIL_WEBHOOK_TOKEN = process.env.EMAIL_WEBHOOK_TOKEN || 'email-webhook-token-e2e';
process.env.RESEND_WEBHOOK_SECRET =
  process.env.RESEND_WEBHOOK_SECRET ||
  `whsec_${Buffer.from('resend-webhook-e2e').toString('base64')}`;
// Cobro con tarjeta de los inquilinos por Stripe: en producción va desactivado
// por defecto; los e2e de pagos lo prueban activado (el caso desactivado lo
// cubre `tenant-card-payments.e2e-spec.ts` forzando el valor).
process.env.TENANT_CARD_PAYMENTS_ENABLED = process.env.TENANT_CARD_PAYMENTS_ENABLED || 'true';
// Versiones del gateway: token de la CI y clave pública fija de `gateway-release-key`.
process.env.GATEWAY_RELEASE_TOKEN = RELEASE_TOKEN;
process.env.GATEWAY_RELEASE_PUBLIC_KEY = RELEASE_PUBLIC_KEY;
// Mantenimiento a distancia: el concentrador va simulado en pruebas; falta la dirección
// pública del túnel y el secreto con el que el concentrador pide las sesiones.
process.env.GATEWAY_MAINTENANCE_ENDPOINT = 'vpn.test:51820';
process.env.INTERNAL_API_TOKEN =
  process.env.INTERNAL_API_TOKEN || 'e2e-internal-token-0123456789abcdef0123';

// Sin un secreto que no sea de ejemplo, los webhooks de Stripe responden 404.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_e2e_plataforma';
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_e2e_connect';
