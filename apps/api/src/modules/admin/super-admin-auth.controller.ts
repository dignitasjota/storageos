import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import {
  ConfirmSuperAdminEmailSchema,
  SuperAdminChangePasswordSchema,
  SuperAdminForgotPasswordSchema,
  SuperAdminLoginSchema,
  SuperAdminResetPasswordSchema,
  SuperAdminTwoFactorChallengeSchema,
  SuperAdminTwoFactorDisableSchema,
  SuperAdminTwoFactorRegenerateSchema,
  SuperAdminTwoFactorVerifySchema,
  type SuperAdminDto,
  type SuperAdminOpenSessionDto,
  type SuperAdminLoginRequires2faResponse,
  type SuperAdminRecoveryCodesResponse,
  type SuperAdminRefreshResponse,
  type SuperAdminSessionDto,
  type SuperAdminSetup2faResponse,
  type SuperAdminTwoFactorStatusResponse,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  clearRefreshCookie,
  readRefreshCookie,
  setRefreshCookie,
} from '../../common/cookies/refresh-cookie';
import { Public } from '../../common/decorators/public.decorator';
import {
  Throttle2fa,
  ThrottleLogin,
  ThrottleRefresh,
  ThrottleRegister,
} from '../../common/decorators/throttle-presets';
import { respondThenRun } from '../../common/security/respond-then-run';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin, type AuthenticatedSuperAdmin } from './current-super-admin.decorator';
import { AllowWithoutTwoFactor, SalesAccess } from './require-superadmin.decorator';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminTwoFactorService } from './super-admin-two-factor.service';
import { SuperAdminService, type SuperAdminLoginMeta } from './super-admin.service';

import type { Env } from '../../config/env.schema';
import type { Request, Response } from 'express';

class ConfirmSuperAdminEmailDto extends createZodDto(ConfirmSuperAdminEmailSchema) {}
class SuperAdminLoginDto extends createZodDto(SuperAdminLoginSchema) {}
class SuperAdminChangePasswordDto extends createZodDto(SuperAdminChangePasswordSchema) {}
class SuperAdminForgotPasswordDto extends createZodDto(SuperAdminForgotPasswordSchema) {}
class SuperAdminResetPasswordDto extends createZodDto(SuperAdminResetPasswordSchema) {}
class SuperAdminTwoFactorVerifyDto extends createZodDto(SuperAdminTwoFactorVerifySchema) {}
class SuperAdminTwoFactorDisableDto extends createZodDto(SuperAdminTwoFactorDisableSchema) {}
class SuperAdminTwoFactorRegenerateDto extends createZodDto(SuperAdminTwoFactorRegenerateSchema) {}
class SuperAdminTwoFactorChallengeDto extends createZodDto(SuperAdminTwoFactorChallengeSchema) {}

/**
 * Nombre y path de la cookie de refresh del super admin.
 *
 * Path acotado a `/v1/admin` para que el navegador NO la mande con peticiones
 * a endpoints de tenant (`/v1/auth/*`). 🐛 Fix 2026-07-04: era `/admin`, pero
 * el API sirve bajo el prefijo de versión `/v1` (URI versioning) → por
 * path-matching de RFC 6265 la cookie NUNCA se adjuntaba a
 * `/v1/admin/auth/refresh` y el refresh silencioso del panel admin fallaba
 * siempre (cada recarga dura expulsaba al login). Si en un futuro se separa
 * el panel admin a otro subdominio, basta con cambiar este path o usar otro
 * dominio en `COOKIE_DOMAIN`.
 */
const REFRESH_COOKIE_NAME = 'super_admin_refresh';
const COOKIE_PATH = '/v1/admin';

/**
 * Auth del super admin.
 *
 * Diferencia clave con `AuthController` de tenant:
 *   - Refresh cookie acotada a path `/admin` y con `sameSite=strict`.
 *   - Login en dos pasos cuando hay 2FA (analogo al flujo de tenant pero
 *     con secret independiente y purpose='superadmin-2fa-pending').
 *   - Renovar y cerrar sesión comprueban el origen: los subdominios de los
 *     negocios son «el mismo sitio» que el API y `strict` no los separa.
 *   - Endpoints `2fa/*` montados aqui en lugar de en un controller aparte
 *     para mantener todas las rutas bajo `/admin/auth/*`.
 */
@ApiTags('Admin')
@AllowWithoutTwoFactor()
@SalesAccess()
@Controller('admin/auth')
export class SuperAdminAuthController {
  private readonly logger = new Logger(SuperAdminAuthController.name);

