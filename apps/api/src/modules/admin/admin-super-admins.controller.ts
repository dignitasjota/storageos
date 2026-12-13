import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateSuperAdminSchema,
  ResetSuperAdminTwoFactorSchema,
  SetSuperAdminActiveSchema,
  SetSuperAdminOwnerSchema,
  SetSuperAdminRoleSchema,
  UpdateSuperAdminSchema,
  type SuperAdminAccountDetailDto,
  type SuperAdminDto,
  type SuperAdminEmailResultDto,
  type SuperAdminHandoverDto,
  type SuperAdminOpenSessionDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { readRefreshCookie } from '../../common/cookies/refresh-cookie';
import { Public } from '../../common/decorators/public.decorator';
import { Throttle2fa } from '../../common/decorators/throttle-presets';

import { AdminAuditRead } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SuperAdminAccountService } from './super-admin-account.service';
import { SuperAdminAuditService } from './super-admin-audit.service';
import { type HandoverResult, SuperAdminHandoverService } from './super-admin-handover.service';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminService } from './super-admin.service';

import type { Request } from 'express';

class CreateSuperAdminDto extends createZodDto(CreateSuperAdminSchema) {}
class UpdateSuperAdminDto extends createZodDto(UpdateSuperAdminSchema) {}
class SetSuperAdminActiveDto extends createZodDto(SetSuperAdminActiveSchema) {}
class SetSuperAdminRoleDto extends createZodDto(SetSuperAdminRoleSchema) {}
class ResetSuperAdminTwoFactorDto extends createZodDto(ResetSuperAdminTwoFactorSchema) {}
class SetSuperAdminOwnerDto extends createZodDto(SetSuperAdminOwnerSchema) {}

