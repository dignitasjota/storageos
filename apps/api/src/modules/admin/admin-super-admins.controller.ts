import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateSuperAdminSchema,
  SetSuperAdminActiveSchema,
  SetSuperAdminRoleSchema,
  type SuperAdminDto,
  type SuperAdminOpenSessionDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit, AdminAuditRead } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SuperAdminAuditService } from './super-admin-audit.service';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminService } from './super-admin.service';

import type { Request } from 'express';

class CreateSuperAdminDto extends createZodDto(CreateSuperAdminSchema) {}
class SetSuperAdminActiveDto extends createZodDto(SetSuperAdminActiveSchema) {}
class SetSuperAdminRoleDto extends createZodDto(SetSuperAdminRoleSchema) {}

/**
 * Gestión de super admins (listar, crear, activar/desactivar). Solo el rol
 * `superadmin` puede crear o desactivar (el rol `support` solo lee).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/super-admins')
export class AdminSuperAdminsController {
  constructor(
    private readonly admins: SuperAdminService,
    private readonly audit: SuperAdminAuditService,
    private readonly sessionsService: SuperAdminSessionsService,
  ) {}

  @Get()
  async list(): Promise<SuperAdminDto[]> {
    return this.admins.list();
  }

  @RequireSuperadmin()
  @Post()
  async create(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Body() input: CreateSuperAdminDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    if (input.role === 'sales') {
      throw new BadRequestException({
        code: 'sales_role_locked',
        message: 'Los comerciales se dan de alta en «Equipo comercial»',
      });
    }
    const created = await this.admins.create({
      email: input.email,
      fullName: input.fullName,
      ...(input.password ? { password: input.password } : {}),
      ...(input.role ? { role: input.role } : {}),
    });
    await this.audit.record({
      superAdminId: actor.sub,
      action: 'admin.super_admin.created',
      targetType: 'super_admin',
      targetId: created.id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { email: created.email, role: created.role, invited: !input.password },
    });
    return created;
  }

  @RequireSuperadmin()
  @Patch(':id/active')
  @HttpCode(HttpStatus.OK)
  async setActive(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetSuperAdminActiveDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    const updated = await this.admins.setActive({
      actorId: actor.sub,
      targetId: id,
      isActive: input.isActive,
    });
    await this.audit.record({
      superAdminId: actor.sub,
      action: input.isActive ? 'admin.super_admin.reactivated' : 'admin.super_admin.deactivated',
      targetType: 'super_admin',
      targetId: id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { isActive: input.isActive },
    });
    return updated;
  }

  @AdminAuditRead('admin.super_admin.sessions_viewed', 'super_admin', { once: true })
  @RequireSuperadmin()
  @Get(':id/sessions')
  sessions(@Param('id', new ParseUUIDPipe()) id: string): Promise<SuperAdminOpenSessionDto[]> {
    return this.sessionsService.listOpen(id);
  }

  /** Cierra todas sus sesiones, también el token que esté usando ahora. */
  @RequireSuperadmin()
  @AdminAudit('admin.super_admin.sessions_closed')
  @Post(':id/revoke-sessions')
  @HttpCode(HttpStatus.OK)
  async revokeSessions(@Param('id', new ParseUUIDPipe()) id: string): Promise<{ revoked: number }> {
    return {
      revoked: await this.sessionsService.revokeAll({ superAdminId: id, reason: 'logout_all' }),
    };
  }

  @RequireSuperadmin()
  @Patch(':id/role')
  @HttpCode(HttpStatus.OK)
  async setRole(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetSuperAdminRoleDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    const previousRole = (await this.admins.list()).find((a) => a.id === id)?.role ?? null;
    const updated = await this.admins.setRole({
      actorId: actor.sub,
      targetId: id,
      role: input.role,
    });
    await this.audit.record({
      superAdminId: actor.sub,
      action: 'admin.super_admin.role_changed',
      targetType: 'super_admin',
      targetId: id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { role: input.role, previousRole },
    });
    return updated;
  }
}
