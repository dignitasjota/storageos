import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ListSuperAdminAuditLogsSchema,
  type SuperAdminAuditLogDto,
  type SuperAdminAuditLogsListResponseDto,
  type SuperAdminAuditTenantOptionDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import {
  SuperAdminAuditService,
  type SuperAdminAuditLogDescribed,
} from './super-admin-audit.service';

import type { Request } from 'express';

class ListSuperAdminAuditLogsDto extends createZodDto(ListSuperAdminAuditLogsSchema) {}

/**
 * Endpoints `/admin/audit-logs`.
 *
 * El rol `superadmin` ve el registro entero; el rol `support`, solo sus propias
 * acciones (ni las de otras personas ni sus IP).
 *
 * `@Public()` salta el `JwtAuthGuard` global (que espera tokens de tenant);
 * la autorizacion la hace `AdminGuard` con `SUPER_ADMIN_JWT_SECRET`.
 */
@ApiTags('Admin')
@ApiBearerAuth('jwt')
@Public()
@UseGuards(AdminGuard)
@Controller('admin/audit-logs')
export class SuperAdminAuditController {
  constructor(private readonly service: SuperAdminAuditService) {}

  /** Filtro por tenant: incluye los dados de baja y los anonimizados. */
  @Get('tenants')
  tenants(
    @Query('search') search?: string,
    @Query('id') id?: string,
  ): Promise<SuperAdminAuditTenantOptionDto[]> {
    const validId = id && /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
    return this.service.searchTenants({ search, id: validId });
  }

  @Get()
  async list(
    @Query() query: ListSuperAdminAuditLogsDto,
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SuperAdminAuditLogsListResponseDto> {
    const superAdminId =
      actor.role === 'superadmin'
        ? query.superAdminId === 'none'
          ? null
          : query.superAdminId
        : actor.sub;
    const result = await this.service.list({
      ...(superAdminId !== undefined ? { superAdminId } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.targetTenantId ? { targetTenantId: query.targetTenantId } : {}),
      ...(query.fromDate ? { fromDate: query.fromDate } : {}),
      ...(query.toDate ? { toDate: query.toDate } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.limit ? { limit: query.limit } : {}),
    });
    // Exportar el registro también se anota (una vez, en la primera tanda).
    if (query.export && !query.cursor) {
      const { export: _export, limit: _limit, ...filters } = query;
      await this.service.recordRequired({
        superAdminId: actor.sub,
        action: 'admin.audit_log.exported',
        changes: { filters },
        ipAddress: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
      });
    }
    return {
      items: result.items.map(toSuperAdminAuditLogDto),
      nextCursor: result.nextCursor,
    };
  }
}

function toSuperAdminAuditLogDto(row: SuperAdminAuditLogDescribed): SuperAdminAuditLogDto {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    superAdminId: row.superAdminId,
    // La copia del momento de la acción; las entradas antiguas, la cuenta de hoy.
    superAdminEmail: row.actorEmail ?? row.superAdmin?.email ?? null,
    superAdminFullName: row.actorName ?? row.superAdmin?.fullName ?? null,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    targetTenantId: row.targetTenantId,
    changes:
      row.changes !== null && typeof row.changes === 'object' && !Array.isArray(row.changes)
        ? (row.changes as Record<string, unknown>)
        : null,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    targetName: row.targetName,
    targetTenantName: row.targetTenantName,
    targetTenantGone: row.targetTenantGone,
  };
}
