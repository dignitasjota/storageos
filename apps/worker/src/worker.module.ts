import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { LoggerModule } from 'nestjs-pino';

import { AsyncContextModule } from '../../api/src/common/async-context/async-context.module';
import { CryptoModule } from '../../api/src/common/crypto/crypto.module';
import { logContext } from '../../api/src/common/logging/request-context';
import { AppConfigModule } from '../../api/src/config/env.config';
import { AccessModule } from '../../api/src/modules/access/access.module';
import { PlatformLeadsCoreModule } from '../../api/src/modules/admin/leads/core/platform-leads-core.module';
import { MrrModule } from '../../api/src/modules/admin/mrr.module';
import { TenantHealthModule } from '../../api/src/modules/admin/tenant-health.module';
import { UsageModule } from '../../api/src/modules/admin/usage.module';
import { AuthModule } from '../../api/src/modules/auth/auth.module';
import { AutomationsModule } from '../../api/src/modules/automations/automations.module';
import { BillingModule } from '../../api/src/modules/billing/billing.module';
import { BlogScheduleModule } from '../../api/src/modules/blog/blog-schedule.module';
import { CollectionsOpsModule } from '../../api/src/modules/collections-ops/collections-ops.module';
import { CommunicationsModule } from '../../api/src/modules/communications/communications.module';
import { ContractsModule } from '../../api/src/modules/contracts/contracts.module';
import { CustomerEmailsModule } from '../../api/src/modules/customer-emails/customer-emails.module';
import { DataRetentionModule } from '../../api/src/modules/data-retention/data-retention.module';
import { DatabaseModule } from '../../api/src/modules/database/database.module';
import { DunningModule } from '../../api/src/modules/dunning/dunning.module';
import { EmailModule } from '../../api/src/modules/email/email.module';
import { EmailDomainsModule } from '../../api/src/modules/email-domains/email-domains.module';
import { FilesModule } from '../../api/src/modules/files/files.module';
import { Ga4MeasurementModule } from '../../api/src/modules/ga4-measurement/ga4-measurement.module';
import { HelpImagesCleanupModule } from '../../api/src/modules/help-topics/help-images-cleanup.module';
import { IntegrationsModule } from '../../api/src/modules/integrations/integrations.module';
import { InventoryModule } from '../../api/src/modules/inventory/inventory.module';
import { MaintenanceModule } from '../../api/src/modules/maintenance/maintenance.module';
import { MarketingModule } from '../../api/src/modules/marketing/marketing.module';
import { MoveInModule } from '../../api/src/modules/move-in/move-in.module';
import { NotificationsModule } from '../../api/src/modules/notifications/notifications.module';
import { OperationsModule } from '../../api/src/modules/operations/operations.module';
import { PaymentsModule } from '../../api/src/modules/payments/payments.module';
import { PlanLimitsModule } from '../../api/src/modules/plan-limits/plan-limits.module';
import { ProductUpdatesDigestModule } from '../../api/src/modules/product-updates/product-updates-digest.module';
import { ProductsModule } from '../../api/src/modules/products/products.module';
import { PushModule } from '../../api/src/modules/push/push.module';
import { QueuesModule } from '../../api/src/modules/queues/queues.module';
import { RealtimeModule } from '../../api/src/modules/realtime/realtime.module';
import { RentIncreasesModule } from '../../api/src/modules/rent-increases/rent-increases.module';
import { ReportsModule } from '../../api/src/modules/reports/reports.module';
import { RetentionModule } from '../../api/src/modules/retention/retention.module';
import { ReviewsModule } from '../../api/src/modules/reviews/reviews.module';
import { SearchConsoleModule } from '../../api/src/modules/search-console/search-console.module';
import { SecurityEventsModule } from '../../api/src/modules/security-events/security-events.module';
import { SeoAdvancedModule } from '../../api/src/modules/seo-advanced/seo-advanced.module';
import { SuspensionHoldsModule } from '../../api/src/modules/suspension-holds/suspension-holds.module';
import { TelegramCoreModule } from '../../api/src/modules/telegram/telegram-core.module';
import { UnitCessionsModule } from '../../api/src/modules/unit-cessions/unit-cessions.module';
import { WaitlistModule } from '../../api/src/modules/waitlist/waitlist.module';
import { WhatsappBusinessModule } from '../../api/src/modules/whatsapp-business/whatsapp-business.module';

import type { Env } from '../../api/src/config/env.schema';
import type { Options as PinoHttpOptions } from 'pino-http';

