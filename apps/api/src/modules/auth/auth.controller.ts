import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  Logger,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import {
  type AuthSuccessResponse,
  ForgotPasswordSchema,
  type LoginRequires2faEnrolmentResponse,
  type LoginRequires2faResponse,
  LoginSchema,
  type MeResponse,
  type RefreshSuccessResponse,
  type RegisterPendingResponse,
  RegisterSchema,
  ForgotTenantSchema,
  ResendVerificationSchema,
  ResetPasswordSchema,
  VerifyEmailSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  clearTenantRefreshCookie,
  readTenantRefreshCookie,
  setTenantRefreshCookie,
} from '../../common/cookies/tenant-refresh-cookie';
import { AllowWhileAppLocked } from '../../common/decorators/allow-while-app-locked.decorator';
import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import {
  ThrottleLogin,
  ThrottleRefresh,
  ThrottleRegister,
} from '../../common/decorators/throttle-presets';
import { PanelOriginGuard } from '../../common/guards/panel-origin.guard';
import { isInstalledAppRequest } from '../../common/http/app-mode';
import { respondThenRun } from '../../common/security/respond-then-run';

import { AuthService, type RequestMeta, TWO_FACTOR_ENROLMENT_REQUIRED } from './auth.service';
import { TokensService } from './tokens.service';

import type { Env } from '../../config/env.schema';
import type { Request, Response } from 'express';

class RegisterDto extends createZodDto(RegisterSchema) {}
class LoginDto extends createZodDto(LoginSchema) {}
class VerifyEmailDto extends createZodDto(VerifyEmailSchema) {}
class ResendVerificationDto extends createZodDto(ResendVerificationSchema) {}
class ForgotTenantDto extends createZodDto(ForgotTenantSchema) {}
class ForgotPasswordDto extends createZodDto(ForgotPasswordSchema) {}
class ResetPasswordDto extends createZodDto(ResetPasswordSchema) {}

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly tokens: TokensService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Public()
  @ThrottleRegister()
  @Post('register')
  async register(
    @Body() input: RegisterDto,
    @Req() req: Request,
  ): Promise<RegisterPendingResponse> {
    // No setea cookie: el usuario tiene que verificar su email primero.
    return this.authService.register(input, this.extractMeta(req));
  }

  @Public()
  @ThrottleLogin()
  @Post('login')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() input: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSuccessResponse | LoginRequires2faResponse | LoginRequires2faEnrolmentResponse> {
    const result = await this.authService.login(input, this.extractMeta(req));
    if ('refreshToken' in result) {
      setTenantRefreshCookie(res, this.config, result.refreshToken);
    }
    return result.body;
  }

  @Public()
  @ThrottleRefresh()
  @Post('refresh')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RefreshSuccessResponse> {
    const cookieValue = readTenantRefreshCookie(req);
    if (!cookieValue) {
      throw new UnauthorizedException('Refresh requerido');
    }
    let result: Awaited<ReturnType<AuthService['refresh']>>;
    try {
      result = await this.authService.refresh(cookieValue, this.extractMeta(req));
    } catch (err) {
      // Falta activar la verificación en dos pasos: la sesión ya no vale y la
      // cookie se borra para que no se vuelva a presentar.
      if (
        err instanceof ForbiddenException &&
        (err.getResponse() as { code?: string }).code === TWO_FACTOR_ENROLMENT_REQUIRED
      ) {
        clearTenantRefreshCookie(res, this.config);
      }
      throw err;
    }
    setTenantRefreshCookie(res, this.config, result.refreshToken);
    return result.body;
  }

  @Public()
  @ThrottleRefresh()
  @Post('verify-email')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.OK)
  async verifyEmail(
    @Body() input: VerifyEmailDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSuccessResponse | LoginRequires2faResponse | LoginRequires2faEnrolmentResponse> {
    const result = await this.authService.verifyEmail(input, this.extractMeta(req));
    if ('refreshToken' in result) {
      setTenantRefreshCookie(res, this.config, result.refreshToken);
    }
    return result.body;
  }

  @Public()
  @ThrottleRegister()
  @Post('resend-verification')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resendVerification(
    @Body() input: ResendVerificationDto,
    @Req() req: Request,
  ): Promise<void> {
    const meta = this.extractMeta(req);
    respondThenRun(this.logger, 'resend-verification', () =>
      this.authService.resendVerification(input, meta),
    );
  }

  @Public()
  @ThrottleRegister()
  @Post('forgot-tenant')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotTenant(@Body() input: ForgotTenantDto, @Req() req: Request): Promise<void> {
    const meta = this.extractMeta(req);
    respondThenRun(this.logger, 'forgot-tenant', () =>
      this.authService.sendTenantReminder(input, meta),
    );
  }

  @Public()
  @ThrottleRegister()
  @Post('password/forgot')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotPassword(@Body() input: ForgotPasswordDto, @Req() req: Request): Promise<void> {
    const meta = this.extractMeta(req);
    respondThenRun(this.logger, 'password-forgot', () =>
      this.authService.forgotPassword(input, meta),
    );
  }

  @Public()
  @ThrottleLogin()
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(@Body() input: ResetPasswordDto, @Req() req: Request): Promise<void> {
    await this.authService.resetPassword(input, this.extractMeta(req));
  }

  @AllowWhileAppLocked()
  @Post('logout')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const cookieValue = readTenantRefreshCookie(req);
    if (cookieValue) {
      const parsed = this.tokens.parseRefreshToken(cookieValue);
      if (parsed && parsed.tenantId === user.tenantId) {
        await this.authService.logout({
          tenantId: user.tenantId,
          userId: user.sub,
          sessionId: parsed.sessionId,
        });
      }
    }
    clearTenantRefreshCookie(res, this.config);
  }

  @AllowWhileAppLocked()
  @Post('logout-all')
  @UseGuards(PanelOriginGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.authService.logoutAll({
      tenantId: user.tenantId,
      userId: user.sub,
    });
    clearTenantRefreshCookie(res, this.config);
  }

  @AllowWhileAppLocked()
  @Get('me')
  async me(@CurrentUser() user: AuthenticatedUser): Promise<MeResponse> {
    const me = await this.authService.me({ tenantId: user.tenantId, userId: user.sub });
    if (!user.impersonation) return me;
    // Impersonación: el panel ve lo que permite el token (en solo lectura,
    // los permisos de `readonly`), no los del propietario.
    return {
      ...me,
      ...(user.permissions ? { permissions: user.permissions } : {}),
      impersonation: {
        expiresAt: user.impersonation.expiresAt.toISOString(),
        readOnly: user.impersonation.readOnly,
      },
    };
  }

  // -------------------------- helpers privados -----------------------------

  private extractMeta(req: Request): RequestMeta {
    const ua = req.header('user-agent');
    const ip = req.ip;
    return {
      ...(ua ? { userAgent: ua } : {}),
      ...(isInstalledAppRequest(req) ? { installedApp: true } : {}),
      ...(ip ? { ipAddress: ip } : {}),
    };
  }
}
