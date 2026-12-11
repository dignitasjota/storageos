import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ListSecurityEventsSchema,
  SecurityEventGroupDetailSchema,
  SecurityEventGroupsSchema,
  type SecurityEventDetailDto,
  type SecurityEventGroupDetailDto,
  type SecurityEventGroupsDto,
  type SecurityEventsListResponseDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { Public } from '../../common/decorators/public.decorator';
import {
  SecurityEventsService,
  type SecurityEventStatsResult,
} from '../security-events/security-events.service';

import { AdminGuard } from './admin.guard';
import { SecurityEventInsightsService } from './security-event-insights.service';
import { toSecurityEventDto } from './security-event.mapper';

import type { Env } from '../../config/env.schema';

class ListSecurityEventsDto extends createZodDto(ListSecurityEventsSchema) {}
class SecurityEventGroupsDtoIn extends createZodDto(SecurityEventGroupsSchema) {}
class SecurityEventGroupDetailDtoIn extends createZodDto(SecurityEventGroupDetailSchema) {}

const StatsQuerySchema = z.object({
  window: z.enum(['24h', '7d', '30d']).default('24h'),
});
class StatsQueryDto extends createZodDto(StatsQuerySchema) {}

/**
 * Endpoints `/admin/security-events` — solo visibles para super admin.
 *
 * `@Public()` salta el `JwtAuthGuard` global (que espera tokens de tenant);
 * la autorizacion la hace `AdminGuard` con `SUPER_ADMIN_JWT_SECRET`.
 */
@ApiTags('Admin')
@ApiBearerAuth('jwt')
@Public()
@UseGuards(AdminGuard)
@Controller('admin/security-events')
export class SecurityEventsController {
  constructor(
    private readonly service: SecurityEventsService,
    private readonly config: ConfigService<Env, true>,
    private readonly insights: SecurityEventInsightsService,
  ) {}

  /** Una fila por IP o por email. */
  @Get('groups')
  groups(@Query() query: SecurityEventGroupsDtoIn): Promise<SecurityEventGroupsDto> {
    return this.insights.groups(query);
  }

  /** Lo que hay detrás de una fila agrupada. */
  @Get('groups/detail')
  groupDetail(@Query() query: SecurityEventGroupDetailDtoIn): Promise<SecurityEventGroupDetailDto> {
    return this.insights.groupDetail(query);
  }

  @Get('stats')
  async stats(@Query() query: StatsQueryDto): Promise<SecurityEventStatsResult> {
    const windowHours = query.window === '24h' ? 24 : query.window === '7d' ? 24 * 7 : 24 * 30;
    const bucket: 'hour' | 'day' = query.window === '24h' ? 'hour' : 'day';
    const bruteForceThreshold = this.config.get('SECURITY_BRUTE_FORCE_THRESHOLD', { infer: true });
    const bruteForceWindowMinutes = this.config.get('SECURITY_BRUTE_FORCE_WINDOW_MINUTES', {
      infer: true,
    });
    return this.service.stats({
      windowHours,
      bucket,
      bruteForceThreshold,
      bruteForceWindowMinutes,
    });
  }

  @Get()
  async list(@Query() query: ListSecurityEventsDto): Promise<SecurityEventsListResponseDto> {
    const result = await this.service.list({
      ...(query.eventType ? { eventType: query.eventType } : {}),
      ...(query.emailAttempted ? { emailAttempted: query.emailAttempted } : {}),
      ...(query.ipAddress ? { ipAddress: query.ipAddress } : {}),
      ...(query.fromDate ? { fromDate: query.fromDate } : {}),
      ...(query.toDate ? { toDate: query.toDate } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.limit ? { limit: query.limit } : {}),
    });
    return {
      items: result.items.map(toSecurityEventDto),
      nextCursor: result.nextCursor,
    };
  }

  // Al final: `:id` se tragaría `stats` y `groups`.
  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<SecurityEventDetailDto> {
    return this.insights.detail(id);
  }
}
