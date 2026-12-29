import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';

import { AccessModule } from '../access/access.module';
import { AccountingModule } from '../accounting/accounting.module';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { BillingSaasModule } from '../billing-saas/billing-saas.module';
import { EmailModule } from '../email/email.module';
import { EmailDomainsModule } from '../email-domains/email-domains.module';
import { HelpTopicsModule } from '../help-topics/help-topics.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { StripeConnectModule } from '../payments/stripe-connect/stripe-connect.module';
import { PlatformModule } from '../platform/platform.module';
import { PortalModule } from '../portal/portal.module';
import { PushModule } from '../push/push.module';
import { TwoFactorModule } from '../two-factor/two-factor.module';
import { UsersModule } from '../users/users.module';
import { WhatsappAiLimitsService } from '../whatsapp-business/whatsapp-ai-limits.service';

import { AccountNoticesController } from './account-notices.controller';
import { AccountNoticesService } from './account-notices.service';
import { AdminActivityService } from './admin-activity.service';
import { AdminApprovalsController } from './admin-approvals.controller';
import { AdminApprovalsService } from './admin-approvals.service';
import { AdminAtRiskOpsService } from './admin-at-risk-ops.service';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AdminBillingNoticesService } from './admin-billing-notices.service';
import { AdminBillingOpsHealthController } from './admin-billing-ops-health.controller';
import { AdminBillingOpsHealthService } from './admin-billing-ops-health.service';
import { AdminBillingOpsController } from './admin-billing-ops.controller';
import { AdminBillingOpsService } from './admin-billing-ops.service';
import { AdminBusinessController } from './admin-business.controller';
import { AdminBusinessService } from './admin-business.service';
import { AdminCommsController } from './admin-comms.controller';
import { AdminCommsService } from './admin-comms.service';
import { AdminCustomDomainsService } from './admin-custom-domains.service';
import { AdminDomainsOpsController } from './admin-domains-ops.controller';
import { AdminDomainsOpsCron } from './admin-domains-ops.cron';
import { AdminDomainsOpsService } from './admin-domains-ops.service';
import { AdminEmailHealthController } from './admin-email-health.controller';
import { AdminEmailHealthService } from './admin-email-health.service';
import { AdminEmailLogController } from './admin-email-log.controller';
import { AdminEmailSettingsController } from './admin-email-settings.controller';
import { AdminFinanceInsightsService } from './admin-finance-insights.service';
import { AdminFinanceController } from './admin-finance.controller';
import { AdminFinanceService } from './admin-finance.service';
import { AdminFollowupsInboxService } from './admin-followups-inbox.service';
import { AdminFollowupsController } from './admin-followups.controller';
import { AdminGatewayMaintenanceController } from './admin-gateway-maintenance.controller';
import { AdminGatewayMaintenanceService } from './admin-gateway-maintenance.service';
import { AdminGatewayReleasesController } from './admin-gateway-releases.controller';
import { AdminGatewaysController } from './admin-gateways.controller';
import { AdminGatewaysService } from './admin-gateways.service';
import { AdminHealthInsightsController } from './admin-health-insights.controller';
import { AdminHealthInsightsService } from './admin-health-insights.service';
import { AdminImpersonationAuditController } from './admin-impersonation-audit.controller';
import { AdminImpersonationAuditService } from './admin-impersonation-audit.service';
import { AdminMetricsInsightsService } from './admin-metrics-insights.service';
import { AdminMetricsController } from './admin-metrics.controller';
import { AdminMetricsService } from './admin-metrics.service';
import { AdminOpportunitiesOpsService } from './admin-opportunities-ops.service';
import { AdminOpportunitiesController } from './admin-opportunities.controller';
import { AdminOpportunitiesService } from './admin-opportunities.service';
import { AdminOpsHealthController } from './admin-ops-health.controller';
import { AdminOpsHealthService } from './admin-ops-health.service';
import { AdminPaymentSettingsController } from './admin-payment-settings.controller';
import { AdminPlanImpactController, AdminPlanImpactService } from './admin-plan-impact.service';
import { AdminPushController } from './admin-push.controller';
import { AdminQueuesController } from './admin-queues.controller';
import { AdminQuoteController } from './admin-quote.controller';
import { AdminQuoteService } from './admin-quote.service';
import { AdminSegmentService } from './admin-segment.service';
import { AdminSubdomainsController } from './admin-subdomains.controller';
import { AdminSubdomainsService } from './admin-subdomains.service';
import { AdminSuperAdminsController } from './admin-super-admins.controller';
import { AdminSupportService } from './admin-support.service';
import { AdminSystemController } from './admin-system.controller';
import { AdminTenantConfigService } from './admin-tenant-config.service';
import { AdminTenantFollowupsService } from './admin-tenant-followups.service';
import { AdminTenantInteractionsService } from './admin-tenant-interactions.service';
import { AdminTenantLifecycleController } from './admin-tenant-lifecycle.controller';
import { AdminTenantLifecycleService } from './admin-tenant-lifecycle.service';
import {
  AdminFollowupsInboxController,
  AdminOpportunitiesOpsController,
  AdminTrialsOpsController,
} from './admin-tenant-ops.controller';
import { AdminTenantResetService } from './admin-tenant-reset.service';
import { AdminTenantScheduleCron } from './admin-tenant-schedule.cron';
import { AdminTenantSummaryService } from './admin-tenant-summary.service';
import { AdminTenantTimelineService } from './admin-tenant-timeline.service';
import { AdminTenantToolsController } from './admin-tenant-tools.controller';
import { AdminTenantToolsService } from './admin-tenant-tools.service';
import { AdminTenantsOverviewController } from './admin-tenants-overview.controller';
import { AdminTenantsOverviewService } from './admin-tenants-overview.service';
import { AdminTenantsController } from './admin-tenants.controller';
import { AdminTenantsService } from './admin-tenants.service';
import { AdminTodayExtrasService } from './admin-today-extras.service';
import { AdminTodayToolsService } from './admin-today-tools.service';
import { AdminTodayController } from './admin-today.controller';
import { AdminTodayService } from './admin-today.service';
import { AdminTrialsOpsService } from './admin-trials-ops.service';
import { AdminUsageService } from './admin-usage.service';
import { AdminWebIndexingController } from './admin-web-indexing.controller';
import { AdminWebIndexingService } from './admin-web-indexing.service';
import { AdminWebhooksController } from './admin-webhooks.controller';
import { AdminWebhooksService } from './admin-webhooks.service';
import { AdminGuard } from './admin.guard';
import { AeatCertExpiryCron } from './aeat-cert-expiry.cron';
import { AeatCertExpiryService } from './aeat-cert-expiry.service';
import { AiDownWatchService } from './ai-down-watch.service';
import { AiSpendWatchCron } from './ai-spend-watch.cron';
import { AiSpendWatchService } from './ai-spend-watch.service';
import { AlertCenterController } from './alert-center.controller';
import { AlertCenterCron } from './alert-center.cron';
import { AlertCenterService } from './alert-center.service';
import { AlertHeldService } from './alert-held.service';
import { AlertResolvedService } from './alert-resolved.service';
import { BusinessInstantWatchService } from './business-instant-watch.service';
import { ChatAlertsController } from './chat-alerts.controller';
import { ChatAlertsCron } from './chat-alerts.cron';
import { ChatAlertsService } from './chat-alerts.service';
import { EmailWatchCron } from './email-watch.cron';
import { EmailWatchService } from './email-watch.service';
import { FeatureExpiryCron } from './feature-expiry.cron';
import { FeatureExpiryService } from './feature-expiry.service';
import { ImpersonationExitController } from './impersonation-exit.controller';
import { ImpersonationService } from './impersonation.service';
import { PlatformLeadsCoreModule } from './leads/core/platform-leads-core.module';
import { PlatformLeadSettingsService } from './leads/platform-lead-settings.service';
import { PlatformLeadToolsService } from './leads/platform-lead-tools.service';
import { PlatformLeadsWatchService } from './leads/platform-leads-watch.service';
import { PlatformLeadsController } from './leads/platform-leads.controller';
import { PlatformLeadsService } from './leads/platform-leads.service';
import { MaintenanceWindowsService } from './maintenance.service';
import { MrrModule } from './mrr.module';
import { PlatformAlertLogService } from './platform-alert-log.service';
import { PlatformAlertsController } from './platform-alerts.controller';
import { PlatformAlertsCron } from './platform-alerts.cron';
import { PlatformAlertsService } from './platform-alerts.service';
import { PlatformAnnouncementsController } from './platform-announcements.controller';
import { PlatformAnnouncementsService } from './platform-announcements.service';
import { PlatformEmailTemplatesController } from './platform-email-templates.controller';
import { PlatformEmailTemplatesService } from './platform-email-templates.service';
import { PlatformLegalAcceptancesController } from './platform-legal-acceptances.controller';
import { PlatformLegalAcceptancesService } from './platform-legal-acceptances.service';
import { PlatformLegalNoticeService } from './platform-legal-notice.service';
import { PlatformMessagesTenantController } from './platform-messages-tenant.controller';
import { PlatformNpsAdminController, PlatformNpsPublicController } from './platform-nps.controller';
import { PlatformNpsCron } from './platform-nps.cron';
import { PlatformNpsService } from './platform-nps.service';
import { PlatformSecurityController } from './platform-security.controller';
import { PlatformSecurityService } from './platform-security.service';
import { PlatformStatusController } from './platform-status.controller';
import { QueueInspectorService } from './queue-inspector.service';
import { QuoteOfferWatchCron } from './quote-offer-watch.cron';
import { QuoteOfferWatchService } from './quote-offer-watch.service';
import { SalesAccountsService } from './sales/sales-accounts.service';
import { SalesAlertsService } from './sales/sales-alerts.service';
import { SalesAppointmentsService } from './sales/sales-appointments.service';
import { SalesAssignmentService } from './sales/sales-assignment.service';
import { SalesCommissionsService } from './sales/sales-commissions.service';
import { SalesContentService } from './sales/sales-content.service';
import { SalesDemoService } from './sales/sales-demo.service';
import { SalesDistributionService } from './sales/sales-distribution.service';
import { SalesInsightsService } from './sales/sales-insights.service';
import { SalesNotifyService } from './sales/sales-notify.service';
import { SalesPortfolioService } from './sales/sales-portfolio.service';
import { SalesPortfoliosService } from './sales/sales-portfolios.service';
import { QuoteOfferOpenController, SalesPublicController } from './sales/sales-public.controller';
import { SalesRecoveryService } from './sales/sales-recovery.service';
import { SalesSellingService } from './sales/sales-selling.service';
import { SalesTeamController } from './sales/sales-team.controller';
import { SalesTeamService } from './sales/sales-team.service';
import { SalesController } from './sales/sales.controller';
import { SalesCron } from './sales/sales.cron';
import { TenantSalesRepController } from './sales/tenant-sales-rep.controller';
import { SecurityAlertsController } from './security-alerts.controller';
import { SecurityAlertsCron } from './security-alerts.cron';
import { SecurityAlertsService } from './security-alerts.service';
import { SecurityAutoBlockService } from './security-auto-block.service';
import { SecurityBlocksController } from './security-blocks.controller';
import { SecurityEventInsightsService } from './security-event-insights.service';
import { SecurityEventsController } from './security-events.controller';
import { ServiceStatusEmailService } from './service-status-email.service';
import { SuperAdminAccountService } from './super-admin-account.service';
import { SuperAdminAuditController } from './super-admin-audit.controller';
import { SuperAdminAuditService } from './super-admin-audit.service';
import { SuperAdminAuthController } from './super-admin-auth.controller';
import { SuperAdminHandoverService } from './super-admin-handover.service';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminTwoFactorService } from './super-admin-two-factor.service';
import { SuperAdminService } from './super-admin.service';
import { SupportAgilityController } from './support-agility.controller';
import { SupportAgilityService } from './support-agility.service';
import { SupportAutoCloseCron } from './support-autoclose.cron';
import { SupportExtrasTenantController } from './support-extras-tenant.controller';
import { SupportInboxToolsService } from './support-inbox-tools.service';
import { PublicSupportRatingController } from './support-rating-public.controller';
import { SupportServiceStatusAdminController } from './support-service-status.controller';
import { SupportServiceStatusService } from './support-service-status.service';
import { SupportTicketsAdminController } from './support-tickets-admin.controller';
import { SupportTicketsTenantController } from './support-tickets-tenant.controller';
import { SupportTicketsService } from './support-tickets.service';
import { SystemCapacityService } from './system-capacity.service';
import { SystemMaintenanceController } from './system-maintenance.controller';
import { SystemMaintenanceService } from './system-maintenance.service';
import { SystemWatchCron } from './system-watch.cron';
import { SystemWatchService } from './system-watch.service';
import { TenantDataExportController } from './tenant-data-export.controller';
import { TenantDataExportModule } from './tenant-data-export.module';
import { TenantHealthModule } from './tenant-health.module';
import { TenantLifecycleEmailsController } from './tenant-lifecycle-emails.controller';
import { TenantLifecycleEmailsCron } from './tenant-lifecycle-emails.cron';
import { TenantLifecycleEmailsService } from './tenant-lifecycle-emails.service';
import { TodayToolsCron } from './today-tools.cron';
import { TodayWatchCron } from './today-watch.cron';
import { TodayWatchService } from './today-watch.service';
import { UsageModule } from './usage.module';
import { WebhooksCleanupController } from './webhooks-cleanup.controller';
import { WeeklyDigestController } from './weekly-digest.controller';
import { WeeklyDigestCron } from './weekly-digest.cron';
import { WeeklyDigestService } from './weekly-digest.service';