/**
 * Modulo raiz del worker.
 *
 * Reutiliza los mismos modulos del API que contienen `@Processor` BullMQ y
 * crons (`@Cron` de @nestjs/schedule). Como arrancamos con
 * `createApplicationContext` no se levanta HTTP server, por lo que los
 * controllers se registran pero NO son alcanzables (no hay router).
 *
 * Importamos los modulos por path relativo (no via paths alias `@api/*`)
 * porque tsc NO reescribe los alias en el output, y Node no entiende los
 * paths del tsconfig en runtime. Manteniendo los imports relativos, el
 * codigo compilado a `dist/` es directamente ejecutable sin loaders.
 *
 * Modulos de infraestructura necesarios para cerrar el grafo DI:
 * - `AppConfigModule`        -> ConfigService global con validacion Zod.
 * - `LoggerModule`           -> pino global.
 * - `EventEmitterModule`     -> domain events in-process.
 * - `AsyncContextModule`     -> tenant context (RLS).
 * - `CryptoModule`           -> usado por billing, access, auth.
 * - `DatabaseModule`         -> PrismaService + PrismaAdminService.
 * - `SecurityEventsModule`   -> SecurityEventsService global.
 * - `EmailModule`            -> EmailService global.
 * - `AuthModule`             -> AuthService usado por servicios reusados.
 * - `PaymentsModule`         -> dependencia de BillingModule.
 * - `QueuesModule`           -> conexion Redis + colas BullMQ.
 *
 * Modulos con `@Processor` / `@Cron` que ejecuta el worker:
 * - `BillingModule`          -> VerifactuProcessor + BillingRecurringProcessor (cron + processor).
 * - `CommunicationsModule`   -> CommunicationsProcessor.
 * - `AutomationsModule`      -> AutomationsProcessor + listeners.
 * - `ReportsModule`          -> ReportsProcessor.
 * - `DunningModule`          -> DunningProcessor (cron diario + handler de jobs).
 * - `AccessModule`           -> dependencia de DunningModule.
 * - `SecurityEventsModule`   -> SecurityEventsCleanupService.
 *
 * Sub-bloque 14A.1: estos Processors y Crons ya NO se registran en el
 * API en produccion (`ENABLE_WORKERS_IN_API=false` en `.env.prod`). El
 * worker fuerza el flag a `'true'` en `main.ts` antes de cualquier
 * import para garantizar que SIEMPRE los registre, independientemente
 * del `.env.prod` compartido con el API.
 */
@Module({
  imports: [
    AppConfigModule,
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const pretty = config.get('LOG_PRETTY', { infer: true });
        const pinoHttp: PinoHttpOptions = {
          level: config.get('LOG_LEVEL', { infer: true }),
          // Cola, trabajo, negocio y la petición que lo encoló en cada línea.
          mixin: () => logContext(),
          redact: {
            paths: ['*.password', '*.passwordHash', '*.refreshToken'],
            censor: '[REDACTED]',
          },
          ...(pretty
            ? {
                transport: {
                  target: 'pino-pretty',
                  options: {
                    singleLine: true,
                    translateTime: 'SYS:HH:MM:ss.l',
                    ignore: 'pid,hostname',
                  },
                },
              }
            : {}),
        };
        return { pinoHttp };
      },
    }),
    EventEmitterModule.forRoot({
      wildcard: false,
      delimiter: '.',
      maxListeners: 20,
      verboseMemoryLeak: true,
    }),
    AsyncContextModule,
    CryptoModule,
    DatabaseModule,
    FilesModule,
    SecurityEventsModule,
    DataRetentionModule,
    SuspensionHoldsModule,
    EmailModule,
    QueuesModule,
    RealtimeModule,
    AuthModule,
    PaymentsModule,
    BillingModule,
    CommunicationsModule,
    CustomerEmailsModule,
    AutomationsModule,
    ReportsModule,
    DunningModule,
    AccessModule,
    IntegrationsModule,
    // CRM: cron `contract_ending_soon` + feed de notificaciones in-app +
    // cron `reviews.auto-request`.
    ContractsModule,
    // OperationsModule: tareas automáticas con los eventos de contrato que lanzan
    // los crons del worker (vence pronto, baja automática).
    OperationsModule,
    InventoryModule,
    MoveInModule,
    // Recordatorios por WhatsApp de las reservas hechas por el asistente.
    WhatsappBusinessModule,
    SearchConsoleModule,
    SeoAdvancedModule,
    PlanLimitsModule,
    MaintenanceModule,
    UnitCessionsModule,
    NotificationsModule,
    EmailDomainsModule,
    ReviewsModule,
    // MarketingModule: cron diario de sincronización de gasto (Google Ads/Meta Ads).
    MarketingModule,
    // Ga4MeasurementModule: primer pago y altas a GA4 por el servidor + reintentos.
    Ga4MeasurementModule,
    RentIncreasesModule,
    // MrrModule: cron mensual de snapshot de MRR (para los MRR movements).
    MrrModule,
    // Secuencias de correos de los leads del panel admin (cron).
    PlatformLeadsCoreModule,
    // TenantHealthModule: foto diaria de la salud de los tenants (tendencia).
    TenantHealthModule,
    // UsageModule: medición diaria del almacenamiento por tenant.
    UsageModule,
    // PushModule: listener invoice_overdue (dunning corre aquí en prod) → push.
    PushModule,
    TelegramCoreModule,
    // WaitlistModule: listener unit_available (contract_ended del cron de bookings
    // impagados + reservas caducadas corren aquí en prod) → avisa a la lista de espera.
    WaitlistModule,
    // RetentionModule: cron diario que retira los descuentos de las ofertas de
    // retención cuando vencen sus meses.
    RetentionModule,
    // BlogScheduleModule: cron cada 5 min que publica las entradas del blog programadas.
    BlogScheduleModule,
    // ProductUpdatesDigestModule: resumen mensual de «Novedades» por correo (día 2).
    ProductUpdatesDigestModule,
    // Sin tareas propias: sus oyentes (factura pagada o anulada) deben estar
    // también aquí, porque el worker cobra y anula.
    ProductsModule,
    CollectionsOpsModule,
    // HelpImagesCleanupModule: borra las imágenes de guías subidas y nunca guardadas.
    HelpImagesCleanupModule,
  ],
})
export class WorkerModule {}
