import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AcceptInvitationSchema,
  type AuthSuccessResponse,
  type LoginRequires2faEnrolmentResponse,
  type InvitationDto,
  InviteUserSchema,
  type PublicInvitationDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { setTenantRefreshCookie } from '../../common/cookies/tenant-refresh-cookie';
import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ThrottleLinkView, ThrottleLogin } from '../../common/decorators/throttle-presets';
import { PanelOriginGuard } from '../../common/guards/panel-origin.guard';
import { isInstalledAppRequest } from '../../common/http/app-mode';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { InvitationsService } from './invitations.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { Request, Response } from 'express';

class InviteUserDto extends createZodDto(InviteUserSchema) {}
class AcceptInvitationDto extends createZodDto(AcceptInvitationSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(isInstalledAppRequest(req) ? { installedApp: true } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

@Controller('invitations')
export class InvitationsController {
  constructor(
    private readonly invitations: InvitationsService,
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @RequirePermission('users:read')
  @Get()
  async list(@CurrentUser() user: AuthenticatedUser): Promise<InvitationDto[]> {
    return this.invitations.list(user.tenantId);
  }

  @RequirePermission('users:manage')
  @Post()
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: InviteUserDto,
    @Req() req: Request,
  ): Promise<InvitationDto> {
    const inviter = await this.admin.user.findUniqueOrThrow({ where: { id: user.sub } });
    return this.invitations.create({
      tenantId: user.tenantId,
      inviterUserId: user.sub,
      inviterRole: user.role,
      inviterName: inviter.fullName,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('users:manage')
  @Post(':id/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.invitations.revoke({
      tenantId: user.tenantId,
      userId: user.sub,
      invitationId: id,
    });
  }

  @RequirePermission('users:manage')
  @Post(':id/resend')
  async resend(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<InvitationDto> {
    const inviter = await this.admin.user.findUniqueOrThrow({ where: { id: user.sub } });
    return this.invitations.resend({
      tenantId: user.tenantId,
      userId: user.sub,
      inviterRole: user.role,
      inviterName: inviter.fullName,
      invitationId: id,
      meta: extractMeta(req),
    });
  }

  // ============================== publicos =================================

  @Public()
  @ThrottleLinkView()
  @Get('token/:token')
  async findByToken(
    @Param('token') token: string,
    @Req() req: Request,
  ): Promise<PublicInvitationDto> {
    return this.invitations.findByToken(token, extractMeta(req));
  }

  @Public()
  @ThrottleLogin()
  @Post('token/:token/accept')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.OK)
  async accept(
    @Param('token') token: string,
    @Body() input: AcceptInvitationDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSuccessResponse | LoginRequires2faEnrolmentResponse> {
    const result = await this.invitations.accept(token, input, extractMeta(req));
    if ('refreshToken' in result) {
      setTenantRefreshCookie(res, this.config, result.refreshToken);
    }
    return result.body;
  }
}