/**
 * Modulo del panel super admin (Fase 8).
 *
 * - `AuthModule` aporta `AuditService` (logs centralizados).
 * - `DatabaseModule` es `@Global()`: `PrismaAdminService` queda accesible.
 * - `JwtModule.register({})` registra un JwtService sin secret por defecto:
 *   los servicios (super-admin, impersonation) pasan `secret` explicito al
 *   firmar/verificar, con `SUPER_ADMIN_JWT_SECRET` o `JWT_ACCESS_SECRET`
 *   segun corresponda.
 *
 * IMPORTANTE: el wiring en `AppModule` lo hace el desarrollador a mano.
 */
@Module({
  imports: [
    AccessModule,
    // PortalModule: enlace al área de clientes del inquilino de la demo.
    PortalModule,
    PushModule,
    EmailDomainsModule,
    AuthModule,
    PlatformModule,
    TwoFactorModule,
    JwtModule.register({}),
    IntegrationsModule,
    BillingSaasModule,
    EmailModule,
    MrrModule,
    TenantHealthModule,
    UsageModule,
    AccountingModule,
    NotificationsModule,
    StripeConnectModule,
    BillingModule,
    UsersModule,
    AiModule,
    HelpTopicsModule,
    PlatformLeadsCoreModule,
    TenantDataExportModule,
  ],
  controllers: [
    AccountNoticesController,
    PlatformLegalAcceptancesController,
    AdminHealthInsightsController,
    SalesController,
    SalesTeamController,
    SalesPublicController,
    QuoteOfferOpenController,
    TenantSalesRepController,
    PlatformLeadsController,
    AdminTenantToolsController,
    AdminTenantLifecycleController,
    AdminBusinessController,
    AdminGatewaysController,
    AdminGatewayMaintenanceController,
    AdminGatewayReleasesController,
    AdminPushController,
    AdminTenantsOverviewController,
    AdminPlanImpactController,
    AdminBillingOpsController,
    AdminWebIndexingController,
    AdminQuoteController,
    AdminOpportunitiesController,
    AdminPaymentSettingsController,
    AdminCommsController,
    PlatformAnnouncementsController,
    PlatformEmailTemplatesController,
    PlatformNpsAdminController,
    PlatformNpsPublicController,
    SuperAdminAuthController,
    AdminTenantsController,
    AdminMetricsController,
    AdminQueuesController,
    SystemMaintenanceController,
    AdminSystemController,
    SecurityEventsController,
    SecurityAlertsController,
    PlatformSecurityController,
    SecurityBlocksController,
    SuperAdminAuditController,
    AdminSuperAdminsController,
    PlatformAlertsController,
    ChatAlertsController,
    AlertCenterController,
    AdminApprovalsController,
    AdminEmailSettingsController,
    AdminEmailLogController,
    AdminEmailHealthController,
    AdminImpersonationAuditController,
    ImpersonationExitController,
    SupportTicketsAdminController,
    SupportTicketsTenantController,
    PlatformMessagesTenantController,
    WebhooksCleanupController,
    AdminWebhooksController,
    AdminFollowupsController,
    AdminSubdomainsController,
    AdminFollowupsInboxController,
    AdminTrialsOpsController,
    AdminOpportunitiesOpsController,
    AdminTodayController,
    AdminFinanceController,
    TenantLifecycleEmailsController,
    WeeklyDigestController,
    AdminOpsHealthController,
    AdminBillingOpsHealthController,
    AdminDomainsOpsController,
    SupportAgilityController,
    PublicSupportRatingController,
    SupportServiceStatusAdminController,
    PlatformStatusController,
    SupportExtrasTenantController,
    TenantDataExportController,
  ],
  providers: [
    AdminWebhooksService,
    AdminPlanImpactService,
    SalesNotifyService,
    AdminWebIndexingService,
    AdminFollowupsInboxService,
    AdminTrialsOpsService,
    AdminAtRiskOpsService,
    AdminOpportunitiesOpsService,
    SalesAssignmentService,
    SalesAppointmentsService,
    SalesCommissionsService,
    SalesInsightsService,
    SalesAccountsService,
    SalesPortfolioService,
    SalesPortfoliosService,
    SalesRecoveryService,
    SalesSellingService,
    SalesTeamService,
    SalesContentService,
    SalesDemoService,
    SalesDistributionService,
    SalesAlertsService,
    SalesCron,
    PlatformLeadsService,
    PlatformLeadsWatchService,
    PlatformLeadSettingsService,
    PlatformLeadToolsService,
    PlatformAlertLogService,
    PlatformLegalNoticeService,
    PlatformLegalAcceptancesService,
    AdminTenantToolsService,
    AdminGuard,
    AdminTenantsOverviewService,
    AdminBillingOpsService,
    AdminBusinessService,
    AdminGatewaysService,
    AdminGatewayMaintenanceService,
    AdminHealthInsightsService,
    AdminQuoteService,
    QuoteOfferWatchService,
    QuoteOfferWatchCron,
    AdminActivityService,
    AdminOpportunitiesService,
    // Solo depende de la base de datos: el mismo cálculo del límite de
    // respuestas de WhatsApp que usa su módulo, sin importarlo entero.
    WhatsappAiLimitsService,
    FeatureExpiryService,
    FeatureExpiryCron,
    // Auditoría de los endpoints marcados con @AdminAudit (solo actúa con esa marca).
    { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor },
    PlatformAlertsService,
    PlatformAlertsCron,
    PlatformSecurityService,
    // Corre en el API: el aviso se reserva en BD, así que no se repite entre réplicas.
    SecurityAlertsService,
    SecurityAutoBlockService,
    SecurityEventInsightsService,
    SecurityAlertsCron,
    QueueInspectorService,
    SystemMaintenanceService,
    SystemCapacityService,
    SystemWatchService,
    SystemWatchCron,
    EmailWatchService,
    EmailWatchCron,
    AiSpendWatchService,
    AiSpendWatchCron,
    AlertResolvedService,
    AlertCenterService,
    AlertHeldService,
    AiDownWatchService,
    BusinessInstantWatchService,
    AlertCenterCron,
    AdminTodayExtrasService,
    TodayWatchService,
    TodayWatchCron,
    AdminTodayToolsService,
    TodayToolsCron,
    ChatAlertsService,
    AdminApprovalsService,
    ChatAlertsCron,
    WeeklyDigestService,
    WeeklyDigestCron,
    TenantLifecycleEmailsService,
    TenantLifecycleEmailsCron,
    AdminImpersonationAuditService,
    SuperAdminService,
    SuperAdminHandoverService,
    SuperAdminAccountService,
    SuperAdminSessionsService,
    SuperAdminTwoFactorService,
    AdminTenantsService,
    AdminTenantSummaryService,
    AdminTenantTimelineService,
    AdminTenantInteractionsService,
    AdminTenantFollowupsService,
    AdminTodayService,
    AdminEmailHealthService,
    AdminFinanceService,
    AdminSupportService,
    AdminCommsService,
    AdminMetricsService,
    AdminMetricsInsightsService,
    AdminFinanceInsightsService,
    ImpersonationService,
    SuperAdminAuditService,
    // Avisos sobre la cuenta de cada super admin (escucha lo que se anota).
    AccountNoticesService,
    SupportTicketsService,
    AdminOpsHealthService,
    AdminCustomDomainsService,
    AdminSubdomainsService,
    AdminBillingOpsHealthService,
    AdminBillingNoticesService,
    AdminDomainsOpsService,
    // Vigila cada día los dominios activos (el aviso se reserva en BD: sin duplicados entre réplicas).
    AdminDomainsOpsCron,
    AdminTenantConfigService,
    AdminUsageService,
    SupportAgilityService,
    SupportInboxToolsService,
    SupportServiceStatusService,
    MaintenanceWindowsService,
    ServiceStatusEmailService,
    AdminTenantLifecycleService,
    AdminTenantScheduleCron,
    AdminTenantResetService,
    AeatCertExpiryService,
    AeatCertExpiryCron,
    SupportAutoCloseCron,
    AdminSegmentService,
    PlatformAnnouncementsService,
    PlatformEmailTemplatesService,
    PlatformNpsService,
    PlatformNpsCron,
  ],
  exports: [
    SuperAdminService,
    SuperAdminAuditService,
    SupportTicketsService,
    // El correo entrante deja las respuestas de los leads en su ficha.
    PlatformLeadsService,
  ],
})
export class AdminModule {}
