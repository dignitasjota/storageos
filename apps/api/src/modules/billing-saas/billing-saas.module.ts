import { Module, forwardRef } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { SepaMandatePdfService } from '../../common/sepa-mandate/sepa-mandate-pdf.service';
import { AdminGuard } from '../admin/admin.guard';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { FilesModule } from '../files/files.module';
import { PaymentsModule } from '../payments/payments.module';
import { RedsysCoreModule } from '../payments/redsys/redsys-core.module';

import { AccountantExportService } from './accountant-export.service';
import { AdminCatalogController } from './admin-catalog.controller';
import { AdminSubscriptionCouponController } from './admin-subscription-coupon.controller';
import { BillingSaasController } from './billing-saas.controller';
import { BillingSaasService } from './billing-saas.service';
import { BillingStatusController } from './billing-status.controller';
import { CatalogPriceChangesController } from './catalog-price-changes.controller';
import { CatalogPriceChangesCron } from './catalog-price-changes.cron';
import { CatalogPriceChangesService } from './catalog-price-changes.service';
import { CatalogPriceHistoryService } from './catalog-price-history.service';
import { ExtraUnitsCron } from './extra-units.cron';
import { FiscalDataRequestService } from './fiscal-data-request.service';
import { InstallmentPaymentService } from './installment-payment.service';
import { PlatformCouponsController } from './platform-coupons.controller';
import { PlatformCouponsService } from './platform-coupons.service';
import { PlatformDunningHistoryService } from './platform-dunning-history.service';
import { PlatformDunningController } from './platform-dunning.controller';
import { PlatformDunningCron } from './platform-dunning.cron';
import { PlatformDunningService } from './platform-dunning.service';
import { PlatformHoldedService } from './platform-holded.service';
import { PlatformInvoicesController } from './platform-invoices.controller';
import { PlatformInvoicesRepairCron } from './platform-invoices.cron';
import { PlatformInvoicesService } from './platform-invoices.service';
import { PlatformOwnTenantInvoicingService } from './platform-own-tenant-invoicing.service';
import { PlatformPaymentPromisesController } from './platform-payment-promises.controller';
import { PlatformPaymentPromisesService } from './platform-payment-promises.service';
import { PlatformRedsysActivityService } from './platform-redsys/platform-redsys-activity.service';
import { PlatformRedsysCardNoticesService } from './platform-redsys/platform-redsys-card-notices.service';
import {
  PlatformRedsysController,
  PlatformRedsysWebhookController,
} from './platform-redsys/platform-redsys.controller';
import { PlatformRedsysCron } from './platform-redsys/platform-redsys.cron';
import { PlatformRedsysService } from './platform-redsys/platform-redsys.service';
import { PlatformRenewalNoticeController } from './platform-renewal-notice.controller';
import { PlatformRenewalNoticeCron } from './platform-renewal-notice.cron';
import { PlatformRenewalNoticeService } from './platform-renewal-notice.service';
import { PlatformSepaAutoCron } from './platform-sepa/platform-sepa-auto.cron';
import { PlatformSepaDebitsService } from './platform-sepa/platform-sepa-debits.service';
import { PlatformSepaMandateService } from './platform-sepa/platform-sepa-mandate.service';
import {
  PlatformSepaRemittanceController,
  PlatformSepaRemittanceItemController,
} from './platform-sepa/platform-sepa-remittance.controller';
import { PlatformSepaRemittanceService } from './platform-sepa/platform-sepa-remittance.service';
import { PlatformSepaRetentionService } from './platform-sepa/platform-sepa-retention.service';
import { PlatformSepaSettingsService } from './platform-sepa/platform-sepa-settings.service';
import { PlatformSepaController } from './platform-sepa/platform-sepa.controller';
import { QuoteOfferAcceptanceService } from './quote-offers/quote-offer-acceptance.service';
import { TenantQuoteOffersController } from './quote-offers/tenant-quote-offers.controller';
import { SaasAddonsController } from './saas-addons.controller';
import { SaasAddonsService } from './saas-addons.service';
import { SaasCancelRequestCron } from './saas-cancel-request.cron';
import { SaasCancelRequestService } from './saas-cancel-request.service';
import { SelfPlanChangeService } from './self-plan-change.service';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';
import { SubscriptionPlansController } from './subscription-plans.controller';
import { SubscriptionPlansService } from './subscription-plans.service';

