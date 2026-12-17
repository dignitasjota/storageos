import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';

import { ConfigHealthService } from './config-health.service';
import { CustomDomainCheckService } from './custom-domain-check.service';
import { TenantSettingsController } from './tenant-settings.controller';
import { TenantSettingsService } from './tenant-settings.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { WebAnalyticsSettingsService } from './web-analytics-settings.service';

@Module({
  imports: [AuthModule],
  controllers: [UsersController, TenantSettingsController],
  providers: [
    UsersService,
    TenantSettingsService,
    WebAnalyticsSettingsService,
    ConfigHealthService,
    CustomDomainCheckService,
  ],
  exports: [UsersService, CustomDomainCheckService],
})
export class UsersModule {}
