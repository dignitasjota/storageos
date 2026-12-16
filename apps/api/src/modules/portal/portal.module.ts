import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AccessModule } from '../access/access.module';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { CollectionsModule } from '../collections/collections.module';
import { ContractsModule } from '../contracts/contracts.module';
import { CustomerMessagesModule } from '../customer-messages/customer-messages.module';
import { CustomerAuthorizedPersonsService } from '../customers/customer-authorized-persons.service';
import { CustomerDocumentsService } from '../customers/customer-documents.service';
import { FaqModule } from '../faq/faq.module';
import { LandingModule } from '../landing/landing.module';
import { MoveInModule } from '../move-in/move-in.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OperationsModule } from '../operations/operations.module';
import { OpportunitiesModule } from '../opportunities/opportunities.module';
import { GoCardlessModule } from '../payments/gocardless/gocardless.module';
import { PaymentsModule } from '../payments/payments.module';
import { RedsysModule } from '../payments/redsys/redsys.module';
import { ProductsModule } from '../products/products.module';
import { PushModule } from '../push/push.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { RetentionModule } from '../retention/retention.module';
import { SepaModule } from '../sepa/sepa.module';
import { UnitChangesModule } from '../unit-changes/unit-changes.module';
import { UnitRequestsModule } from '../unit-requests/unit-requests.module';
import { WaitlistModule } from '../waitlist/waitlist.module';

import { DemoCardPaymentService } from './demo-card-payment.service';
import { NightPassService } from './night-pass.service';
import { OfflinePaymentsService } from './offline-payments.service';
import { PortalAccountService } from './portal-account.service';
import { PortalContractToolsService } from './portal-contract-tools.service';
import { PortalInvoiceExportService } from './portal-invoice-export.service';
import { PortalBulkController, PortalLinkController } from './portal-link.controller';
import { PortalController } from './portal.controller';
import { PortalService } from './portal.service';

@Module({
  // PaymentsModule: self-service de metodos de pago + cobro desde el portal.
  // RedsysModule: pago de facturas por TPV bancario (redirect) desde el portal.
  // AccessModule: el inquilino ve/regenera su credencial QR/PIN.
  // ReferralsModule: el inquilino ve su código de referido + sus referidos.
  imports: [
    AuthModule,
    OpportunitiesModule,
    RetentionModule,
    JwtModule.register({}),
    PaymentsModule,
    RedsysModule,
    GoCardlessModule,
    AccessModule,
    // BillingModule: factura del pase nocturno (InvoicesService + serie).
    BillingModule,
    ReferralsModule,
    // ContractsModule: el inquilino ve sus contratos y solicita la baja (move-out).
    ContractsModule,
    // CollectionsModule: sus expedientes de impago y la cita para retirar sus bienes.
    CollectionsModule,
    // LandingModule: condiciones generales que se aceptan antes de pagar.
    LandingModule,
    // OperationsModule: el inquilino reporta incidencias desde el portal.
    OperationsModule,
    // PushModule: suscripción a notificaciones push desde el portal.
    PushModule,
    // UnitChangesModule: el inquilino solicita cambio de trastero.
    UnitChangesModule,
    // UnitRequestsModule: el inquilino solicita un trastero adicional.
    UnitRequestsModule,
    // MoveInModule: self-service de contratación de trastero (SignaturesService).
    MoveInModule,
    // ProductsModule: tienda de accesorios (compra → venta + factura).
    ProductsModule,
    // CustomerMessagesModule: chat bidireccional con el staff.
    CustomerMessagesModule,
    // FaqModule: centro de ayuda (preguntas frecuentes).
    FaqModule,
    // WaitlistModule: el inquilino se apunta a la cola de un tipo agotado.
    WaitlistModule,
    AiModule,
    // Pago por transferencia, en el local o domiciliación (mandato SEPA).
    SepaModule,
    NotificationsModule,
  ],
  controllers: [PortalController, PortalLinkController, PortalBulkController],
  // CustomerDocumentsService se PROVEE aquí (sus deps —Prisma/Files globales,
  // AuditService de AuthModule— ya están disponibles) en vez de importar
  // CustomersModule entero: importarlo reintroducía el JwtModule de AuthModule
  // y rompía la verificación del token del portal (401 en /portal/me/*).
  providers: [
    PortalService,
    PortalAccountService,
    PortalContractToolsService,
    NightPassService,
    DemoCardPaymentService,
    OfflinePaymentsService,
    PortalInvoiceExportService,
    CustomerDocumentsService,
    CustomerAuthorizedPersonsService,
  ],
  // La cuenta de demostración de los comerciales abre el área de clientes.
  exports: [PortalService],
})
export class PortalModule {}
