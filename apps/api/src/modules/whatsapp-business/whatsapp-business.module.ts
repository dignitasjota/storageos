import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { AdminGuard } from '../admin/admin.guard';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { LandingModule } from '../landing/landing.module';
import { LeadsModule } from '../leads/leads.module';
import { MoveInModule } from '../move-in/move-in.module';
import { NotificationsModule } from '../notifications/notifications.module';

import { WhatsappAiAdminController } from './whatsapp-ai-admin.controller';
import { WhatsappAiHealthService } from './whatsapp-ai-health.service';
import { WhatsappAiLimitsService } from './whatsapp-ai-limits.service';
import { WhatsappAiOverviewService } from './whatsapp-ai-overview.service';
import { WhatsappAiPricesService } from './whatsapp-ai-prices.service';
import { WhatsappAiClient } from './whatsapp-ai.client';
import { WhatsappAssistantService } from './whatsapp-assistant.service';
import { WhatsappBookingRemindersCron } from './whatsapp-booking-reminders.cron';
import { WhatsappBookingRemindersService } from './whatsapp-booking-reminders.service';
import {
  WhatsappConversationsController,
  WhatsappSettingsController,
} from './whatsapp-business.controller';
import { WhatsappCampaignSender } from './whatsapp-campaign.sender';
import { WhatsappCloudClient } from './whatsapp-cloud.client';
import { WhatsappInboxService } from './whatsapp-inbox.service';
import { WhatsappSettingsService } from './whatsapp-settings.service';
import { WhatsappWaitlistService } from './whatsapp-waitlist.service';

/**
 * Extra «WhatsApp Business»: número de WhatsApp del tenant (Cloud API de
 * Meta), bandeja de conversaciones en el panel y botón en su web. El webhook
 * de entrada vive en `InboundMessagesModule` (URL única de la app de Meta) y
 * delega aquí los mensajes dirigidos al número de un tenant.
 */
@Module({
  // JwtModule vacío + AdminGuard: el controller del panel admin (mismo patrón
  // que BillingSaasModule).
  imports: [
    AuthModule,
    AiModule,
    LeadsModule,
    NotificationsModule,
    LandingModule,
    MoveInModule,
    JwtModule.register({}),
  ],
  controllers: [
    WhatsappSettingsController,
    WhatsappConversationsController,
    WhatsappAiAdminController,
  ],
  providers: [
    WhatsappCampaignSender,
    WhatsappWaitlistService,
    WhatsappCloudClient,
    WhatsappAiClient,
    WhatsappAiLimitsService,
    WhatsappAiHealthService,
    WhatsappAiPricesService,
    WhatsappAiOverviewService,
    WhatsappSettingsService,
    WhatsappAssistantService,
    WhatsappInboxService,
    WhatsappBookingRemindersService,
    ...(WORKERS_ENABLED_IN_API ? [WhatsappBookingRemindersCron] : []),
    AdminGuard,
    SuperAdminAuditService,
  ],
  exports: [
    WhatsappInboxService,
    WhatsappSettingsService,
    WhatsappBookingRemindersService,
    WhatsappCampaignSender,
  ],
})
export class WhatsappBusinessModule {}
