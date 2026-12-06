import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { CommunicationsModule } from '../communications/communications.module';
import { EmailModule } from '../email/email.module';

import { OwnerAeatCredentialController } from './owner-aeat-credential.controller';
import { OwnerFeeInvoiceService } from './owner-fee-invoice.service';
import { OwnerStatementDocumentsService } from './owner-statement-documents.service';
import { OwnerStatementDownloadController } from './owner-statement-download.controller';
import { OwnerStatementsController } from './owner-statements.controller';
import { OwnerStatementsService } from './owner-statements.service';
import { OwnersController } from './owners.controller';
import { OwnersService } from './owners.service';

@Module({
  imports: [AuthModule, CommunicationsModule, BillingModule, EmailModule],
  controllers: [
    OwnersController,
    OwnerAeatCredentialController,
    OwnerStatementsController,
    OwnerStatementDownloadController,
  ],
  providers: [
    OwnersService,
    OwnerStatementsService,
    OwnerStatementDocumentsService,
    OwnerFeeInvoiceService,
  ],
  exports: [OwnersService, OwnerStatementsService],
})
export class OwnersModule {}
