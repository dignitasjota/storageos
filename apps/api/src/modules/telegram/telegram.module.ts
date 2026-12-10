import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminGuard } from '../admin/admin.guard';
import { AuthModule } from '../auth/auth.module';
import { DashboardModule } from '../dashboard/dashboard.module';

import { TelegramCoreModule } from './telegram-core.module';
import { TelegramLinksService } from './telegram-links.service';
import {
  AdminTelegramController,
  TelegramMeController,
  TelegramSettingsController,
  TelegramWebhookController,
} from './telegram.controllers';

/** Ajustes, vinculación y webhook de Telegram (solo en el API). */
@Module({
  imports: [TelegramCoreModule, AuthModule, DashboardModule, JwtModule.register({})],
  controllers: [
    TelegramSettingsController,
    TelegramMeController,
    AdminTelegramController,
    TelegramWebhookController,
  ],
  providers: [TelegramLinksService, AdminGuard],
})
export class TelegramModule {}
