import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { CommunicationsModule } from '../communications/communications.module';
import { ExpensesModule } from '../expenses/expenses.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { QUEUE_EMAIL } from '../queues/queue-names';
import { externalQueue } from '../queues/queue-names';

import { BusinessReminderNoticesService } from './business-reminder-notices.service';
import { BusinessRemindersCalendarController } from './business-reminders-calendar.controller';
import { BusinessRemindersController } from './business-reminders.controller';
import { BusinessRemindersService } from './business-reminders.service';

/**
 * Vencimientos del negocio. Los avisos corren en el API sin gatear (como el
 * resumen del día): son ligeros y se reservan uno a uno en BD.
 */
@Module({
  imports: [
    AuthModule,
    CommunicationsModule,
    ExpensesModule,
    NotificationsModule,
    BullModule.registerQueue(externalQueue(QUEUE_EMAIL)),
  ],
  controllers: [BusinessRemindersController, BusinessRemindersCalendarController],
  providers: [BusinessRemindersService, BusinessReminderNoticesService],
  exports: [BusinessRemindersService],
})
export class BusinessRemindersModule {}