/**
 * Modulo de facturacion SaaS (Fase 8B) — Stripe Checkout + Billing Portal
 * para que el OWNER del tenant gestione su suscripcion a la plataforma.
 *
 * Diferencias clave con `PaymentsModule` (Fase 4):
 *   - PaymentsModule: gateway de cobros que los tenants usan contra sus
 *     inquilinos. Trabaja sobre `payments`/`invoices`/`payment_methods`.
 *   - BillingSaasModule: cobros que NOSOTROS hacemos a los tenants.
 *     Trabaja sobre `tenant_subscriptions`/`subscription_plans`.
 *
 * Dependencias circulares:
 *   - `PaymentsModule` (el `StripeWebhookController`) necesita llamar a
 *     `BillingSaasService.syncSubscriptionFromStripe` cuando llegan eventos
 *     de tipo `customer.subscription.*` o `invoice.payment_*`.
 *   - `BillingSaasModule` necesita el `StripeGateway` (cliente Stripe SDK)
 *     que vive en `PaymentsModule`.
 *   Resolvemos con `forwardRef` en ambos lados; ver `payments.module.ts`.
 *
 * `JwtModule.register({})` + `AdminGuard` como provider: los endpoints de
 * gestion de planes en `SubscriptionPlansController` se protegen con
 * `AdminGuard` (super admin). El guard depende de `JwtService` (que no es
 * global) y `ConfigService` (global); registramos el JwtModule vacio aqui
 * igual que hace `AdminModule`, sin acoplar este modulo a todo `AdminModule`.
 */
@Module({
  imports: [
    AuthModule,
    forwardRef(() => PaymentsModule),
    JwtModule.register({}),
    EmailModule,
    FilesModule,
    // «Probar TPV» del TPV de la plataforma (la misma prueba que el Redsys de los tenants).
    RedsysCoreModule,
  ],
  controllers: [
    TenantQuoteOffersController,
    AdminCatalogController,
    CatalogPriceChangesController,
    AdminSubscriptionCouponController,
    BillingSaasController,
    BillingStatusController,
    SubscriptionPlansController,
    SaasAddonsController,
    PlatformInvoicesController,
    PlatformDunningController,
    PlatformRenewalNoticeController,
    PlatformPaymentPromisesController,
    PlatformCouponsController,
    PlatformSepaController,
    PlatformSepaRemittanceController,
    PlatformSepaRemittanceItemController,
    PlatformRedsysController,
    PlatformRedsysWebhookController,
  ],
  providers: [
    QuoteOfferAcceptanceService,
    CatalogPriceHistoryService,
    BillingSaasService,
    SubscriptionPlansService,
    SaasAddonsService,
    SepaMandateTiersService,
    PlatformInvoicesService,
    PlatformOwnTenantInvoicingService,
    AccountantExportService,
    PlatformHoldedService,
    PlatformCouponsService,
    PlatformDunningService,
    PlatformPaymentPromisesService,
    PlatformDunningHistoryService,
    FiscalDataRequestService,
    PlatformDunningCron,
    InstallmentPaymentService,
    PlatformRenewalNoticeService,
    PlatformRenewalNoticeCron,
    PlatformInvoicesRepairCron,
    ExtraUnitsCron,
    SaasCancelRequestService,
    SelfPlanChangeService,
    CatalogPriceChangesService,
    CatalogPriceChangesCron,
    SaasCancelRequestCron,
    PlatformSepaAutoCron,
    PlatformSepaDebitsService,
    PlatformSepaRetentionService,
    PlatformSepaSettingsService,
    PlatformSepaMandateService,
    SepaMandatePdfService,
    PlatformSepaRemittanceService,
    PlatformRedsysService,
    PlatformRedsysActivityService,
    PlatformRedsysCardNoticesService,
    PlatformRedsysCron,
    AdminGuard,
    // Auditoría del super admin sobre el catálogo de add-ons/planes. Solo
    // depende de PrismaAdminService (DatabaseModule es @Global), así que se
    // provee aquí en vez de importar AdminModule (evita el ciclo
    // AdminModule → BillingSaasModule → AdminModule). Instancia stateless.
    SuperAdminAuditService,
  ],
  exports: [
    BillingSaasService,
    InstallmentPaymentService,
    SubscriptionPlansService,
    SaasAddonsService,
    SepaMandateTiersService,
    PlatformInvoicesService,
    AccountantExportService,
    PlatformDunningService,
    PlatformPaymentPromisesService,
    PlatformCouponsService,
    PlatformSepaSettingsService,
    PlatformSepaMandateService,
    PlatformSepaDebitsService,
  ],
})
export class BillingSaasModule {}
