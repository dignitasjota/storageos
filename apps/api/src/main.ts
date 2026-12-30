// Sentry: debe ser el primer import (parchea http/express antes de cargarse).
import './instrument';

import 'reflect-metadata';

import { VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { tenantSubdomainOf } from '@storageos/shared';
import cookieParser from 'cookie-parser';
import { json, raw, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { cleanupOpenApiDoc } from 'nestjs-zod';

import { AppModule } from './app.module';
import { createCorsOrigin, createTenantHostCheck } from './common/cors-origin';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { bankFileJsonParser } from './common/http/bank-file-body';
import { importFileJsonParser } from './common/http/import-file-body';
import { recoveryReadOnlyGuard, RECOVERY_READ_ONLY_ENABLED } from './common/http/recovery-mode';
import { signatureJsonParser } from './common/http/signature-body';
import { configureTrustProxy } from './common/http/trust-proxy';
import { legacyRedirectHandler } from './common/middleware/legacy-redirect.middleware';
import { recoveryAccessBlockGuard } from './common/recovery/recovery-access-block';
import { installRecoveryFetchGuard, recoveryBlocksExternal } from './common/recovery/recovery-gate';
import { recoveryPublicWriteBlockGuard } from './common/recovery/recovery-public-write-block';
import { recoveryWebhookBlockGuard } from './common/recovery/recovery-webhook-block';
import { PrismaAdminService } from './modules/database/prisma-admin.service';

import type { Env } from './config/env.schema';
import type { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap() {
  // Modo recuperación (RECOVERY_WORKER_MODE o RECOVERY_READ_ONLY). La API no debe
  // consumir colas: si ENABLE_WORKERS_IN_API no está en false, se aborta (fallo
  // seguro, sin procesar nada). Con el modo activo, las salidas externas por
  // fetch quedan bloqueadas en este proceso también.
  if (recoveryBlocksExternal()) {
    if (process.env.ENABLE_WORKERS_IN_API !== 'false') {
      console.error(
        '[recovery] El modo recuperación exige ENABLE_WORKERS_IN_API=false en la API; no se arranca.',
      );
      process.exit(1);
    }
    installRecoveryFetchGuard();
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  // Usar nestjs-pino como logger global (config en LoggerModule del AppModule).
  app.useLogger(app.get(Logger));
  // SIGTERM/SIGINT cierran la app en orden (`onModuleDestroy`: navegadores de
  // PDF, colas, Prisma). Sin esto Nest no se entera de la señal y el proceso
  // seguía vivo hasta que Docker lo mataba a los 10 s.
  app.enableShutdownHooks();

  const config = app.get<ConfigService<Env, true>>(ConfigService);

  // IP real del cliente detrás de Nginx Proxy Manager (rate limit + auditoría).
  configureTrustProxy(app, config.get('TRUST_PROXY_HOPS', { infer: true }));

  app.use(helmet());
  // Modo recuperación del worker: los callbacks de pasarela se cortan antes de
  // leer el cuerpo (503 con Retry-After, sin registrar el evento).
  app.use(recoveryWebhookBlockGuard);
  // Modo recuperación: gateway de accesos, latido y GET de mantenimiento/versiones.
  app.use(recoveryAccessBlockGuard);
  app.use(recoveryPublicWriteBlockGuard);
  // Modo recuperación de solo lectura: las escrituras y los webhooks responden 503.
  if (RECOVERY_READ_ONLY_ENABLED) app.use(recoveryReadOnlyGuard);
  // Raw body para la verificacion de firma de webhooks Stripe.
  // DEBE ir antes de cualquier parser JSON; las demas rutas pasan a JSON
  // via el parser que aplica NestJS internamente.
  // Un correo entrante trae sus adjuntos dentro. Va envuelto porque, si Nest ve
  // un `jsonParser` ya puesto, no añade el suyo para el resto de rutas.
  const inboundJson = json({ limit: '30mb' });
  app.use('/webhooks/email-inbound', (req: Request, res: Response, next: NextFunction) =>
    inboundJson(req, res, next),
  );
  // Firmas dibujadas (contratos, anexos, mandatos SEPA): admiten un cuerpo mayor
  // que los 100 KB del resto; uno más grande da 413 con mensaje, no 500.
  app.use(signatureJsonParser());
  // Respuesta del banco a una remesa SEPA (pain.002): hasta 6 MB.
  app.use(bankFileJsonParser());
  // Ficheros de importación (CSV o Excel) y entradas de blog: hasta 8 MB.
  app.use(importFileJsonParser());
  app.use('/webhooks/stripe', raw({ type: 'application/json' }));
  app.use('/webhooks/stripe-connect', raw({ type: 'application/json' }));
  // GoCardless firma el raw body; la URL lleva el :tenantId.
  app.use('/webhooks/gocardless', raw({ type: 'application/json' }));
  app.use('/webhooks/email-events/resend', raw({ type: () => true }));
  // Redsys postea urlencoded (los tests, JSON): raw para ambos y el
  // controller parsea estricto (defensa en profundidad, auditoría 2026-07).
  app.use('/webhooks/redsys', raw({ type: () => true }));
  // WhatsApp inbound (Meta): raw para verificar la firma X-Hub-Signature-256.
  app.use('/webhooks/whatsapp', raw({ type: () => true }));
  // Gateway de accesos: firma el cuerpo tal cual y lo lee su guard.
  app.use('/v1/gateway', raw({ type: () => true, limit: '1mb' }));
  app.use(cookieParser());
  // CORS dinámico: orígenes fijos + dominios propios de tenant verificados
  // (white-label) + subdominios `<slug>.<plataforma>` de negocios que existen
  // (SEO web D4), resueltos con caché en memoria (TTL 5 min).
  const adminPrisma = app.get(PrismaAdminService);
  let platformHost: string | null = null;
  try {
    platformHost = new URL(config.get('WEB_BASE_URL', { infer: true })).host.toLowerCase();
  } catch {
    platformHost = null;
  }
  app.enableCors({
    origin: createCorsOrigin(
      config.get('ALLOWED_ORIGINS', { infer: true }),
      createTenantHostCheck({
        platformHost,
        subdomainOf: tenantSubdomainOf,
        isVerifiedCustomDomain: async (host) => {
          const t = await adminPrisma.tenant.findFirst({
            where: { customDomain: host, customDomainVerifiedAt: { not: null }, deletedAt: null },
            select: { id: true },
          });
          return t !== null;
        },
        tenantSlugExists: async (slug) => {
          const t = await adminPrisma.tenant.findFirst({
            where: { slug, deletedAt: null },
            select: { id: true },
          });
          return t !== null;
        },
      }),
    ),
    credentials: true,
  });

  // --- Legacy redirect ---
  // Captura rutas sin prefijo `/v1/` y responde 308 → `/v1/<path>`. Debe
  // ir ANTES de `enableVersioning` para interceptar antes de que el router
  // de NestJS devuelva 404 por no matchear el controller versionado.
  app.use(legacyRedirectHandler);

  // --- Versioning ---
  // Todas las rutas se sirven bajo `/v1/...`. La compatibilidad con clientes
  // legacy (sin prefijo) se mantiene via legacyRedirectHandler arriba.
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
    prefix: 'v',
  });

  app.useGlobalFilters(new HttpExceptionFilter());

  // --- OpenAPI / Swagger ---
  // Se monta en `development` siempre, y en cualquier entorno si
  // `OPENAPI_ENABLED=true`. En `test` NO se monta: el servidor e2e real corre
  // con NODE_ENV=test (para desactivar el throttler) y los tests no necesitan
  // la UI de docs.
  const nodeEnv = config.get('NODE_ENV', { infer: true });
  const openapiEnabled = config.get('OPENAPI_ENABLED', { infer: true });
  if (openapiEnabled || nodeEnv === 'development') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('TrasterOS API')
      .setDescription('SaaS multi-tenant para self-storage')
      .setVersion('1.0.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'jwt')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'sk_live_…',
          description: 'Clave de API del negocio (Configuración → Integraciones).',
        },
        'api_key',
      )
      .addCookieAuth('refresh_token', { type: 'apiKey', in: 'cookie' }, 'refresh')
      .addCookieAuth('super_admin_refresh', { type: 'apiKey', in: 'cookie' }, 'super_admin_refresh')
      .addTag('Auth', 'Autenticación tenant')
      .addTag('Users', 'Gestión de usuarios e invitaciones')
      .addTag('Admin', 'Super admin panel')
      .addTag('Billing', 'Facturación Verifactu')
      .addTag('Integraciones', 'API pública de lectura con clave de API (120 peticiones/min)')
      .build();

    // nestjs-zod 5: `cleanupOpenApiDoc` reemplaza al antiguo `patchNestJsSwagger`
    // (monkey-patch en boot). Procesa el documento ya generado para inyectar los
    // schemas Zod de los DTOs `createZodDto`, sin deep-imports a internals de
    // @nestjs/swagger.
    const document = cleanupOpenApiDoc(SwaggerModule.createDocument(app, swaggerConfig));
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  const port = config.get('PORT', { infer: true });
  await app.listen(port);
  // Log de arranque a traves de pino (ya configurado).
  app.get(Logger).log(`API listening on http://localhost:${port}`);
}

bootstrap().catch((err) => {
  // Si fallamos antes de tener logger configurado, vamos a stderr.

  console.error('Failed to start API', err);
  process.exit(1);
});
