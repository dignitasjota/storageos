// Primero: con RECOVERY_MODE no sale nada, tampoco hacia Sentry.
import './common/recovery/install';

import * as Sentry from '@sentry/nestjs';

import { scrubBreadcrumbData, scrubSentryEvent } from './common/logging/sentry-scrub';

/**
 * Inicializacion de Sentry. DEBE importarse como PRIMERA linea de `main.ts`
 * para que la instrumentacion automatica (http, express, prisma via
 * OpenTelemetry) parchee los modulos antes de que nadie los cargue.
 *
 * Lee `process.env` directamente (no `ConfigService`) porque corre antes de
 * que exista el contexto de NestJS. Sin `SENTRY_DSN` es un no-op total:
 * dev/test no necesitan cuenta de Sentry y `captureException` sin init no
 * lanza.
 */
const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? 'development',
    // Solo errores por defecto; subir via env si queremos tracing APM.
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0'),
    // El cuerpo de las peticiones no se adjunta nunca (IBAN, firmas, claves de
    // Redsys, contraseñas); `beforeSend` lo vuelve a quitar por si acaso.
    integrations: [Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' })],
    // Las peticiones salientes (Google, Meta, Redsys…) dejan su dirección en las
    // migas: con la query saneada no viaja ningún token.
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumbData(breadcrumb),
    // Dirección, query y cabeceras saneadas como en los logs; sin cuerpo ni
    // cookies; campos con nombre de secreto tapados en `extra` y `contexts`.
    beforeSend: (event) => scrubSentryEvent(event),
  });
}
