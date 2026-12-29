import {
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { ZodValidationPipe } from 'nestjs-zod';

import { AsyncContextModule } from './common/async-context/async-context.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { FeatureGuard } from './common/guards/feature.guard';
import { ImpersonationGuard } from './common/guards/impersonation.guard';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { SecurityThrottlerGuard } from './common/guards/security-throttler.guard';
import { TenantStatusGuard } from './common/guards/tenant-status.guard';
import { isInternalWebRequest } from './common/http/internal-request';
import { ImpersonationContextInterceptor } from './common/interceptors/impersonation-context.interceptor';
import {
  logContext,
  requestContextMiddleware,
  requestLogFields,
} from './common/logging/request-context';
import { serializeRequestForLog, serializeResponseForLog } from './common/logging/sanitize';
import { AppConfigModule } from './config/env.config';
import { AccessModule } from './modules/access/access.module';
import { AccountingModule } from './modules/accounting/accounting.module';
import { AdminModule } from './modules/admin/admin.module';
import { AiModule } from './modules/ai/ai.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { AppLockModule } from './modules/app-lock/app-lock.module';
import { AreaPagesModule } from './modules/area-pages/area-pages.module';
import { AuditLogModule } from './modules/audit-log/audit-log.module';
import { AuthModule } from './modules/auth/auth.module';
import { AutomationsModule } from './modules/automations/automations.module';
import { BankReconciliationModule } from './modules/bank-reconciliation/bank-reconciliation.module';
import { BillingModule } from './modules/billing/billing.module';
import { BillingSaasModule } from './modules/billing-saas/billing-saas.module';
import { BlogScheduleModule } from './modules/blog/blog-schedule.module';
import { BlogModule } from './modules/blog/blog.module';
import { BusinessRemindersModule } from './modules/business-reminders/business-reminders.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { CamerasModule } from './modules/cameras/cameras.module';
import { CampaignsModule } from './modules/campaigns/campaigns.module';
import { CashModule } from './modules/cash/cash.module';
import { CollectionsModule } from './modules/collections/collections.module';
import { CollectionsOpsModule } from './modules/collections-ops/collections-ops.module';
import { CommunicationsModule } from './modules/communications/communications.module';
import { CompetitorsModule } from './modules/competitors/competitors.module';
import { ContractsModule } from './modules/contracts/contracts.module';
import { CouponsModule } from './modules/coupons/coupons.module';
import { CustomerEmailsModule } from './modules/customer-emails/customer-emails.module';
import { CustomerMessagesModule } from './modules/customer-messages/customer-messages.module';
import { CustomersModule } from './modules/customers/customers.module';
import { DailyOpsModule } from './modules/daily-ops/daily-ops.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { DataRetentionModule } from './modules/data-retention/data-retention.module';
import { DatabaseModule } from './modules/database/database.module';
import { DunningModule } from './modules/dunning/dunning.module';
import { EmailModule } from './modules/email/email.module';
import { EmailDomainsModule } from './modules/email-domains/email-domains.module';
import { EmailEventsModule } from './modules/email-events/email-events.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { FacilitiesModule } from './modules/facilities/facilities.module';
import { FaqModule } from './modules/faq/faq.module';
import { FeatureInterestModule } from './modules/feature-interest/feature-interest.module';
import { FilesModule } from './modules/files/files.module';
import { FiscalModule } from './modules/fiscal/fiscal.module';
import { FollowupsModule } from './modules/followups/followups.module';
import { Ga4MeasurementModule } from './modules/ga4-measurement/ga4-measurement.module';
import { HealthModule } from './modules/health/health.module';
import { HelpTopicsModule } from './modules/help-topics/help-topics.module';
import { ImportsModule } from './modules/imports/imports.module';
import { InboundMessagesModule } from './modules/inbound-messages/inbound-messages.module';
import { InsuranceModule } from './modules/insurance/insurance.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { LandingModule } from './modules/landing/landing.module';
import { LeadsModule } from './modules/leads/leads.module';
import { LegacyInvoicesModule } from './modules/legacy-invoices/legacy-invoices.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { MarketingModule } from './modules/marketing/marketing.module';
import { MoveInModule } from './modules/move-in/move-in.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { OperationsModule } from './modules/operations/operations.module';
import { OpportunitiesModule } from './modules/opportunities/opportunities.module';
import { OwnersModule } from './modules/owners/owners.module';
import { GoCardlessModule } from './modules/payments/gocardless/gocardless.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { RedsysModule } from './modules/payments/redsys/redsys.module';
import { StripeConnectModule } from './modules/payments/stripe-connect/stripe-connect.module';
import { PlanLimitsModule } from './modules/plan-limits/plan-limits.module';
import { PlatformModule } from './modules/platform/platform.module';
import { PlatformBlogModule } from './modules/platform-blog/platform-blog.module';
import { PlatformContactModule } from './modules/platform-contact/platform-contact.module';
import { PlatformSuccessStoriesModule } from './modules/platform-success-stories/platform-success-stories.module';
import { PortalModule } from './modules/portal/portal.module';
import { PortfolioModule } from './modules/portfolio/portfolio.module';
import { ProductUpdatesModule } from './modules/product-updates/product-updates.module';
import { ProductsModule } from './modules/products/products.module';
import { PromoLandingsModule } from './modules/promo-landings/promo-landings.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { PushModule } from './modules/push/push.module';
import { QueuesModule } from './modules/queues/queues.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { ReferralsModule } from './modules/referrals/referrals.module';
import { RentIncreasesModule } from './modules/rent-increases/rent-increases.module';
import { ReportsModule } from './modules/reports/reports.module';
import { RetentionModule } from './modules/retention/retention.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { RgpdModule } from './modules/rgpd/rgpd.module';
import { SearchModule } from './modules/search/search.module';
import { SearchConsoleModule } from './modules/search-console/search-console.module';
import { RateLimitModule } from './modules/security-events/rate-limit.module';
import { RedisThrottlerStorage } from './modules/security-events/redis-throttler-storage';
import { SecurityEventsModule } from './modules/security-events/security-events.module';
import { SeoAdvancedHttpModule } from './modules/seo-advanced/seo-advanced-http.module';
import { SepaModule } from './modules/sepa/sepa.module';
import { SuspensionHoldsModule } from './modules/suspension-holds/suspension-holds.module';
import { TelegramModule } from './modules/telegram/telegram.module';
import { TenantDigestModule } from './modules/tenant-digest/tenant-digest.module';
import { TenantRolesModule } from './modules/tenant-roles/tenant-roles.module';
import { TwoFactorModule } from './modules/two-factor/two-factor.module';
import { UnitCessionsModule } from './modules/unit-cessions/unit-cessions.module';
import { UnitChangesModule } from './modules/unit-changes/unit-changes.module';
import { UnitInboxModule } from './modules/unit-inbox/unit-inbox.module';
import { UnitRequestsModule } from './modules/unit-requests/unit-requests.module';
import { UsersModule } from './modules/users/users.module';
import { WaitlistModule } from './modules/waitlist/waitlist.module';
import { WebChatModule } from './modules/web-chat/web-chat.module';
import { WhatsappBusinessModule } from './modules/whatsapp-business/whatsapp-business.module';
import { WidgetModule } from './modules/widget/widget.module';

import type { Env } from './config/env.schema';
import type { Options as PinoHttpOptions } from 'pino-http';

@Module({
  imports: [
    AppConfigModule,
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const pretty = config.get('LOG_PRETTY', { infer: true });
        const pinoHttp: PinoHttpOptions = {
          level: config.get('LOG_LEVEL', { infer: true }),
          // Identificador de la petición, negocio y usuario en cada línea.
          mixin: () => logContext(),
          customSuccessObject: (req, _res, fields: object) => ({
            ...fields,
            ...requestLogFields(req),
          }),
          customErrorObject: (req, _res, _error, fields: object) => ({
            ...fields,
            ...requestLogFields(req),
          }),
          // URL/query/cabeceras con secretos (device key + PIN de
          // /access/verify, tokens de firma/NPS/invitación en la ruta…) se
          // enmascaran antes de salir hacia Loki — ver common/logging/sanitize.ts.
          serializers: { req: serializeRequestForLog, res: serializeResponseForLog },
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.headers["x-device-key"]',
              'req.headers["x-camera-token"]',
              'req.headers["x-inbound-secret"]',
              'req.headers["x-internal-token"]',
              'req.headers["x-telegram-bot-api-secret-token"]',
              'res.headers["set-cookie"]',
              '*.password',
              '*.passwordHash',
              '*.refreshToken',
            ],
            censor: '[REDACTED]',
          },
          ...(pretty
            ? {
                transport: {
                  target: 'pino-pretty',
                  options: {
                    singleLine: true,
                    translateTime: 'SYS:HH:MM:ss.l',
                    ignore: 'pid,hostname,req.headers,res.headers',
                  },
                },
              }
            : {}),
        };
        return { pinoHttp };
      },
    }),
    ThrottlerModule.forRootAsync({
      imports: [RateLimitModule],
      inject: [ConfigService, RedisThrottlerStorage],
      useFactory: (config: ConfigService<Env, true>, storage: RedisThrottlerStorage) => {
        const isTest = config.get('NODE_ENV', { infer: true }) === 'test';
        const internalToken = config.get('INTERNAL_API_TOKEN', { infer: true });
        return {
          storage,
          throttlers: [
            // Un solo throttler "default" a nivel global; los endpoints de
            // auth sobreescriben sus limits con
            // @ThrottleLogin / @ThrottleRegister / @ThrottleRefresh.
            { name: 'default', ttl: 60_000, limit: 60 },
          ],
          // En tests todos los requests vienen de 127.0.0.1 y comparten
          // bucket. Deshabilitamos el rate limit para no romper specs; el
          // throttle real se valida con smoke tests cURL (ver docs/API.md).
          // Las llamadas del servidor del web (con `INTERNAL_API_TOKEN`) no
          // cuentan: salen todas de la misma IP y compartían un único límite.
          // En las rutas de entrada sí cuentan siempre (`isInternalWebRequest`).
          skipIf: (context: ExecutionContext) =>
            isTest || isInternalWebRequest(context, internalToken),
          errorMessage: 'Demasiadas peticiones, prueba mas tarde.',
        };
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
    SecurityEventsModule,
    DataRetentionModule,
    FeatureInterestModule,
    SuspensionHoldsModule,
    EmailModule,
    HealthModule,
    AuthModule,
    UsersModule,
    TenantRolesModule,
    InvitationsModule,
    TwoFactorModule,
    FilesModule,
    FacilitiesModule,
    CustomersModule,
    RealtimeModule,
    CustomerMessagesModule,
    InboundMessagesModule,
    CollectionsModule,
    ExpensesModule,
    BusinessRemindersModule,
    DailyOpsModule,
    TenantDigestModule,
    CustomerEmailsModule,
    EmailEventsModule,
    PlanLimitsModule,
    FaqModule,
    EmailDomainsModule,
    BlogModule,
    BlogScheduleModule,
    AreaPagesModule,
    SearchConsoleModule,
    SeoAdvancedHttpModule,
    PromoLandingsModule,
    ContractsModule,
    QueuesModule,
    PaymentsModule,
    BillingModule,
    DunningModule,
    RgpdModule,
    PortalModule,
    CommunicationsModule,
    AutomationsModule,
    LeadsModule,
    MarketingModule,
    Ga4MeasurementModule,
    WidgetModule,
    OperationsModule,
    FollowupsModule,
    CollectionsOpsModule,
    OpportunitiesModule,
    ProductsModule,
    AnalyticsModule,
    AuditLogModule,
    DashboardModule,
    SearchModule,
    CalendarModule,
    CashModule,
    ReportsModule,
    AccessModule,
    AdminModule,
    PlatformModule,
    ProductUpdatesModule,
    HelpTopicsModule,
    OwnersModule,
    WhatsappBusinessModule,
    WebChatModule,
    PlatformContactModule,
    PlatformBlogModule,
    PlatformSuccessStoriesModule,
    BillingSaasModule,
    IntegrationsModule,
    ImportsModule,
    LegacyInvoicesModule,
    MoveInModule,
    LandingModule,
    AccountingModule,
    RedsysModule,
    StripeConnectModule,
    GoCardlessModule,
    NotificationsModule,
    ReviewsModule,
    PromotionsModule,
    CouponsModule,
    ReferralsModule,
    CampaignsModule,
    RentIncreasesModule,
    PortfolioModule,
    InsuranceModule,
    MaintenanceModule,
    UnitCessionsModule,
    SepaModule,
    BankReconciliationModule,
    AiModule,
    PushModule,
    TelegramModule,
    AppLockModule,
    UnitChangesModule,
    RetentionModule,
    InventoryModule,
    UnitRequestsModule,
    UnitInboxModule,
    WaitlistModule,
    CompetitorsModule,
    FiscalModule,
    CamerasModule,
  ],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    // Orden importante: throttler -> jwt -> permisos. Cada uno se ejecuta
    // solo si el anterior dejo pasar el request. La autorizacion fina la
    // decide PermissionsGuard via @RequirePermission (la antigua capa @Roles
    // se retiro al completarse la migracion a permisos en RBAC v2).
    { provide: APP_GUARD, useClass: SecurityThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Límites de las sesiones de impersonación del soporte (solo lectura, datos de acceso).
    { provide: APP_GUARD, useClass: ImpersonationGuard },
    // Marca lo que se audita durante una impersonación con su sesión.
    { provide: APP_INTERCEPTOR, useClass: ImpersonationContextInterceptor },
    // Revalida por request que el tenant del token sigue vivo (no borrado):
    // cierra la ventana en que un token de staff opera tras borrar el tenant.
    { provide: APP_GUARD, useClass: TenantStatusGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    // Gating por plan del tenant (@RequireFeature) — frontera real del frontend.
    { provide: APP_GUARD, useClass: FeatureGuard },
  ],
})
/**
 * El `LegacyRedirectMiddleware` se aplica via `app.use()` en `main.ts`
 * (y en `test-app.factory.ts`) antes de `enableVersioning(URI)` porque
 * NestJS aplica `consumer.apply().forRoutes('*')` DESPUÉS del router
 * cuando hay versioning activo, lo que hace que las rutas sin prefijo
 * devuelvan 404 antes de poder redirigir.
 */
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(requestContextMiddleware).forRoutes('*');
  }
}
