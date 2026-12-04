import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { ImportColumnMappingsService } from '../imports/import-column-mappings.service';
import { PortalModule } from '../portal/portal.module';

import { LegacyInvoicesImportService } from './legacy-invoices-import.service';
import {
  CustomerLegacyInvoicesController,
  LegacyInvoicesController,
  LegacyInvoicesImportController,
  PortalLegacyInvoicesController,
} from './legacy-invoices.controller';
import { LegacyInvoicesService } from './legacy-invoices.service';

/**
 * Histórico de facturación de otro programa (solo consulta): importación por
 * lotes, ficha del inquilino y área de clientes. Exporta el servicio para que
 * los saldos anteriores recorran las pendientes de un lote y las enlacen.
 */
@Module({
  imports: [AuthModule, BillingModule, PortalModule],
  controllers: [
    LegacyInvoicesImportController,
    LegacyInvoicesController,
    CustomerLegacyInvoicesController,
    PortalLegacyInvoicesController,
  ],
  providers: [LegacyInvoicesService, LegacyInvoicesImportService, ImportColumnMappingsService],
  exports: [LegacyInvoicesService],
})
export class LegacyInvoicesModule {}
