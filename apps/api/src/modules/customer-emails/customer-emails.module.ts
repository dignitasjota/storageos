import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { CommunicationsModule } from '../communications/communications.module';
import { QUEUE_EMAIL } from '../queues/queue-names';
import { externalQueue } from '../queues/queue-names';

import { CustomerEmailPreviewService } from './customer-email-preview.service';
import {
  CustomerEmailsController,
  EmailReplyToController,
  MyEmailNoticesController,
  StaffEmailsController,
} from './customer-emails.controller';
import { CustomerEmailsService } from './customer-emails.service';
import { StaffEmailsService } from './staff-emails.service';

/**
 * Correos automáticos del tenant a sus inquilinos y avisos por email a su equipo. Registrado en el API y en
 * el worker: los eventos que los disparan se emiten en ambos procesos
 * (facturación recurrente, dunning y crons corren en el worker).
 */
@Module({
  imports: [AuthModule, CommunicationsModule, BullModule.registerQueue(externalQueue(QUEUE_EMAIL))],
  controllers: [
    CustomerEmailsController,
    EmailReplyToController,
    StaffEmailsController,
    MyEmailNoticesController,
  ],
  providers: [CustomerEmailsService, CustomerEmailPreviewService, StaffEmailsService],
  exports: [CustomerEmailsService, StaffEmailsService],
})
export class CustomerEmailsModule {}
