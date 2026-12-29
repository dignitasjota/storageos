// Sentry: debe ser el primer import (parchea http/express antes de cargarse).
import './instrument';

import 'reflect-metadata';

import { VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { tenantSubdomainOf } from '@storageos/shared';
import cookieParser from 'cookie-parser';
import { raw } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { cleanupOpenApiDoc } from 'nestjs-zod';

import { AppModule } from './app.module';
import { createCorsDelegate, createTenantHostCheck } from './common/cors-origin';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { bankFileJsonParser } from './common/http/bank-file-body';
import { cameraEventBodyParser } from './common/http/camera-event-body';
import { importFileJsonParser } from './common/http/import-file-body';
import { inboundEmailBodyParser } from './common/http/inbound-email-body';
import { signatureJsonParser } from './common/http/signature-body';
import { configureTrustProxy } from './common/http/trust-proxy';
import { assignRequestId } from './common/logging/request-context';
import { legacyRedirectHandler } from './common/middleware/legacy-redirect.middleware';
import { logOriginPolicy, resolveOriginPolicy } from './common/security/origin-policy';
import { CameraEventsService } from './modules/cameras/camera-events.service';
import { PrismaAdminService } from './modules/database/prisma-admin.service';
import { RedisThrottlerStorage } from './modules/security-events/redis-throttler-storage';

import type { Env } from './config/env.schema';
import type { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap() {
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

  // Lo primero: cada petición tiene su identificador (`X-Request-Id`).
  app.use(assignRequestId(config.get('INTERNAL_API_TOKEN', { infer: true })));
  app.use(helmet());
  // Raw body para la verificacion de firma de webhooks Stripe.
  // DEBE ir antes de cualquier parser JSON; las demas rutas pasan a JSON
  // via el parser que aplica NestJS internamente.
  // Correo entrante: el secreto se comprueba antes de leer el cuerpo (hasta
  // 30 MB). Va envuelto porque, si Nest ve un `jsonParser` ya puesto, no añade
  // el suyo para el resto de rutas.
  app.use(
    '/webhooks/email-inbound',
    inboundEmailBodyParser(
      config.get('EMAIL_INBOUND_SECRET', { infer: true }),
      app.get(RedisThrottlerStorage),
    ),
  );
  // Firmas dibujadas (contratos, anexos, mandatos SEPA): admiten un cuerpo mayor
  // que los 100 KB del resto; uno más grande da 413 con mensaje, no 500.
  app.use(signatureJsonParser());
  // Respuesta del banco a una remesa SEPA (pain.002): hasta 6 MB.
  app.use(bankFileJsonParser());
  // Ficheros de importación (CSV o Excel) y entradas de blog: hasta 8 MB.
  app.use(importFileJsonParser());
  // Cámaras y alarma: capturas grandes, solo con el token de un equipo activo.
  const cameraEvents = app.get(CameraEventsService);
  app.use(
    '/webhooks/cameras/events',
    cameraEventBodyParser((token) => cameraEvents.isKnownToken(token)),
  );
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
  // CORS dinámico: los orígenes del panel entran en todo el API; los dominios
  // propios verificados (white-label) y los subdominios `<slug>.<plataforma>` de
  // negocios que existen (SEO web D4), solo en las rutas públicas y del área de
  // clientes. Hosts resueltos con caché en memoria (TTL 5 min).
  const adminPrisma = app.get(PrismaAdminService);
  let platformHost: string | null = null;
  try {
    platformHost = new URL(config.get('WEB_BASE_URL', { infer: true })).host.toLowerCase();
  } catch {
    platformHost = null;
  }
  const originPolicy = resolveOriginPolicy(config);
  logOriginPolicy(originPolicy);
  app.enableCors(
    createCorsDelegate({
      panelOrigins: originPolicy.panelOrigins,
      protect: originPolicy.protect,
      isTenantHost: createTenantHostCheck({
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
    }),
  );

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
