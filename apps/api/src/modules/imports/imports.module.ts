import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { BlogModule } from '../blog/blog.module';
import { ContractsModule } from '../contracts/contracts.module';
import { CustomersModule } from '../customers/customers.module';
import { ExpensesModule } from '../expenses/expenses.module';
import { FacilitiesModule } from '../facilities/facilities.module';
import { LeadsModule } from '../leads/leads.module';
import { SepaModule } from '../sepa/sepa.module';

import { BlogPostsImportService } from './blog-posts-import.service';
import { ContractsImportService } from './contracts-import.service';
import { ExpensesImportService } from './expenses-import.service';
import { ImportBatchesService } from './import-batches.service';
import { ImportColumnMappingsService } from './import-column-mappings.service';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';
import { LeadsImportService } from './leads-import.service';
import { LegacyBalancesImportService } from './legacy-balances-import.service';
import { SepaMandatesImportService } from './sepa-mandates-import.service';
import { UnitsImportService } from './units-import.service';

@Module({
  imports: [
    AuthModule,
    BillingModule,
    CustomersModule,
    FacilitiesModule,
    ContractsModule,
    SepaModule,
    ExpensesModule,
    BlogModule,
    LeadsModule,
  ],
  controllers: [ImportsController],
  providers: [
    BlogPostsImportService,
    ImportColumnMappingsService,
    ImportBatchesService,
    ImportsService,
    UnitsImportService,
    ContractsImportService,
    SepaMandatesImportService,
    ExpensesImportService,
    LeadsImportService,
    LegacyBalancesImportService,
  ],
  exports: [ImportColumnMappingsService],
})
export class ImportsModule {}