/**
 * Gestión de super admins. Solo el rol `superadmin` puede cambiar algo (el rol
 * `support` solo lee la lista).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/super-admins')
export class AdminSuperAdminsController {
  constructor(
    private readonly admins: SuperAdminService,
    private readonly audit: SuperAdminAuditService,
    private readonly sessionsService: SuperAdminSessionsService,
    private readonly handover: SuperAdminHandoverService,
    private readonly accounts: SuperAdminAccountService,
  ) {}

  @Get()
  async list(): Promise<SuperAdminDto[]> {
    return this.admins.list();
  }

  /** La ficha de una cuenta: actividad, dispositivos, 2FA y sus últimas acciones. */
  @AdminAuditRead('admin.super_admin.viewed', 'super_admin', { once: true })
  @RequireSuperadmin()
  @Get(':id')
  detail(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<SuperAdminAccountDetailDto> {
    return this.accounts.detail(id, actor.sub === id ? this.currentSessionId(req) : null);
  }

  @RequireSuperadmin()
  @Throttle2fa()
  @Post()
  async create(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Body() input: CreateSuperAdminDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto & SuperAdminEmailResultDto> {
    if (input.role === 'sales') {
      throw new BadRequestException({
        code: 'sales_role_locked',
        message: 'Los comerciales se dan de alta en «Equipo comercial»',
      });
    }
    await this.admins.assertActorPassword(actor.sub, input.actorPassword);
    const created = await this.admins.create({
      email: input.email,
      fullName: input.fullName,
      ...(input.password ? { password: input.password } : {}),
      ...(input.role ? { role: input.role } : {}),
    });
    // Antes del correo: si falla, el alta tiene que constar igual.
    await this.record(actor, req, 'admin.super_admin.created', created.id, {
      email: created.email,
      role: created.role,
      invited: !input.password,
    });
    return { ...created, ...(await this.admins.sendAccessEmail(created.id)) };
  }

  /** Lo que tiene a su nombre, para preguntar antes de desactivarla. */
  @RequireSuperadmin()
  @Get(':id/handover')
  handoverPreview(@Param('id', new ParseUUIDPipe()) id: string): Promise<SuperAdminHandoverDto> {
    return this.handover.preview(id);
  }

  @RequireSuperadmin()
  @Throttle2fa()
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateSuperAdminDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto & SuperAdminEmailResultDto> {
    if (input.email && input.email !== (await this.admins.findOrThrow(id)).email) {
      await this.admins.assertActorPassword(actor.sub, input.actorPassword);
    }
    const { admin, changes } = await this.admins.updateDetails({
      actorId: actor.sub,
      targetId: id,
      fullName: input.fullName,
      email: input.email,
    });
    let mail: SuperAdminEmailResultDto = { emailSent: false, emailError: null };
    if (Object.keys(changes).length > 0) {
      await this.record(actor, req, 'admin.super_admin.updated', id, {
        ...changes,
        role: admin.role,
      });
      if (changes.email) {
        await this.admins.notifyEmailChanged(changes.email.before, changes.email.after);
        // La invitación se envió a la dirección antigua: se manda a la nueva.
        if (admin.invitation) mail = await this.admins.resendInvitation(id);
      }
      if (changes.pendingEmail) mail = await this.admins.sendEmailConfirmation(id);
    }
    return { ...admin, ...mail };
  }

  /** Anula un cambio de email que aún no se ha confirmado. */
  @RequireSuperadmin()
  @Delete(':id/email-change')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancelEmailChange(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    const email = await this.admins.cancelEmailChange({ actorId: actor.sub, targetId: id });
    await this.record(actor, req, 'admin.super_admin.email_change_cancelled', id, { email });
  }

  /** Marca la cuenta propietaria (o la pasa a otra, si la tienes tú). */
  @RequireSuperadmin()
  @Throttle2fa()
  @Put(':id/owner')
  @HttpCode(HttpStatus.OK)
  async setOwner(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetSuperAdminOwnerDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    const result = await this.admins.setOwner({
      actorId: actor.sub,
      targetId: id,
      password: input.password,
    });
    if (result.changed) {
      await this.record(actor, req, 'admin.super_admin.owner_changed', id, {
        role: 'superadmin',
        previousOwnerId: result.previousOwnerId,
      });
    }
    return result.admin;
  }

  /** Cancela una invitación o borra una cuenta que nunca se ha usado. */
  @RequireSuperadmin()
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    const removed = await this.admins.remove({ actorId: actor.sub, targetId: id });
    await this.record(actor, req, 'admin.super_admin.deleted', id, {
      email: removed.email,
      role: removed.role,
      targetLabel: removed.fullName,
    });
  }

  @RequireSuperadmin()
  @Post(':id/resend-invitation')
  @HttpCode(HttpStatus.OK)
  async resendInvitation(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<SuperAdminEmailResultDto> {
    const result = await this.admins.resendInvitation(id);
    await this.record(actor, req, 'admin.super_admin.invitation_sent', id, {
      emailSent: result.emailSent,
    });
    return result;
  }

  @RequireSuperadmin()
  @Throttle2fa()
  @Patch(':id/active')
  @HttpCode(HttpStatus.OK)
  async setActive(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetSuperAdminActiveDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto & SuperAdminEmailResultDto> {
    const handoverToId = input.handoverToId ?? null;
    if (input.isActive) await this.admins.assertActorPassword(actor.sub, input.actorPassword);
    if (!input.isActive) await this.handover.assertSuccessor(id, handoverToId);
    const result = await this.admins.setActive({
      actorId: actor.sub,
      targetId: id,
      isActive: input.isActive,
    });
    const none: SuperAdminEmailResultDto = { emailSent: false, emailError: null };
    if (!result.changed) return { ...result.admin, ...none };
    // La cuenta ya está cambiada: si el traspaso falla, tiene que constar igual.
    let moved: HandoverResult | null = null;
    let failure: unknown = null;
    if (!input.isActive) {
      try {
        moved = await this.handover.apply({
          target: result.admin,
          toId: handoverToId,
          byId: actor.sub,
          removeFromAlerts: input.removeFromAlerts ?? false,
        });
      } catch (err) {
        failure = err;
      }
    }
    await this.record(
      actor,
      req,
      input.isActive ? 'admin.super_admin.reactivated' : 'admin.super_admin.deactivated',
      id,
      {
        isActive: input.isActive,
        previousActive: !input.isActive,
        role: result.admin.role,
        ...(input.isActive
          ? {}
          : {
              sessionsClosed: result.sessionsClosed,
              supportSessionsClosed: result.supportSessionsClosed,
              handoverToId,
              ...(moved ? { moved } : { handoverFailed: true }),
            }),
      },
    );
    if (failure) throw failure;
    const mail = input.isActive ? await this.admins.sendReactivationEmail(id) : none;
    return { ...result.admin, ...mail };
  }

  @RequireSuperadmin()
  @Throttle2fa()
  @Post(':id/reset-two-factor')
  @HttpCode(HttpStatus.OK)
  async resetTwoFactor(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ResetSuperAdminTwoFactorDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    const updated = await this.admins.resetTwoFactor({
      actorId: actor.sub,
      targetId: id,
      password: input.password,
    });
    await this.record(actor, req, 'admin.super_admin.two_factor_reset', id, {
      role: updated.role,
    });
    return updated;
  }

  @AdminAuditRead('admin.super_admin.sessions_viewed', 'super_admin', { once: true })
  @RequireSuperadmin()
  @Get(':id/sessions')
  sessions(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<SuperAdminOpenSessionDto[]> {
    return this.sessionsService.listOpen(id, actor.sub === id ? this.currentSessionId(req) : null);
  }

  /** Cierra una sola de sus sesiones. */
  @RequireSuperadmin()
  @Delete(':id/sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async closeSession(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.sessionsService.closeOwn(id, sessionId);
    await this.record(actor, req, 'admin.super_admin.sessions_closed', id, {
      revoked: 1,
      sessionId,
    });
  }

  /** Cierra todas sus sesiones, también el token que esté usando ahora. */
  @RequireSuperadmin()
  @Post(':id/revoke-sessions')
  @HttpCode(HttpStatus.OK)
  async revokeSessions(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ revoked: number }> {
    await this.admins.findOrThrow(id);
    const open = (await this.sessionsService.listOpen(id)).length;
    await this.sessionsService.revokeAll({ superAdminId: id, reason: 'logout_all' });
    await this.record(actor, req, 'admin.super_admin.sessions_closed', id, { revoked: open });
    return { revoked: open };
  }

  @RequireSuperadmin()
  @Throttle2fa()
  @Patch(':id/role')
  @HttpCode(HttpStatus.OK)
  async setRole(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetSuperAdminRoleDto,
    @Req() req: Request,
  ): Promise<SuperAdminDto> {
    if (input.role === 'superadmin') {
      await this.admins.assertActorPassword(actor.sub, input.actorPassword);
    }
    const result = await this.admins.setRole({
      actorId: actor.sub,
      targetId: id,
      role: input.role,
    });
    if (result.changed) {
      await this.record(actor, req, 'admin.super_admin.role_changed', id, {
        role: input.role,
        previousRole: result.previousRole,
      });
    }
    return result.admin;
  }

  private async record(
    actor: AuthenticatedSuperAdmin,
    req: Request,
    action: string,
    targetId: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      superAdminId: actor.sub,
      action,
      targetType: 'super_admin',
      targetId,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes,
    });
  }

  private currentSessionId(req: Request): string | null {
    const cookie = readRefreshCookie(req, 'super_admin_refresh');
    return (cookie ? this.sessionsService.parseRefreshToken(cookie)?.sessionId : null) ?? null;
  }
}
