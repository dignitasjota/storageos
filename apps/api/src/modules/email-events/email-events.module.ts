import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module';
import { RateLimitModule } from '../security-events/rate-limit.module';

import { EmailEventsController } from './email-events.controller';
import { EmailEventsService } from './email-events.service';
import { EmailRejectionRetryService } from './email-rejection-retry.service';

/** Avisos de entrega de Brevo/Resend → estado real de cada comunicación. */
@Module({
  imports: [NotificationsModule, RateLimitModule],
  controllers: [EmailEventsController],
  providers: [EmailEventsService, EmailRejectionRetryService],
})
export class EmailEventsModule {}
