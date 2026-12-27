import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import {
  DEFAULT_INVOICE_SERIES,
  DEFAULT_TRIAL_PLAN_SLUG,
  effectiveFeaturesFromList,
  isReservedTenantSlug,
  permissionsForRole,
  RESERVED_TENANT_SLUG_MESSAGE,
  resolvePlanFeatures,
  twoFactorRequiredFor,
} from '@storageos/shared';

import {
  PLATFORM_TENANT_REGISTERED,
  type PlatformTenantRegisteredEvent,
} from '../../common/platform-lead-events';
import { ensureCurrentLegalVersion } from '../../common/platform-legal';
import { verifyAgainstDummyHash } from '../../common/security/dummy-password';
import { respondThenRun } from '../../common/security/respond-then-run';
import { recordTeamActivityDay } from '../../common/team-activity';
import { escapeHtml } from '../../common/tenant-email-layout';
import { liveOverrideWhere } from '../../common/tenant-features';
import {
  tenantTwoFactorPolicy,
  twoFactorEnrolmentIfRequired,
  twoFactorSubjectOf,
  TWO_FACTOR_POLICY_SELECT,
} from '../../common/two-factor-policy';
import { BUILTIN_TEMPLATES } from '../communications/builtin-templates';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { EmailService } from '../email/email.service';
import { AccountReadyEmail } from '../email/templates/account-ready-email';
import { PasswordResetEmail } from '../email/templates/password-reset-email';
import { VerificationEmail } from '../email/templates/verification-email';
import {
  ACCOUNT_LOCK_MINUTES,
  ACCOUNT_MAX_ATTEMPTS,
  AccountThrottleService,
  type AccountRef,
} from '../security-events/account-throttle.service';
import { SecurityBlocksService } from '../security-events/security-blocks.service';
import { SecurityEventsService } from '../security-events/security-events.service';

import { AuditService } from './audit.service';
import { PasswordResetTokensService } from './password-reset-tokens.service';
import { sessionFamily } from './session-family';
import { SessionsService } from './sessions.service';
import { liveFacilityScope } from './strategies/jwt.strategy';
import { TokensService } from './tokens.service';
import { VerificationTokensService } from './verification-tokens.service';

import type { Env } from '../../config/env.schema';
import type { SubscriptionPlan, Tenant, TenantSubscription, User } from '@storageos/database';
import type { ForgotTenantInput, TenantFeature } from '@storageos/shared';
import type {
  AuthSuccessResponse,
  ForgotPasswordInput,
  LoginInput,
  LoginRequires2faEnrolmentResponse,
  LoginRequires2faResponse,
  MeResponse,
  Permission,
  RefreshSuccessResponse,
  RegisterInput,
  RegisterPendingResponse,
  ResendVerificationInput,
  ResetPasswordInput,
  SubscriptionDto,
  TenantDto,
  UserDto,
  UserRole,
  VerifyEmailInput,
} from '@storageos/shared';

/** Metadatos opcionales del request, propagados a sessions + audit logs. */
/** Código del 403 de la renovación cuando falta activar la verificación en dos pasos. */
export const TWO_FACTOR_ENROLMENT_REQUIRED = 'two_factor_enrolment_required';

export interface RequestMeta {
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
  /** Petición desde la app instalada en el móvil (cabecera `X-App-Mode: installed`). */
  installedApp?: boolean | undefined;
}

/** Resultado de los flujos que emiten cookie + body distintos. */
export interface AuthFlowResult<TBody> {
  body: TBody;
  refreshToken: string;
}

/** Evento interno: el propietario acaba de activar su cuenta. */
export const TENANT_OWNER_VERIFIED = 'tenant.owner_verified';

/** Si un correo salió y, si no, por qué (dirección bloqueada o de ejemplo). */
export interface EmailDelivery {
  sent: boolean;
  reason: string | null;
}

function deliveryOf(result: { suppressed?: string | null | undefined }): EmailDelivery {
  return result.suppressed
    ? { sent: false, reason: result.suppressed }
    : { sent: true, reason: null };
}

