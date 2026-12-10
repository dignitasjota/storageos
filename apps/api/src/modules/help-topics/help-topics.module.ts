import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminGuard } from '../admin/admin.guard';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';

import { HelpImagesCleanupModule } from './help-images-cleanup.module';
import { HelpMissesService } from './help-misses.service';
import { AdminHelpTopicsController, HelpTopicsController } from './help-topics.controller';
import { HelpTopicsService } from './help-topics.service';

/** Guías de «Cómo funciona» (del código + las editadas en el panel admin). */
@Module({
  imports: [JwtModule.register({}), HelpImagesCleanupModule],
  controllers: [HelpTopicsController, AdminHelpTopicsController],
  providers: [HelpTopicsService, HelpMissesService, AdminGuard, SuperAdminAuditService],
  exports: [HelpTopicsService, HelpMissesService],
})
export class HelpTopicsModule {}
