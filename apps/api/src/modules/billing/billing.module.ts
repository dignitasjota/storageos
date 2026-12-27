import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { AccountingModule } from '../accounting/accounting.module';
import { AuthModule } from '../auth/auth.module';
import { CustomerEmailsModule } from '../customer-emails/customer-emails.module';
import { GoCardlessCoreModule } from '../payments/gocardless/gocardless-core.module';
import { PaymentsModule } from '../payments/payments.module';
import { QUEUE_BILLING, QUEUE_VERIFACTU } from '../queues/queues.module';
import { ReferralsModule } from '../referrals/referrals.module';

import { AEAT_CLIENT } from './aeat-client/aeat-client';
import { RealAeatClient } from './aeat-client/real-aeat.client';
import { StubAeatClient } from './aeat-client/stub-aeat.client';
import { VerifactuXmlBuilder } from './aeat-client/verifactu-xml-builder';
import { BillingJobsService } from './billing-jobs.service';
import { BillingRecurringProcessor } from './billing-recurring.processor';
import { FirstInvoiceService } from './first-invoice.service';
import { InvoiceDownloadController } from './invoice-download.controller';
import { InvoicePdfJobsService } from './invoice-pdf-jobs.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceSeriesController } from './invoice-series.controller';
import { InvoiceSeriesService } from './invoice-series.service';
import { InvoiceToolsController } from './invoice-tools.controller';
import { InvoiceToolsService } from './invoice-tools.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { InvoicingModeController } from './invoicing-mode.controller';
import { InvoicingModeService } from './invoicing-mode.service';
import { PaymentCoherenceCron } from './payment-coherence.cron';
import { PricingRulesService } from './pricing-rules.service';
import { TenantAeatCredentialsController } from './tenant-aeat-credentials.controller';
import { TenantAeatCredentialsService } from './tenant-aeat-credentials.service';
import { VerifactuAeatController } from './verifactu-aeat.controller';
import { VerifactuDeclarationController } from './verifactu-declaration.controller';
import { VerifactuDeclarationService } from './verifactu-declaration.service';
import { VerifactuDispatcher } from './verifactu-dispatcher.service';
import { VerifactuRecordsService } from './verifactu-records.service';
import { VerifactuRenunciaCron } from './verifactu-renuncia.cron';
import { VerifactuSettingsController } from './verifactu-settings.controller';
import { VerifactuSettingsService } from './verifactu-settings.service';
import { VerifactuStatusPollerCron } from './verifactu-status-poller.cron';
import { VerifactuProcessor } from './verifactu.processor';
import { VerifactuService } from './verifactu.service';

import type { Env } from '../../config/env.schema';

/**
 * Sub-bloque 14A.1: los Processors (`VerifactuProcessor`,
 * `BillingRecurringProcessor`) se registran solo cuando
 * `ENABLE_WORKERS_IN_API` esta activo (default `true`, override a
 * `false` en `.env.prod` del API). `BillingJobsService` se queda siempre
 * registrado porque el controller HTTP lo necesita para encolar jobs
 * manuales (`POST /billing/jobs/run-recurring`).
 */
@Module({
  imports: [
    AuthModule,
    AccountingModule,
    PaymentsModule,
    GoCardlessCoreModule,
    ReferralsModule,
    CustomerEmailsModule,
    BullModule.registerQueue({ name: QUEUE_BILLING }, { name: QUEUE_VERIFACTU }),
  ],
  controllers: [
    // Antes que InvoicesController: `invoices/totals` no es un `:id`.
    InvoiceToolsController,
    InvoicesController,
    InvoiceDownloadController,
    VerifactuDeclarationController,
    InvoiceSeriesController,
    TenantAeatCredentialsController,
    VerifactuAeatController,
    VerifactuSettingsController,
    InvoicingModeController,
  ],
  providers: [
    InvoiceSeriesService,
    InvoicesService,
    FirstInvoiceService,
    InvoicePdfService,
    InvoicePdfJobsService,
    InvoiceToolsService,
    InvoicingModeService,
    VerifactuService,
    VerifactuRecordsService,
    VerifactuDeclarationService,
    VerifactuDispatcher,
    VerifactuSettingsService,
    PricingRulesService,
    BillingJobsService,
    TenantAeatCredentialsService,
    VerifactuXmlBuilder,
    StubAeatClient,
    RealAeatClient,
    {
      provide: AEAT_CLIENT,
      useFactory: (config: ConfigService<Env, true>, stub: StubAeatClient, real: RealAeatClient) =>
        config.get('AEAT_MODE', { infer: true }) === 'stub' ? stub : real,
      inject: [ConfigService, StubAeatClient, RealAeatClient],
    },
    ...(WORKERS_ENABLED_IN_API
      ? [
          VerifactuProcessor,
          BillingRecurringProcessor,
          VerifactuStatusPollerCron,
          VerifactuRenunciaCron,
          PaymentCoherenceCron,
        ]
      : []),
  ],
  exports: [
    InvoicesService,
    InvoicePdfService,
    FirstInvoiceService,
    InvoicingModeService,
    InvoiceSeriesService,
    PricingRulesService,
    TenantAeatCredentialsService,
    VerifactuDispatcher,
  ],
})
export class BillingModule {}
