import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ListImpersonationLogsSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminImpersonationAuditService } from './admin-impersonation-audit.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';

import type {
  AdminImpersonationActivityDto,
  AdminImpersonationSessionDto,
} from '@storageos/shared';
import type { Request } from 'express';

class ListImpersonationLogsDto extends createZodDto(ListImpersonationLogsSchema) {}

/** Auditoría de las sesiones de impersonación + su actividad. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/impersonation-logs')
export class AdminImpersonationAuditController {
  constructor(private readonly audit: AdminImpersonationAuditService) {}

  @Get()
  async list(
    @Query() query: ListImpersonationLogsDto,
  ): Promise<{ items: AdminImpersonationSessionDto[]; nextCursor: string | null }> {
    return this.audit.listSessions(query);
  }

  @Get(':id/activity')
  async activity(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<AdminImpersonationActivityDto[]> {
    return this.audit.getActivity(id);
  }

  /**
   * Corta a la vez todas las sesiones abiertas (un superadmin) o las propias
   * (el resto). Las de la cuenta de demostración no se tocan: son de los
   * comerciales enseñando datos inventados.
   */
  @Post('revoke-all')
  @HttpCode(HttpStatus.OK)
  async revokeAll(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<{ closed: number }> {
    return this.audit.revokeAll({
      superAdminId: admin.sub,
      role: admin.role,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  /**
   * Kill switch: corta una sesión de impersonación en curso (el JWT ya
   * emitido deja de ser válido en la siguiente request, ver `JwtStrategy`).
   * Un superadmin corta cualquiera; el resto, solo las que abrió él.
   */
  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  async revoke(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<AdminImpersonationSessionDto> {
    return this.audit.revoke(id, {
      superAdminId: admin.sub,
      role: admin.role,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }
}
