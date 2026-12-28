import { Module, forwardRef } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { AuthModule } from '../auth/auth.module';
import { BillingSaasModule } from '../billing-saas/billing-saas.module';

import { AutoChargeProcessor } from './auto-charge.processor';
import { AutoChargeService } from './auto-charge.service';
import { GoCardlessCoreModule } from './gocardless/gocardless-core.module';
import { GoCardlessEventsService } from './gocardless/gocardless-events.service';
import { PAYMENT_GATEWAY } from './payment-gateway.interface';
import { PaymentMethodsController } from './payment-methods.controller';
import { PaymentMethodsService } from './payment-methods.service';
import { PaymentRetryCron } from './payment-retry.cron';
import { PaymentRetryService } from './payment-retry.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { RedsysCoreModule } from './redsys/redsys-core.module';
import { RedsysOrdersService } from './redsys/redsys-orders.service';
import { ReturnedReceiptsService } from './returned-receipts.service';
import { SavedMethodsSummaryController } from './saved-methods-summary.controller';
import { SavedMethodsSummaryService } from './saved-methods-summary.service';
import { StaleChargesCron } from './stale-charges.cron';
import { StaleChargesService } from './stale-charges.service';
import { ApplicationFeeRefundsService } from './stripe-connect/application-fee-refunds.service';
import { StripeConnectWebhookController } from './stripe-connect/stripe-connect-webhook.controller';
import { StripeConnectModule } from './stripe-connect/stripe-connect.module';
import { StripeEventsCleanupCron } from './stripe-events-cleanup.cron';
import { StripeEventsService } from './stripe-events.service';
import { StripeWebhookController } from './stripe-webhook.controller';
import { StripeGateway } from './stripe.gateway';

@Module({
  // forwardRef rompe el ciclo PaymentsModule <-> BillingSaasModule:
  // BillingSaas depende de StripeGateway (aqui dentro), y el
  // StripeWebhookController depende de BillingSaasService (alli).
  imports: [
    AuthModule,
    forwardRef(() => BillingSaasModule),
    GoCardlessCoreModule,
    StripeConnectModule,
    RedsysCoreModule,
  ],
  controllers: [
    PaymentMethodsController,
    PaymentsController,
    SavedMethodsSummaryController,
    StripeWebhookController,
    StripeConnectWebhookController,
  ],
  providers: [
    ReturnedReceiptsService,
    SavedMethodsSummaryService,
    StripeGateway,
    { provide: PAYMENT_GATEWAY, useExisting: StripeGateway },
    PaymentMethodsService,
    PaymentsService,
    StripeEventsService,
    // Solo para la limpieza de sus eventos (no depende de nada más).
    GoCardlessEventsService,
    ApplicationFeeRefundsService,
    // Listener de domain.invoice_issued: SIEMPRE en el API (encola); el
    // processor de la cola `payments` solo con workers activos.
    AutoChargeService,
    PaymentRetryService,
    StaleChargesService,
    RedsysOrdersService,
    ...(WORKERS_ENABLED_IN_API
      ? [StripeEventsCleanupCron, AutoChargeProcessor, PaymentRetryCron, StaleChargesCron]
      : []),
  ],
  exports: [
    PAYMENT_GATEWAY,
    StripeGateway,
    PaymentMethodsService,
    PaymentsService,
    AutoChargeService,
    RedsysOrdersService,
  ],
})
export class PaymentsModule {}
