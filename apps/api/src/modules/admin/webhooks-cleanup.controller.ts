import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { Public } from '../../common/decorators/public.decorator';
import { MAX_RETENTION_DAYS, MIN_RETENTION_DAYS } from '../integrations/webhook-limits';
import { WebhooksService, type WebhookCleanupStats } from '../integrations/webhooks.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Env } from '../../config/env.schema';

/** La purga a mano para antes de que el proxy corte la petición. */
const MANUAL_BUDGET_MS = 40_000;

const Days = z.coerce
  .number()
  .int('El número de días tiene que ser entero')
  .min(MIN_RETENTION_DAYS, `El mínimo son ${MIN_RETENTION_DAYS} días`)
  .max(MAX_RETENTION_DAYS, `El máximo son ${MAX_RETENTION_DAYS} días`);

const RunCleanupSchema = z.object({
  /** Override del retention configurado por env. Útil para purga manual
   *  más agresiva tras un incidente. Si se omite usa el default del env. */
  olderThanDays: Days.optional(),
});

class RunCleanupDto extends createZodDto(RunCleanupSchema) {}

const StatsQuerySchema = z.object({ olderThanDays: Days.optional() });
class StatsQueryDto extends createZodDto(StatsQuerySchema) {}

/**
 * Endpoint manual de purga de `webhook_deliveries`. Permite al super admin
 * forzar una ejecución del cleanup sin esperar al cron diario de 04:00.
 *
 * `@Public()` salta el `JwtAuthGuard` global; `AdminGuard` valida con
 * `SUPER_ADMIN_JWT_SECRET`.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/webhooks-cleanup')
export class WebhooksCleanupController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Get('stats')
  async stats(
    @Query() query: StatsQueryDto,
  ): Promise<WebhookCleanupStats & { retentionDays: number; minDays: number; maxDays: number }> {
    const retentionDays = this.config.get('WEBHOOK_DELIVERIES_RETENTION_DAYS', { infer: true });
    const olderThanDays: number = query.olderThanDays ?? retentionDays;
    return {
      ...(await this.webhooks.getCleanupStats(olderThanDays)),
      retentionDays,
      minDays: MIN_RETENTION_DAYS,
      maxDays: MAX_RETENTION_DAYS,
    };
  }

  @RequireSuperadmin()
  @AdminAudit('admin.webhooks_cleanup.run', undefined, { values: true, result: true })
  @Post('run')
  @HttpCode(200)
  async run(
    @Body() body: RunCleanupDto,
  ): Promise<{ deleted: number; olderThanDays: number; remaining: boolean }> {
    const defaultRetention = this.config.get('WEBHOOK_DELIVERIES_RETENTION_DAYS', { infer: true });
    const olderThanDays: number = body.olderThanDays ?? defaultRetention;
    const result = await this.webhooks.runCleanup(olderThanDays, {
      automatic: false,
      budgetMs: MANUAL_BUDGET_MS,
    });
    return { ...result, olderThanDays };
  }
}