  constructor(
    private readonly admins: SuperAdminService,
    private readonly twoFactor: SuperAdminTwoFactorService,
    private readonly sessions: SuperAdminSessionsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ============================== login ====================================

  @Public()
  @ThrottleLogin()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() input: SuperAdminLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuperAdminSessionDto | SuperAdminLoginRequires2faResponse> {
    const result = await this.admins.login(input, this.extractMeta(req));
    if ('refreshToken' in result) {
      this.setRefreshCookie(res, result.refreshToken, result.refreshTtlSeconds);
    }
    return result.body;
  }

  // ============================ refresh ====================================

  @Public()
  @ThrottleRefresh()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuperAdminRefreshResponse> {
    this.assertPanelOrigin(req);
    const cookieValue = this.readRefreshCookie(req);
    if (!cookieValue) {
      throw new UnauthorizedException({
        code: 'refresh_required',
        message: 'Refresh requerido',
      });
    }
    const result = await this.admins.refreshAccessToken(cookieValue, this.extractMeta(req));
    this.setRefreshCookie(res, result.refreshToken, result.refreshTtlSeconds);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
    };
  }

  // ============================ logout =====================================

  @AdminAudit('admin.super_admin.logout')
  @Public()
  @UseGuards(AdminGuard)
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    this.assertPanelOrigin(req);
    const sessionId = this.currentSessionId(req);
    if (sessionId) {
      await this.sessions.revokeSession({ sessionId, superAdminId: admin.sub, reason: 'logout' });
    }
    // Los otros dispositivos sacan un token nuevo solos con su cookie de refresh.
    await this.sessions.invalidateAccessTokens(admin.sub);
    await this.sessions.endSupportSessions(admin.sub);
    this.clearRefreshCookie(res);
    this.logger.log(`admin.session.revoked adminId=${admin.sub} reason=logout`);
  }

  @AdminAudit('admin.super_admin.logout_all')
  @Public()
  @UseGuards(AdminGuard)
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.sessions.revokeAll({ superAdminId: admin.sub, reason: 'logout_all' });
    this.clearRefreshCookie(res);
  }

  // ============================== sesiones =================================

  @Public()
  @UseGuards(AdminGuard)
  @Get('sessions')
  sessionsList(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SuperAdminOpenSessionDto[]> {
    return this.sessions.listOpen(admin.sub, this.currentSessionId(req));
  }

  @Public()
  @UseGuards(AdminGuard)
  @AdminAudit('admin.super_admin.session_closed')
  @Post('sessions/revoke-others')
  @HttpCode(HttpStatus.OK)
  async revokeOtherSessions(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<{ revoked: number }> {
    return { revoked: await this.sessions.revokeOthers(admin.sub, this.currentSessionId(req)) };
  }

  @AdminAudit('admin.super_admin.session_closed', 'super_admin_session')
  @Public()
  @UseGuards(AdminGuard)
  @Delete('sessions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async closeSession(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.sessions.closeOwn(admin.sub, id);
  }

  // ============================ contraseña =================================

  /** Cierra todas las sesiones: hay que volver a entrar con la nueva. */
  @Public()
  @UseGuards(AdminGuard)
  @Throttle2fa()
  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: SuperAdminChangePasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.admins.changePassword(admin.sub, input, this.extractMeta(req));
    this.clearRefreshCookie(res);
  }

  /** Siempre 204: no dice si el email es de un super admin. */
  @Public()
  @ThrottleRegister()
  @Post('password/forgot')
  @HttpCode(HttpStatus.NO_CONTENT)
  forgotPassword(@Body() input: SuperAdminForgotPasswordDto, @Req() req: Request): void {
    const meta = this.extractMeta(req);
    respondThenRun(this.logger, 'admin-password-forgot', () =>
      this.admins.requestPasswordReset(input.email, meta),
    );
  }

  @Public()
  @ThrottleLogin()
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(
    @Body() input: SuperAdminResetPasswordDto,
    @Req() req: Request,
  ): Promise<void> {
    await this.admins.resetPassword(input, this.extractMeta(req));
  }

  /** El enlace que llega a la dirección nueva al cambiar el email de una cuenta. */
  @Public()
  @ThrottleLogin()
  @Post('email-change/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmEmailChange(
    @Body() input: ConfirmSuperAdminEmailDto,
    @Req() req: Request,
  ): Promise<void> {
    await this.admins.confirmEmailChange(input.token, this.extractMeta(req));
  }

  // ============================== me =======================================

  @Public()
  @UseGuards(AdminGuard)
  @Get('me')
  async me(@CurrentSuperAdmin() admin: AuthenticatedSuperAdmin): Promise<SuperAdminDto> {
    return this.admins.getById(admin.sub);
  }

  // ============================== 2FA ======================================

  @Public()
  @UseGuards(AdminGuard)
  @Get('2fa/status')
  async twoFactorStatus(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<SuperAdminTwoFactorStatusResponse> {
    return this.twoFactor.status(admin.sub);
  }

  @AdminAudit('admin.2fa.setup_started')
  @Public()
  @UseGuards(AdminGuard)
  @Post('2fa/setup')
  @HttpCode(HttpStatus.OK)
  async twoFactorSetup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<SuperAdminSetup2faResponse> {
    return this.twoFactor.setup(admin.sub);
  }

  @Public()
  @UseGuards(AdminGuard)
  @Post('2fa/verify')
  @HttpCode(HttpStatus.OK)
  async twoFactorVerify(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: SuperAdminTwoFactorVerifyDto,
    @Req() req: Request,
  ): Promise<SuperAdminRecoveryCodesResponse> {
    return this.twoFactor.verify(
      admin.sub,
      input.code,
      this.extractMeta(req),
      this.currentSessionId(req),
    );
  }

  @Public()
  @UseGuards(AdminGuard)
  @Throttle2fa()
  @Post('2fa/disable')
  @HttpCode(HttpStatus.NO_CONTENT)
  async twoFactorDisable(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: SuperAdminTwoFactorDisableDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.twoFactor.disable(admin.sub, input.password, this.extractMeta(req));
    // Tras desactivar 2FA revocamos todas las sesiones (incluida la actual).
    // El cliente tendra que volver a loguear: limpiamos cookie.
    this.clearRefreshCookie(res);
  }

  @Public()
  @UseGuards(AdminGuard)
  @Throttle2fa()
  @Post('2fa/recovery-codes/regenerate')
  @HttpCode(HttpStatus.OK)
  async twoFactorRegenerate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: SuperAdminTwoFactorRegenerateDto,
    @Req() req: Request,
  ): Promise<SuperAdminRecoveryCodesResponse> {
    return this.twoFactor.regenerateRecoveryCodes(admin.sub, input.password, this.extractMeta(req));
  }

  @Public()
  @Throttle2fa()
  @Post('2fa/challenge')
  @HttpCode(HttpStatus.OK)
  async twoFactorChallenge(
    @Body() input: SuperAdminTwoFactorChallengeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuperAdminSessionDto> {
    const result = await this.twoFactor.challenge(
      input.pendingToken,
      input.code,
      this.extractMeta(req),
    );
    this.setRefreshCookie(res, result.refreshToken, result.refreshTtlSeconds);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      admin: result.admin,
    };
  }

  // ------------------------- helpers privados ------------------------------

  private extractMeta(req: Request): SuperAdminLoginMeta {
    const ua = req.header('user-agent');
    const ip = req.ip;
    return {
      ...(ua ? { userAgent: ua } : {}),
      ...(ip ? { ipAddress: ip } : {}),
    };
  }

  /** La sesión de este navegador, según su cookie. */
  private currentSessionId(req: Request): string | null {
    const cookie = this.readRefreshCookie(req);
    return (cookie ? this.sessions.parseRefreshToken(cookie)?.sessionId : null) ?? null;
  }

  /**
   * Una petición de navegador con la cookie del panel solo vale desde el panel.
   * CORS admite los subdominios y dominios de los negocios con credenciales: un
   * script en la web de uno podría sacar un token de super admin. Sin cabecera
   * `Origin` (no es un navegador) no hay cookie que robar.
   */
  private assertPanelOrigin(req: Request): void {
    const origin = req.header('origin');
    if (!origin) return;
    const allowed = [
      ...this.config.get('ALLOWED_ORIGINS', { infer: true }),
      new URL(this.config.get('WEB_BASE_URL', { infer: true })).origin,
    ];
    if (!allowed.includes(origin)) {
      throw new ForbiddenException({
        code: 'origin_not_allowed',
        message: 'Origen no permitido',
      });
    }
  }

  private readRefreshCookie(req: Request): string | undefined {
    return readRefreshCookie(req, REFRESH_COOKIE_NAME);
  }

  private setRefreshCookie(res: Response, token: string, ttlSeconds: number): void {
    setRefreshCookie(res, token, {
      name: REFRESH_COOKIE_NAME,
      path: COOKIE_PATH,
      secure: this.config.get('COOKIE_SECURE', { infer: true }),
      // `strict` para el super admin: la cookie nunca debe acompañar
      // cross-site requests; el panel admin se sirve desde el mismo origen.
      sameSite: 'strict',
      maxAgeSeconds: ttlSeconds,
    });
  }

  private clearRefreshCookie(res: Response): void {
    clearRefreshCookie(res, { name: REFRESH_COOKIE_NAME, path: COOKIE_PATH });
  }
}
