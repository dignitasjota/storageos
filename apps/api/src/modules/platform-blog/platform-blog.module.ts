import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AdminGuard } from '../admin/admin.guard';

import { PlatformBlogImportService } from './platform-blog-import.service';
import { PlatformBlogSearchService } from './platform-blog-search.service';
import {
  PlatformBlogAdminController,
  PlatformBlogPublicController,
} from './platform-blog.controller';
import { PlatformBlogService } from './platform-blog.service';

/** Blog de la web de TrasterOS (trasteros.pro/blog). */
@Module({
  imports: [JwtModule.register({})],
  controllers: [PlatformBlogPublicController, PlatformBlogAdminController],
  providers: [
    PlatformBlogService,
    PlatformBlogSearchService,
    PlatformBlogImportService,
    AdminGuard,
  ],
  // El asistente de SEO crea entradas en borrador desde un brief.
  exports: [PlatformBlogService],
})
export class PlatformBlogModule {}
