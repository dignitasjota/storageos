import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminGuard } from '../admin/admin.guard';

import {
  PlatformSuccessStoriesAdminController,
  PlatformSuccessStoriesPublicController,
} from './platform-success-stories.controller';
import { PlatformSuccessStoriesService } from './platform-success-stories.service';

/** Casos de éxito de la web de TrasterOS (trasteros.pro/casos-de-exito). */
@Module({
  imports: [JwtModule.register({})],
  controllers: [PlatformSuccessStoriesPublicController, PlatformSuccessStoriesAdminController],
  providers: [PlatformSuccessStoriesService, AdminGuard],
})
export class PlatformSuccessStoriesModule {}
