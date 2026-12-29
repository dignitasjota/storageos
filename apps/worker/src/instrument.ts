// Primero: con RECOVERY_MODE no sale nada, tampoco hacia Sentry.
import '../../api/src/common/recovery/install';

import * as Sentry from '@sentry/nestjs';

import { scrubBreadcrumbData, scrubSentryEvent } from '../../api/src/common/logging/sentry-scrub';

/**
 * Inicializacion de Sentry para el worker. Misma logica que
 * `apps/api/src/instrument.ts`: lee `process.env` directamente y sin
 * `SENTRY_DSN` es un no-op total. Las default integrations capturan
 * unhandled rejections / uncaught exceptions, que es donde mueren los
 * errores de los processors BullMQ que escapan a sus try/catch.
 */
const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? 'development',
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0'),
    // El worker es quien llama cada día a Google y Meta: sus direcciones
    // quedan en las migas, sin los tokens.
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumbData(breadcrumb),
    // Mismo saneado que el API: sin cuerpo de petición ni cookies y con los
    // campos de nombre sensible tapados (los datos de un trabajo pueden llevar
    // un IBAN o una firma).
    beforeSend: (event) => scrubSentryEvent(event),
  });
}
