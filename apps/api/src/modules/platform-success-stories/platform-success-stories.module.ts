import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminGuard } from '../admin/admin.guard';
import { AnalyticsModule } from '../analytics/analytics.module';

import {
  PlatformSuccessStoriesAdminController,
  PlatformSuccessStoriesPublicController,
} from './platform-success-stories.controller';
import { PlatformSuccessStoriesService } from './platform-success-stories.service';
import { SuccessStoryMetricsService } from './success-story-metrics.service';

/** Casos de éxito de la web de TrasterOS (trasteros.pro/casos-de-exito). */
@Module({
  imports: [JwtModule.register({}), AnalyticsModule],
  controllers: [PlatformSuccessStoriesPublicController, PlatformSuccessStoriesAdminController],
  providers: [PlatformSuccessStoriesService, SuccessStoryMetricsService, AdminGuard],
})
export class PlatformSuccessStoriesModule {}
