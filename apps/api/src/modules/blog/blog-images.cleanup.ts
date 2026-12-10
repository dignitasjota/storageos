import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

/** Imágenes del texto del blog de trasteros.pro (bucket público). */
export const PLATFORM_BLOG_IMAGE_PREFIX = 'platform/blog/images/';
/** Margen amplio: puede estar en un borrador que aún se está escribiendo sin guardar. */
const ORPHAN_IMAGE_DAYS = 30;

/**
 * Imágenes subidas al editor del blog de trasteros.pro que no aparecen en
 * ningún sitio donde se pueda haber pegado su dirección. Pasados 30 días se
 * borran (antes se quedaban para siempre).
 */
@Injectable()
export class BlogImagesCleanupService {
  private readonly logger = new Logger(BlogImagesCleanupService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
  ) {}

  async cleanupOrphans(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ORPHAN_IMAGE_DAYS * 86_400_000);
    const keys = await this.files.listOlderThan('public', PLATFORM_BLOG_IMAGE_PREFIX, before);
    const orphans: string[] = [];
    for (const key of keys) {
      const used = await this.admin.$queryRaw<unknown[]>`
        SELECT 1 FROM platform_blog_posts t WHERE strpos(t.content_markdown, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_blog_post_versions t WHERE strpos(t.content_markdown, ${key}) > 0
        UNION ALL SELECT 1 FROM blog_posts t WHERE strpos(t.content_markdown, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_success_stories t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_announcements t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM product_updates t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_website t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_help_topics t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_legal_documents t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_email_templates t WHERE strpos(t::text, ${key}) > 0
        UNION ALL SELECT 1 FROM platform_banners t WHERE strpos(t::text, ${key}) > 0
        LIMIT 1`;
      if (used.length === 0) orphans.push(key);
    }
    for (let i = 0; i < orphans.length; i += 500) {
      await this.files.deleteObjects('public', orphans.slice(i, i + 500));
    }
    if (orphans.length > 0)
      this.logger.log(`Imágenes del blog sin usar borradas: ${orphans.length}`);
    return orphans.length;
  }
}

/** Una vez al día, en el worker. */
@Injectable()
export class BlogImagesCleanupCron {
  private readonly logger = new Logger(BlogImagesCleanupCron.name);

  constructor(private readonly service: BlogImagesCleanupService) {}

  @Cron('50 4 * * *', { name: 'platform-blog.orphan-images' })
  async daily(): Promise<void> {
    try {
      await this.service.cleanupOrphans();
    } catch (err) {
      this.logger.error(`Limpieza de imágenes del blog falló: ${(err as Error).message}`);
    }
  }
}