const TRIAL_DAYS = 30;
const TRIAL_PLAN_SLUG = DEFAULT_TRIAL_PLAN_SLUG;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly tokens: TokensService,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly verificationTokens: VerificationTokensService,
    private readonly passwordResetTokens: PasswordResetTokensService,
    private readonly config: ConfigService<Env, true>,
    private readonly securityEvents: SecurityEventsService,
    private readonly blocks: SecurityBlocksService,
    private readonly events: EventEmitter2,
    private readonly accountThrottle: AccountThrottleService,
  ) {}

  // Nota: `login_failed_throttled`, `register_throttled` y
  //   `password_reset_throttled` los persiste `SecurityThrottlerGuard`
  //   (extiende `ThrottlerGuard`) cuando el rate-limit corta el request,
  //   no este service.

  // ============================ register ===================================

  async register(input: RegisterInput, meta: RequestMeta): Promise<RegisterPendingResponse> {
    await this.blocks.assertAllowed({
      email: input.email,
      ...meta,
      error: new ForbiddenException({
        code: 'registration_unavailable',
        message: 'No se puede completar el registro',
      }),
    });
    // El plan elegido, si se ofrece; si no (oculto o desactivado), el de siempre.
    const chosen = input.planSlug
      ? await this.admin.subscriptionPlan.findFirst({
          where: { slug: input.planSlug, isActive: true, isPublic: true },
          select: { slug: true },
        })
      : null;
    const { tenant, user, subscription, plan } = await this.createTenantAccount({
      tenantName: input.tenantName,
      ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
      email: input.email,
      fullName: input.fullName,
      passwordHash: await argonHash(input.password),
      planSlug: chosen?.slug ?? TRIAL_PLAN_SLUG,
      trialDays: TRIAL_DAYS,
      emailVerified: false,
    });
    // De dónde vino el alta y por qué página entró (SEO Avanzado cuenta las de
    // Google) y, con «Aceptar todas», su GA4 de trasteros.pro: el servidor manda
    // `sign_up` y `email_verified` (Measurement Protocol).
    if (input.utmSource || input.landingPath || input.ga4) {
      await this.admin.tenant.update({
        where: { id: tenant.id },
        data: {
          signupUtmSource: input.utmSource?.trim() || null,
          signupUtmMedium: input.utmMedium?.trim() || null,
          signupUtmCampaign: input.utmCampaign?.trim() || null,
          signupLandingPath: input.landingPath?.trim() || null,
          signupGa4ClientId: input.ga4?.clientId ?? null,
          signupGa4SessionId: input.ga4?.sessionId ?? null,
        },
      });
    }
    const termsHash = await this.recordTermsAcceptance(tenant.id, user.id, meta);

    // Token de verificacion + email. El tenant + usuario YA estan creados
    // (commit de la $transaction de arriba), asi que un fallo de email NO debe
    // tumbar el alta con 500 ni dejar la cuenta huerfana: lo registramos y
    // seguimos. El usuario puede pedir el reenvio en POST /auth/resend-verification
    // una vez el proveedor de email este operativo.
    try {
      await this.sendVerificationEmail(tenant, user);
    } catch (err) {
      this.logger.error(
        `[register] tenant ${tenant.slug} creado pero fallo el email de verificacion ` +
          `(${err instanceof Error ? err.message : String(err)}); el usuario podra reenviar`,
      );
    }

    // Su lead en el panel admin (el que ya había con su email o uno nuevo).
    await this.events
      .emitAsync(PLATFORM_TENANT_REGISTERED, {
        tenantId: tenant.id,
        tenantName: tenant.name,
        email: user.email,
        fullName: user.fullName,
        source: 'signup',
        leadId: null,
        superAdminId: null,
        utmSource: input.utmSource ?? null,
        utmMedium: input.utmMedium ?? null,
        utmCampaign: input.utmCampaign ?? null,
        salesCode: input.salesCode ?? null,
        salesCodeFrom: input.salesCodeFrom ?? null,
      } satisfies PlatformTenantRegisteredEvent)
      .catch((err: unknown) =>
        this.logger.warn(`[register] lead del tenant ${tenant.slug}: ${String(err)}`),
      );

    await this.audit.write({
      tenantId: tenant.id,
      userId: user.id,
      action: 'auth.register',
      entityType: 'Tenant',
      entityId: tenant.id,
      changes: { name: tenant.name, slug: tenant.slug, ownerId: user.id, termsHash },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return {
      user: this.toUserDto(user),
      tenant: this.toTenantDto(tenant),
      subscription: this.toSubscriptionDto(subscription, plan.slug),
      requiresEmailVerification: true,
    };
  }

  // ============================== login ====================================

  async login(
    input: LoginInput,
    meta: RequestMeta,
  ): Promise<
    | AuthFlowResult<AuthSuccessResponse>
    | { body: LoginRequires2faResponse }
    | { body: LoginRequires2faEnrolmentResponse }
  > {
    await this.blocks.assertAllowed({
      email: input.email,
      tenantSlug: input.tenantSlug,
      ...meta,
      password: input.password,
    });
    const account: AccountRef = {
      surface: 'team',
      tenantSlug: input.tenantSlug,
      email: input.email,
      ...meta,
    };
    const { locking } = await this.accountThrottle.attempt(account);
    const tenant = await this.admin.tenant.findUnique({ where: { slug: input.tenantSlug } });
    if (!tenant || tenant.deletedAt) {
      // Sin tenant_id: el evento no puede ir a audit_logs. Lo persistimos
      // en `security_events` (tabla global) para deteccion de scanning.
      await this.securityEvents.record({
        eventType: 'login_failed_tenant_not_found',
        emailAttempted: input.email,
        tenantSlugAttempted: input.tenantSlug,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      await verifyAgainstDummyHash(input.password); // mismo coste que un login real
      throw new UnauthorizedException('Credenciales invalidas');
    }

    const user = await this.admin.user.findUnique({
      where: { tenantId_email: { tenantId: tenant.id, email: input.email } },
    });
    if (!user) {
      await this.audit.write({
        tenantId: tenant.id,
        userId: null,
        action: 'auth.login.failed',
        entityType: 'User',
        entityId: null,
        changes: { reason: 'unknown_email', email: input.email },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      });
      await this.securityEvents.record({
        eventType: 'login_failed_email_not_found',
        emailAttempted: input.email,
        tenantSlugAttempted: input.tenantSlug,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      await verifyAgainstDummyHash(input.password); // mismo coste que un login real
      throw new UnauthorizedException('Credenciales invalidas');
    }

    const passwordOk = await argonVerify(user.passwordHash, input.password);
    if (!passwordOk) {
      await this.audit.write({
        tenantId: tenant.id,
        userId: user.id,
        action: 'auth.login.failed',
        entityType: 'User',
        entityId: user.id,
        changes: { reason: 'wrong_password' },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      });
      await this.securityEvents.record({
        eventType: 'login_failed_wrong_password',
        emailAttempted: input.email,
        tenantSlugAttempted: input.tenantSlug,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      if (locking && user.isActive) await this.noticeAccountLocked(account, user, tenant);
      throw new UnauthorizedException('Credenciales invalidas');
    }
    await this.accountThrottle.clear(account);

    if (!user.isActive) {
      throw new ForbiddenException({
        message: 'Cuenta desactivada',
        code: 'account_disabled',
      });
    }

    if (!user.emailVerifiedAt) {
      await this.audit.write({
        tenantId: tenant.id,
        userId: user.id,
        action: 'auth.login.failed',
        entityType: 'User',
        entityId: user.id,
        changes: { reason: 'email_not_verified' },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      });
      throw new ForbiddenException({
        message: 'Email no verificado',
        code: 'email_not_verified',
      });
    }

    const subscription = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: tenant.id },
      include: { plan: true },
    });
    if (!subscription) {
      this.logger.error(`Tenant ${tenant.id} sin suscripcion`);
      throw new InternalServerErrorException('Configuracion del tenant incompleta');
    }

    // 2FA: si esta activo, NO emitimos sesion todavia. Devolvemos un
    // pendingToken corto y el frontend debe llamar a /auth/2fa/challenge.
    if (user.twoFactorEnabled) {
      const { token: pendingToken, expiresIn } = await this.tokens.sign2faPending(
        user.id,
        tenant.id,
      );
      return {
        body: {
          requires2fa: true,
          pendingToken,
          expiresIn,
        },
      };
    }

    // Regla de la verificación en dos pasos del negocio (propietarios y
    // gestores, todo el equipo o roles a medida concretos). Si se le exige a
    // esta persona y no la tiene, NO emitimos tokens; devolvemos un
    // `enrolmentToken` para forzar el setup.
    const enrolment = await twoFactorEnrolmentIfRequired(
      { admin: this.admin, tokens: this.tokens, audit: this.audit },
      user,
      tenant,
      meta,
    );
    if (enrolment) return { body: enrolment };

    await this.admin.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    await this.audit.write({
      tenantId: tenant.id,
      userId: user.id,
      action: 'auth.login.success',
      entityType: 'User',
      entityId: user.id,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return this.emitAuthSuccess(user, tenant, subscription, subscription.plan.slug, meta);
  }

  /**
   * Completa el login tras superar el challenge 2FA. Asume que el caller ya
   * verifico el codigo TOTP o recovery; aqui solo emitimos la sesion real
   * y actualizamos `lastLoginAt` + audit log.
   */
  async completeLoginAfter2fa(
    userId: string,
    tenantId: string,
    meta: RequestMeta,
  ): Promise<AuthFlowResult<AuthSuccessResponse>> {
    const user = await this.admin.user.findUnique({ where: { id: userId } });
    if (!user || user.tenantId !== tenantId || !user.isActive || !user.emailVerifiedAt) {
      throw new UnauthorizedException('Credenciales invalidas');
    }
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new UnauthorizedException('Credenciales invalidas');
    }
    const subscription = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: true },
    });
    if (!subscription) {
      throw new InternalServerErrorException('Configuracion del tenant incompleta');
    }
    await this.admin.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });
    await this.audit.write({
      tenantId,
      userId: user.id,
      action: 'auth.login.success',
      entityType: 'User',
      entityId: user.id,
      changes: { method: '2fa' },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.emitAuthSuccess(user, tenant, subscription, subscription.plan.slug, meta);
  }

  /**
   * Completa el login tras superar el enrolment 2FA forzoso. Reutiliza la
   * misma logica de carga + audit log que `completeLoginAfter2fa`, pero
   * con un `action` distinto en el audit log para diferenciar el flujo.
   */
  async completeLoginAfterEnrolment(
    userId: string,
    tenantId: string,
    meta: RequestMeta,
  ): Promise<AuthFlowResult<AuthSuccessResponse>> {
    const user = await this.admin.user.findUnique({ where: { id: userId } });
    if (!user || user.tenantId !== tenantId || !user.isActive || !user.emailVerifiedAt) {
      throw new UnauthorizedException('Credenciales invalidas');
    }
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new UnauthorizedException('Credenciales invalidas');
    }
    const subscription = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: true },
    });
    if (!subscription) {
      throw new InternalServerErrorException('Configuracion del tenant incompleta');
    }
    await this.admin.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });
    await this.audit.write({
      tenantId,
      userId: user.id,
      action: 'auth.login.success',
      entityType: 'User',
      entityId: user.id,
      changes: { method: '2fa_enrolment_required' },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.emitAuthSuccess(user, tenant, subscription, subscription.plan.slug, meta);
  }

  // ============================ refresh ====================================

  async refresh(
    refreshToken: string,
    meta: RequestMeta,
  ): Promise<AuthFlowResult<RefreshSuccessResponse>> {
    // Una IP bloqueada tampoco renueva la sesión que ya tuviera.
    await this.blocks.assertAllowed({
      ...meta,
      error: new UnauthorizedException('Refresh invalido'),
    });
    const result = await this.sessions.rotate({
      refreshToken,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      installedApp: meta.installedApp,
    });

    const user = await this.admin.user.findUnique({ where: { id: result.userId } });
    if (!user || !user.isActive || !user.emailVerifiedAt) {
      await this.sessions.revoke({
        tenantId: result.tenantId,
        sessionId: result.session.id,
        reason: 'logout',
      });
      throw new UnauthorizedException('Cuenta no disponible');
    }
    if (await this.blocks.isBlocked({ email: user.email, ...meta })) {
      await this.sessions.revoke({
        tenantId: result.tenantId,
        sessionId: result.session.id,
        reason: 'logout',
      });
      throw new UnauthorizedException('Refresh invalido');
    }

    // La política de verificación en dos pasos también se aplica al renovar:
    // si el negocio se la exige a esta persona y no la tiene, la sesión no
    // continúa hasta que la active.
    if (!user.twoFactorEnabled) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: result.tenantId },
        select: TWO_FACTOR_POLICY_SELECT,
      });
      if (
        tenant &&
        twoFactorRequiredFor(
          tenantTwoFactorPolicy(tenant),
          await twoFactorSubjectOf(this.admin, user),
        )
      ) {
        await this.sessions.revoke({
          tenantId: result.tenantId,
          sessionId: result.session.id,
          reason: 'logout',
        });
        const { token: enrolmentToken, expiresIn } = await this.tokens.sign2faEnrolmentRequired(
          user.id,
          result.tenantId,
          user.role as UserRole,
        );
        throw new ForbiddenException({
          code: TWO_FACTOR_ENROLMENT_REQUIRED,
          message:
            'Tu empresa exige la verificación en dos pasos. Actívala para seguir usando el panel.',
          details: { enrolmentToken, expiresIn },
        });
      }
    }

    await recordTeamActivityDay(this.admin, user);

    await this.audit.write({
      tenantId: result.tenantId,
      userId: result.userId,
      action: 'auth.refresh',
      entityType: 'Session',
      entityId: result.session.id,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    const { token: accessToken, expiresIn } = await this.tokens.signAccess({
      sub: user.id,
      tenantId: result.tenantId,
      role: user.role,
      permissions: await this.resolvePermissions(result.tenantId, user),
      facilityScope: await this.resolveFacilityScope(result.tenantId, user.id),
      tenantRoleId: user.tenantRoleId,
      sessionId: sessionFamily(result.session),
    });

    return {
      body: { accessToken, expiresIn },
      refreshToken: result.refreshToken,
    };
  }

  // ========================= verify email ==================================

  async verifyEmail(
    input: VerifyEmailInput,
    meta: RequestMeta,
  ): Promise<
    | AuthFlowResult<AuthSuccessResponse>
    | { body: LoginRequires2faResponse | LoginRequires2faEnrolmentResponse }
  > {
    const record = await this.verificationTokens.consume(input.token);
    if (!record) {
      throw new UnauthorizedException('Token de verificacion invalido o caducado');
    }

    const user = await this.admin.user.update({
      where: { id: record.userId },
      data: { emailVerifiedAt: new Date() },
    });
    if (user.role === 'owner') {
      this.events.emit(TENANT_OWNER_VERIFIED, { tenantId: record.tenantId });
    }

    await this.audit.write({
      tenantId: record.tenantId,
      userId: user.id,
      action: 'auth.verification.success',
      entityType: 'User',
      entityId: user.id,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    const tenant = await this.admin.tenant.findUniqueOrThrow({ where: { id: record.tenantId } });
    const subscription = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: tenant.id },
      include: { plan: true },
    });
    if (!subscription) {
      throw new InternalServerErrorException('Suscripcion no encontrada');
    }

    // El enlace activa la cuenta, pero no sustituye al segundo paso: quien ya
    // lo tiene (soporte le cambió el email) lo pasa, y a quien se le exige lo
    // activa antes de entrar.
    if (user.twoFactorEnabled) {
      const { token: pendingToken, expiresIn } = await this.tokens.sign2faPending(
        user.id,
        tenant.id,
      );
      return { body: { requires2fa: true, pendingToken, expiresIn } };
    }
    const enrolment = await twoFactorEnrolmentIfRequired(
      { admin: this.admin, tokens: this.tokens, audit: this.audit },
      user,
      tenant,
      meta,
    );
    if (enrolment) return { body: enrolment };

    return this.emitAuthSuccess(user, tenant, subscription, subscription.plan.slug, meta, {
      countsAsActivity: false,
    });
  }

  async resendVerification(input: ResendVerificationInput, meta: RequestMeta = {}): Promise<void> {
    if (await this.blocks.isBlocked({ email: input.email, ...meta })) return;
    const tenant = await this.admin.tenant.findUnique({ where: { slug: input.tenantSlug } });
    if (!tenant) return;
    const user = await this.admin.user.findUnique({
      where: { tenantId_email: { tenantId: tenant.id, email: input.email } },
    });
    if (!user || user.emailVerifiedAt || !user.isActive) return;

    await this.sendVerificationEmail(tenant, user, { source: 'resend' });
  }

  /** Correo al titular cuando se frena su cuenta (como mucho uno al día). */
  private async noticeAccountLocked(
    account: AccountRef,
    user: { email: string; fullName: string },
    tenant: { id: string; name: string },
  ): Promise<void> {
    if (!(await this.accountThrottle.claimNotice(account))) return;
    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}/forgot-password`;
    const text =
      `Hola ${user.fullName},\n\nHemos frenado durante ${ACCOUNT_LOCK_MINUTES} minutos los intentos de entrar en tu cuenta de ${tenant.name} ` +
      `después de ${ACCOUNT_MAX_ATTEMPTS} contraseñas incorrectas seguidas.\n\n` +
      `Si has sido tú, espera o restablece la contraseña (con eso puedes entrar ya). Si no has sido tú, tu contraseña no ha cambiado; ` +
      `conviene que actives la verificación en dos pasos.\n\n${url}`;
    // En segundo plano: la respuesta no puede tardar más por existir la cuenta.
    respondThenRun(this.logger, 'account-locked-email', () =>
      this.email.sendRendered({
        to: user.email,
        kind: 'password_reset',
        aboutTenantId: tenant.id,
        subject: 'Intentos de entrada en tu cuenta de TrasterOS',
        text,
        html: `<p>${escapeHtml(text).replace(/\n\n/g, '</p><p>')}</p>`,
      }),
    );
  }

  // ========================= password reset ================================

  async forgotPassword(input: ForgotPasswordInput, meta: RequestMeta): Promise<void> {
    // La respuesta ya es siempre la misma: al bloqueado simplemente no le llega.
    if (await this.blocks.isBlocked({ email: input.email, ...meta })) return;
    const tenant = await this.admin.tenant.findUnique({ where: { slug: input.tenantSlug } });
    if (!tenant) return;
    const user = await this.admin.user.findUnique({
      where: { tenantId_email: { tenantId: tenant.id, email: input.email } },
    });
    if (!user || !user.isActive) return;

    const { plaintext } = await this.passwordResetTokens.issue({
      tenantId: tenant.id,
      userId: user.id,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    const baseUrl = this.config.get('WEB_BASE_URL', { infer: true });
    const resetUrl = `${baseUrl}/reset-password/${plaintext}`;

    await this.email.send({
      to: user.email,
      kind: 'password_reset',
      aboutTenantId: tenant.id,
      subject: 'Restablece tu contraseña de TrasterOS',
      template: PasswordResetEmail({
        fullName: user.fullName,
        resetUrl,
        ...(meta.ipAddress ? { ipAddress: meta.ipAddress } : {}),
      }),
    });

    await this.audit.write({
      tenantId: tenant.id,
      userId: user.id,
      action: 'auth.password_reset.requested',
      entityType: 'User',
      entityId: user.id,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  async resetPassword(input: ResetPasswordInput, meta: RequestMeta): Promise<void> {
    await this.blocks.assertAllowed({
      ...meta,
      error: new UnauthorizedException('Token invalido o caducado'),
    });
    const record = await this.passwordResetTokens.consume(input.token);
    if (!record) {
      throw new UnauthorizedException('Token invalido o caducado');
    }

    const newHash = await argonHash(input.password);
    // Se anula también un cambio de email pendiente: pudo pedirlo quien tenía
    // la contraseña anterior.
    await this.admin.user.update({
      where: { id: record.userId },
      data: {
        passwordHash: newHash,
        pendingEmail: null,
        emailChangeTokenHash: null,
        emailChangeExpiresAt: null,
      },
    });

    // Recuperar la contraseña quita el freno de la cuenta.
    const owner = await this.admin.user.findUnique({
      where: { id: record.userId, tenantId: record.tenantId },
      select: { email: true, tenant: { select: { slug: true } } },
    });
    if (owner) {
      await this.accountThrottle.clear({
        surface: 'team',
        tenantSlug: owner.tenant.slug,
        email: owner.email,
        ...meta,
      });
    }

    // Revocar TODAS las sesiones del usuario tras cambiar la contrasena.
    await this.sessions.revokeAllForUser({
      tenantId: record.tenantId,
      userId: record.userId,
      reason: 'logout_all',
    });

    await this.audit.write({
      tenantId: record.tenantId,
      userId: record.userId,
      action: 'auth.password_reset.completed',
      entityType: 'User',
      entityId: record.userId,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  // ============================ logout =====================================

  async logout(args: { tenantId: string; userId: string; sessionId: string }): Promise<void> {
    await this.sessions.revoke({
      tenantId: args.tenantId,
      sessionId: args.sessionId,
      userId: args.userId,
      reason: 'logout',
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'auth.logout',
      entityType: 'Session',
      entityId: args.sessionId,
    });
  }

  async logoutAll(args: { tenantId: string; userId: string }): Promise<{ revokedCount: number }> {
    const revokedCount = await this.sessions.revokeAllForUser({
      tenantId: args.tenantId,
      userId: args.userId,
      reason: 'logout_all',
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'auth.logout_all',
      entityType: 'User',
      entityId: args.userId,
      changes: { revokedCount },
    });
    return { revokedCount };
  }

  // ============================== me =======================================

  async me(args: { tenantId: string; userId: string }): Promise<MeResponse> {
    return this.prisma.withTenant(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: args.userId } });
      if (!user) throw new NotFoundException('Usuario no encontrado');
      const tenant = await tx.tenant.findUnique({ where: { id: args.tenantId } });
      if (!tenant) throw new NotFoundException('Tenant no encontrado');
      const subscription = await tx.tenantSubscription.findUnique({
        where: { tenantId: args.tenantId },
        include: { plan: true },
      });
      if (!subscription) {
        throw new InternalServerErrorException('Suscripcion no encontrada');
      }
      const overrides = await tx.tenantFeatureOverride.findMany({
        where: { tenantId: args.tenantId, ...liveOverrideWhere() },
        select: { feature: true, enabled: true },
      });
      return {
        user: this.toUserDto(user),
        tenant: this.toTenantDto(tenant),
        subscription: {
          ...this.toSubscriptionDto(subscription, subscription.plan.slug),
          planName: subscription.plan.name,
        },
        permissions: await this.resolvePermissions(args.tenantId, user),
        features: effectiveFeaturesFromList(
          resolvePlanFeatures(subscription.plan),
          overrides as { feature: TenantFeature; enabled: boolean }[],
        ),
        facilityScope: await this.resolveFacilityScope(args.tenantId, args.userId),
      };
    }, args.tenantId);
  }

  /**
   * Locales a los que está restringido un usuario (permisos por local). Sin
   * asignaciones en `user_facilities` → null (ve todos los locales del tenant).
   */
  private async resolveFacilityScope(tenantId: string, userId: string): Promise<string[] | null> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.userFacility.findMany({
          // El propietario ve siempre todos los locales.
          where: { userId, user: { role: { not: 'owner' } } },
          select: { facilityId: true, facility: { select: { deletedAt: true } } },
        }),
      tenantId,
    );
    return liveFacilityScope(rows);
  }

  // ========================== helpers privados =============================

  /**
   * Permisos efectivos de un usuario: si tiene un rol custom asignado
   * (`tenantRoleId`), sus permisos; si no, los del rol enum. Se resuelve al
   * emitir el access token y en `/auth/me`.
   */
  private async resolvePermissions(
    tenantId: string,
    user: { role: UserRole; tenantRoleId: string | null },
  ): Promise<Permission[]> {
    // El propietario no puede quedarse sin acceso: ignora un rol a medida.
    if (user.tenantRoleId && user.role !== 'owner') {
      const customRole = await this.prisma.withTenant(
        (tx) => tx.tenantRole.findUnique({ where: { id: user.tenantRoleId! } }),
        tenantId,
      );
      if (customRole) return customRole.permissions as Permission[];
    }
    return permissionsForRole(user.role);
  }

  /**
   * Constancia de lo aceptado al registrarse: la versión exacta de los términos
   * y la privacidad (se guarda su texto, también si es el de serie) y, en el
   * usuario, la fecha, la IP y la huella (que es lo que se devuelve).
   */
  private async recordTermsAcceptance(
    tenantId: string,
    userId: string,
    meta: RequestMeta,
  ): Promise<string> {
    const [terms, privacy] = await Promise.all([
      ensureCurrentLegalVersion(this.admin, 'terms'),
      ensureCurrentLegalVersion(this.admin, 'privacy'),
    ]);
    const hash = createHash('sha256').update(`${terms.content}\n${privacy.content}`).digest('hex');
    await this.admin.$transaction([
      this.admin.user.update({
        where: { id: userId },
        data: {
          termsAcceptedAt: new Date(),
          termsAcceptedHash: hash,
          termsAcceptedIp: meta.ipAddress ?? null,
          termsAcceptedUserAgent: meta.userAgent ?? null,
        },
      }),
      this.admin.platformLegalAcceptance.createMany({
        data: [terms, privacy].map((v) => ({
          tenantId,
          userId,
          versionId: v.id,
          ipAddress: meta.ipAddress ?? null,
        })),
        skipDuplicates: true,
      }),
    ]);
    return hash;
  }

  /**
   * Recuerda por correo el identificador de cada empresa en la que el email
   * tiene usuario. No dice si existe: el endpoint responde igual.
   */
  async sendTenantReminder(input: ForgotTenantInput, meta: RequestMeta = {}): Promise<void> {
    if (await this.blocks.isBlocked({ email: input.email, ...meta })) return;
    const users = await this.admin.user.findMany({
      where: { email: input.email, isActive: true, tenant: { deletedAt: null } },
      select: { tenant: { select: { name: true, slug: true } } },
    });
    if (users.length === 0) return;
    const baseUrl = this.config.get('WEB_BASE_URL', { infer: true });
    const lines = users.map((u) => ({
      name: u.tenant.name,
      slug: u.tenant.slug,
      url: `${baseUrl}/login?tenant=${encodeURIComponent(u.tenant.slug)}`,
    }));
    const esc = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    await this.email.sendRendered({
      to: input.email,
      kind: 'password_reset',
      // Lista los negocios de esa dirección: no es de uno solo.
      aboutTenantId: null,
      subject: 'Tu identificador de empresa en TrasterOS',
      text: [
        'Hola,',
        '',
        'Estos son los identificadores de empresa asociados a tu email:',
        '',
        ...lines.map((l) => `${l.name}: ${l.slug} — ${l.url}`),
        '',
        'Si no lo has pedido tú, puedes ignorar este correo.',
      ].join('\n'),
      html:
        '<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#111;line-height:1.6">' +
        '<p>Hola,</p><p>Estos son los identificadores de empresa asociados a tu email:</p><ul>' +
        lines
          .map(
            (l) =>
              `<li>${esc(l.name)}: <a href="${esc(l.url)}"><strong>${esc(l.slug)}</strong></a></li>`,
          )
          .join('') +
        '</ul><p>Si no lo has pedido tú, puedes ignorar este correo.</p></div>',
    });
  }

  /**
   * Recordatorio de activar la cuenta, con un enlace nuevo (el anterior caducó
   * a las 24 h). Lo llama el ciclo de vida del tenant.
   */
  async sendVerificationReminder(tenantId: string, userId: string, last: boolean): Promise<void> {
    const [tenant, user] = await Promise.all([
      this.admin.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
      this.admin.user.findUniqueOrThrow({ where: { id: userId } }),
    ]);
    await this.sendVerificationEmail(tenant, user, {
      source: 'reminder',
      subject: last
        ? 'Último aviso: activa tu cuenta de TrasterOS'
        : 'Activa tu cuenta de TrasterOS',
      note: last
        ? 'Tu cuenta sigue sin activar. Si no la activas, la borraremos a los 30 días del registro.'
        : 'Aún no has activado tu cuenta. Tus 30 días de prueba ya están en marcha.',
    });
  }

  private async sendVerificationEmail(
    tenant: Tenant,
    user: User,
    extra?: { source?: 'register' | 'resend' | 'reminder'; subject?: string; note?: string },
  ): Promise<EmailDelivery> {
    const { plaintext } = await this.verificationTokens.issue({
      tenantId: tenant.id,
      userId: user.id,
    });
    const baseUrl = this.config.get('WEB_BASE_URL', { infer: true });
    const verifyUrl = `${baseUrl}/verify-email/${plaintext}`;

    const result = await this.email.send({
      to: user.email,
      kind: 'verify_email',
      aboutTenantId: tenant.id,
      subject: extra?.subject ?? 'Verifica tu cuenta de TrasterOS',
      template: VerificationEmail({
        fullName: user.fullName,
        verifyUrl,
        tenantSlug: tenant.slug,
        ...(extra?.note ? { note: extra.note } : {}),
      }),
    });

    await this.audit.write({
      tenantId: tenant.id,
      userId: user.id,
      action: 'auth.verification.sent',
      entityType: 'User',
      entityId: user.id,
      ...(extra?.source ? { changes: { source: extra.source } } : {}),
    });
    return deliveryOf(result);
  }

  /**
   * Crea el tenant con su suscripción, el propietario, la serie de facturación
   * por defecto y las plantillas de correo. Lo usan el registro público y el
   * alta manual del super admin. `trialDays` 0 = activo desde el primer día.
   */
  async createTenantAccount(args: {
    tenantName: string;
    tenantSlug?: string;
    email: string;
    fullName: string;
    passwordHash: string;
    planSlug: string;
    trialDays: number;
    emailVerified: boolean;
  }): Promise<{
    tenant: Tenant;
    user: User;
    subscription: TenantSubscription;
    plan: SubscriptionPlan;
  }> {
    const slug = await this.resolveSlug(args.tenantName, args.tenantSlug);
    const plan = await this.admin.subscriptionPlan.findUnique({ where: { slug: args.planSlug } });
    if (!plan) {
      this.logger.error(`Plan "${args.planSlug}" no encontrado; corre pnpm db:seed`);
      throw new InternalServerErrorException('Configuracion de planes incompleta');
    }
    const now = new Date();
    const inTrial = args.trialDays > 0;
    const trialEndsAt = inTrial ? new Date(now.getTime() + args.trialDays * 86_400_000) : null;
    const periodEnd =
      trialEndsAt ??
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()));

    const created = await this.admin.$transaction(async (tx) => {
      const newTenant = await tx.tenant.create({
        data: {
          name: args.tenantName.trim(),
          slug,
          status: inTrial ? 'trial' : 'active',
          trialEndsAt,
          billingEmail: args.email,
        },
      });
      const newSubscription = await tx.tenantSubscription.create({
        data: {
          tenantId: newTenant.id,
          planId: plan.id,
          status: inTrial ? 'trial' : 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
        },
      });
      const newUser = await tx.user.create({
        data: {
          tenantId: newTenant.id,
          email: args.email,
          passwordHash: args.passwordHash,
          fullName: args.fullName.trim(),
          role: 'owner',
          // Sin verificar hasta que el usuario pulse el enlace (registro público).
          ...(args.emailVerified ? { emailVerifiedAt: now } : {}),
        },
      });
      // Serie de facturación por defecto: sin ella la primera factura de una
      // reserva online no se emite (el inquilino no puede pagar y la reserva caduca).
      await tx.invoiceSeries.create({
        data: { tenantId: newTenant.id, ...DEFAULT_INVOICE_SERIES },
      });
      // Plantillas transaccionales del tenant (bienvenida, factura vencida,
      // contrato firmado, PIN de acceso, review…), editables en /message-templates.
      await tx.messageTemplate.createMany({
        data: BUILTIN_TEMPLATES.map((b) => ({
          tenantId: newTenant.id,
          code: b.code,
          kind: b.kind,
          channel: b.channel,
          name: b.name,
          subject: b.subject,
          bodyText: b.bodyText,
          bodyHtml: b.bodyHtml,
          locale: b.locale,
          variables: b.variables,
          metadata: b.trigger ? { trigger: b.trigger } : {},
        })),
        skipDuplicates: true,
      });
      return { tenant: newTenant, subscription: newSubscription, user: newUser };
    });
    return { ...created, plan };
  }

  /**
   * Envía al usuario un enlace para elegir su contraseña (alta manual desde el
   * panel admin: la cuenta se crea con una contraseña que nadie conoce).
   */
  /**
   * Cuenta creada por el super admin: enlace de 7 días para elegir contraseña,
   * con el identificador de la empresa. Dice si el correo salió (una dirección
   * bloqueada no lo recibe).
   */
  async sendSetPasswordEmail(tenantId: string, userId: string): Promise<EmailDelivery> {
    const [user, tenant] = await Promise.all([
      this.admin.user.findUniqueOrThrow({ where: { id: userId } }),
      this.admin.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } }),
    ]);
    const { plaintext } = await this.passwordResetTokens.issue({
      tenantId,
      userId,
      ipAddress: null,
      userAgent: null,
      ttlMinutes: 7 * 24 * 60,
    });
    const baseUrl = this.config.get('WEB_BASE_URL', { infer: true });
    const result = await this.email.send({
      to: user.email,
      kind: 'password_reset',
      aboutTenantId: tenantId,
      subject: 'Tu cuenta de TrasterOS está lista: elige tu contraseña',
      template: AccountReadyEmail({
        fullName: user.fullName,
        setPasswordUrl: `${baseUrl}/reset-password/${plaintext}`,
        tenantSlug: tenant.slug,
        loginUrl: `${baseUrl}/login?tenant=${encodeURIComponent(tenant.slug)}`,
      }),
    });
    return deliveryOf(result);
  }

  /**
   * Restablecer la contraseña a petición del soporte de TrasterOS: el correo no
   * lleva la IP de quien lo pide (es la del super admin) ni se anota como
   * petición del usuario. Dice si el correo salió.
   */
  async sendPasswordResetBySupport(tenantId: string, userId: string): Promise<EmailDelivery> {
    const user = await this.admin.user.findUniqueOrThrow({ where: { id: userId } });
    const { plaintext } = await this.passwordResetTokens.issue({ tenantId, userId });
    const baseUrl = this.config.get('WEB_BASE_URL', { infer: true });
    const result = await this.email.send({
      to: user.email,
      kind: 'password_reset',
      aboutTenantId: tenantId,
      subject: 'Restablece tu contraseña de TrasterOS',
      template: PasswordResetEmail({
        fullName: user.fullName,
        resetUrl: `${baseUrl}/reset-password/${plaintext}`,
      }),
    });
    return deliveryOf(result);
  }

  /** Reenvío de la verificación pedido por el soporte; dice si el correo salió. */
  async resendVerificationBySupport(tenantId: string, userId: string): Promise<EmailDelivery> {
    const [tenant, user] = await Promise.all([
      this.admin.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
      this.admin.user.findUniqueOrThrow({ where: { id: userId } }),
    ]);
    return this.sendVerificationEmail(tenant, user, { source: 'resend' });
  }

  private async resolveSlug(tenantName: string, requestedSlug?: string): Promise<string> {
    if (requestedSlug) {
      // Un identificador reservado (api, www, admin…) es de la plataforma: sus
      // subdominios no sirven la web de ningún negocio (SEO web, D4).
      if (isReservedTenantSlug(requestedSlug)) {
        throw new BadRequestException({
          code: 'slug_reserved',
          message: RESERVED_TENANT_SLUG_MESSAGE,
        });
      }
      const taken = await this.admin.tenant.findUnique({ where: { slug: requestedSlug } });
      if (taken) {
        throw new ConflictException('Ese slug ya esta en uso');
      }
      return requestedSlug;
    }
    const base = slugify(tenantName);
    if (!base) {
      throw new ConflictException('No se pudo generar un slug a partir del nombre');
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      // Un nombre que sale en reservados (p. ej. «Admin») no se usa: se sigue con el sufijo.
      if (isReservedTenantSlug(candidate)) continue;
      const taken = await this.admin.tenant.findUnique({ where: { slug: candidate } });
      if (!taken) return candidate;
    }
    throw new ConflictException('No se pudo encontrar un slug libre');
  }

  private async emitAuthSuccess(
    user: User,
    tenant: Tenant,
    subscription: TenantSubscription,
    planSlug: string,
    meta: RequestMeta,
    /** La sesión que abre verificar el email (el alta) no cuenta como uso. */
    options: { countsAsActivity?: boolean } = {},
  ): Promise<AuthFlowResult<AuthSuccessResponse>> {
    // Día de uso del panel (para la actividad del equipo en Salud).
    if (options.countsAsActivity !== false) await recordTeamActivityDay(this.admin, user);
    const { session, refreshToken } = await this.sessions.createForLogin({
      tenantId: tenant.id,
      userId: user.id,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      installedApp: meta.installedApp,
    });
    const { token: accessToken, expiresIn } = await this.tokens.signAccess({
      sub: user.id,
      tenantId: tenant.id,
      role: user.role,
      permissions: await this.resolvePermissions(tenant.id, user),
      facilityScope: await this.resolveFacilityScope(tenant.id, user.id),
      tenantRoleId: user.tenantRoleId,
      sessionId: session.id,
    });

    return {
      body: {
        user: this.toUserDto(user),
        tenant: this.toTenantDto(tenant),
        subscription: this.toSubscriptionDto(subscription, planSlug),
        accessToken,
        expiresIn,
      },
      refreshToken,
    };
  }

  private toUserDto(user: User): UserDto {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone ?? null,
      role: user.role as UserRole,
      twoFactorEnabled: user.twoFactorEnabled,
    };
  }

  private toTenantDto(tenant: Tenant): TenantDto {
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      trialEndsAt: tenant.trialEndsAt ? tenant.trialEndsAt.toISOString() : null,
      locale: tenant.locale,
      currency: tenant.currency,
      timezone: tenant.timezone,
      brandColor: tenant.portalBrandColor,
      logoUrl: tenant.portalLogoUrl,
      logoUploaded: tenant.portalLogoKey !== null,
    };
  }

  private toSubscriptionDto(sub: TenantSubscription, planSlug: string): SubscriptionDto {
    return {
      status: sub.status,
      planSlug,
      currentPeriodStart: sub.currentPeriodStart.toISOString(),
      currentPeriodEnd: sub.currentPeriodEnd.toISOString(),
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    };
  }
}

/**
 * Transforma un nombre arbitrario en un slug kebab-case ASCII.
 * Reemplaza acentos, mantiene digitos y letras, colapsa guiones.
 */
function slugify(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}
