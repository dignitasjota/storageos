import { randomUUID } from 'node:crypto';
import { promises as dns } from 'node:dns';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  customDomainHosts,
  effectiveFeaturesFromList,
  isDisallowedIp,
  isIpLiteralHostname,
  isWebTemplate,
  legacyRequireTwoFactorForManagers,
  parseExternalSiteUrl,
  parseWebContent,
  parseWebSeo,
  parseWebSections,
  resolvePlanFeatures,
  TENANT_FAVICON_MIME_TYPES,
  TENANT_OG_IMAGE_MAX_BYTES,
  TENANT_OG_IMAGE_MIME_TYPES,
  TENANT_LOGO_MAX_BYTES,
  TENANT_LOGO_MIME_TYPES,
  WEB_HERO_MAX_BYTES,
  WEB_HERO_MIME_TYPES,
} from '@storageos/shared';

import { notifyClaimConflict, UNVERIFIED_DOMAIN_HOLD_DAYS } from '../../common/claim-conflict';
import { CryptoService } from '../../common/crypto/crypto.service';
import { recordDomainCleanup } from '../../common/domain-cleanup';
import { tenantServerConversionActive } from '../../common/ga4-server-conversion';
import { liveOverrideWhere } from '../../common/tenant-features';
import { tenantTwoFactorPolicy } from '../../common/two-factor-policy';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type {
  ContractTemplateDto,
  TenantFaviconUploadDto,
  TenantAccessSettingsResponse,
  TenantBillingSettingsResponse,
  TenantBrandingResponse,
  TenantFeature,
  UpdateContractTemplateInput,
  TenantReferralSettingsResponse,
  TenantReviewsSettingsResponse,
  TenantProfileResponse,
  TenantSecuritySettingsResponse,
  TwoFactorPolicy,
  TwoFactorPolicyScope,
  UpdateTenantProfileInput,
  UpdateTenantAccessSettingsInput,
  UpdateTenantBillingSettingsInput,
  UpdateTenantBrandingInput,
  UpdateTenantReferralSettingsInput,
  UpdateTenantReviewsSettingsInput,
  UpdateTenantSecuritySettingsInput,
  UpdateWebSettingsInput,
  RequestWebHeroUploadInput,
  SetWebHeroImageInput,
  WebHeroUploadDto,
  WebSettingsResponse,
} from '@storageos/shared';

/** Avisos de seguridad del tenant: todos encendidos salvo lo que apague. */
function accessAlertSettings(value: unknown): TenantAccessSettingsResponse['accessAlerts'] {
  return {
    cutAttempt: true,
    repeatedFailures: true,
    nightAttempt: true,
    deviceOffline: true,
    ...(value as Partial<TenantAccessSettingsResponse['accessAlerts']>),
  };
}

/** Host de una URL en minúsculas, o null si no es una URL. */
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Mismo sitio aunque uno lleve `www.` y el otro no. */
function sameSite(a: string | null, b: string): boolean {
  if (!a) return false;
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return bare(a) === bare(b);
}

@Injectable()
export class TenantSettingsService {
  private readonly logger = new Logger(TenantSettingsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly files: FilesService,
    private readonly crypto: CryptoService,
  ) {}

  /**
   * Purga al instante la caché ISR de la web pública del tenant (best-effort).
   * Llama al route handler del web con el secreto compartido. Si no hay secreto
   * o el web no responde, no rompe el guardado (la web se refresca sola en la
   * ventana ISR).
   */
  private async revalidateLanding(slug: string): Promise<void> {
    // Sin `REVALIDATE_SECRET` (el compose de producción no lo pasa) vale el
    // token interno, que la web y el API ya comparten.
    const secret =
      this.config.get('REVALIDATE_SECRET', { infer: true }) ||
      this.config.get('INTERNAL_API_TOKEN', { infer: true });
    if (!secret) return;
    const base = this.config.get('WEB_BASE_URL', { infer: true });
    try {
      await fetch(`${base}/api/revalidate-web`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug, secret }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      this.logger.warn(`Revalidación de la web del tenant ${slug} falló: ${String(err)}`);
    }
  }

  async getProfile(tenantId: string): Promise<TenantProfileResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return this.profileDto(tenant);
  }

  private profileDto(t: {
    name: string;
    slug: string;
    timezone: string;
    contactPhone: string | null;
    contactEmail: string | null;
  }): TenantProfileResponse {
    return {
      name: t.name,
      slug: t.slug,
      timezone: t.timezone,
      contactPhone: t.contactPhone,
      contactEmail: t.contactEmail,
    };
  }

  /** Nombre comercial y zona horaria del negocio (los edita el propio tenant). */
  async updateProfile(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantProfileInput;
    meta: RequestMeta;
  }): Promise<TenantProfileResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const changes: Record<string, { from: string | null; to: string | null }> = {};
    if (args.input.name !== undefined && args.input.name !== tenant.name) {
      changes.name = { from: tenant.name, to: args.input.name };
    }
    if (args.input.timezone !== undefined && args.input.timezone !== tenant.timezone) {
      changes.timezone = { from: tenant.timezone, to: args.input.timezone };
    }
    for (const key of ['contactPhone', 'contactEmail'] as const) {
      const raw = args.input[key];
      if (raw === undefined) continue;
      const next = raw === '' ? null : raw;
      if (next !== tenant[key]) changes[key] = { from: tenant[key], to: next };
    }
    if (Object.keys(changes).length === 0) return this.profileDto(tenant);
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        ...(Object.fromEntries(
          Object.entries(changes).map(([k, v]) => [k, v.to]),
        ) as Prisma.TenantUpdateInput),
        // El nombre y el contacto salen en su web (lastmod del sitemap, SEO M11).
        webContentUpdatedAt: new Date(),
      },
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.profile_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    if (changes.name || changes.contactPhone || changes.contactEmail) {
      void this.revalidateLanding(updated.slug);
    }
    return this.profileDto(updated);
  }

  async getSecurity(tenantId: string): Promise<TenantSecuritySettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return this.securityDto(tenantId, tenantTwoFactorPolicy(tenant));
  }

  /**
   * Respuesta de la regla de 2FA. Los roles a medida borrados se quedan fuera
   * (ya nadie los tiene: la FK de `users.tenant_role_id` los deja en null).
   */
  private async securityDto(
    tenantId: string,
    policy: TwoFactorPolicy,
  ): Promise<TenantSecuritySettingsResponse> {
    const roles =
      policy.roleIds.length === 0
        ? []
        : await this.admin.tenantRole.findMany({
            where: { tenantId, id: { in: [...policy.roleIds] } },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
          });
    return {
      twoFactorScope: policy.scope,
      twoFactorRoleIds: roles.map((r) => r.id),
      twoFactorRoles: roles,
      requireTwoFactorForManagers: legacyRequireTwoFactorForManagers(policy.scope),
    };
  }

  /**
   * Cambia a quién se exige la verificación en dos pasos. Solo el propietario
   * (un rol a medida con `settings:manage` no basta). Acepta todavía el
   * antiguo `requireTwoFactorForManagers` (true = propietarios y gestores,
   * false = nadie), que no toca los roles a medida.
   */
  async updateSecurity(args: {
    tenantId: string;
    actorUserId: string;
    actorRole: string;
    input: UpdateTenantSecuritySettingsInput;
    meta: RequestMeta;
  }): Promise<TenantSecuritySettingsResponse> {
    if (args.actorRole !== 'owner') {
      throw new ForbiddenException({
        message: 'Solo el propietario puede cambiar a quién se exige la verificación en dos pasos',
        code: 'owner_only',
      });
    }
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const prev = tenantTwoFactorPolicy(tenant);
    const { input } = args;
    const scope: TwoFactorPolicyScope =
      input.twoFactorScope ??
      (input.requireTwoFactorForManagers === undefined
        ? prev.scope
        : input.requireTwoFactorForManagers
          ? 'managers'
          : 'none');
    let roleIds = input.twoFactorRoleIds ?? [...prev.roleIds];
    if (input.twoFactorRoleIds !== undefined && roleIds.length > 0) {
      const found = await this.admin.tenantRole.findMany({
        where: { tenantId: args.tenantId, id: { in: roleIds } },
        select: { id: true },
      });
      if (found.length !== roleIds.length) {
        throw new BadRequestException({
          message: 'Alguno de los roles elegidos no existe en tu empresa',
          code: 'role_not_found',
        });
      }
    }
    // Con «todo el equipo» los roles a medida sobran: ya se exige a todos.
    if (scope === 'all') roleIds = [];
    const next: TwoFactorPolicy = { scope, roleIds };

    const sameRoles =
      prev.roleIds.length === roleIds.length && roleIds.every((id) => prev.roleIds.includes(id));
    if (prev.scope === scope && sameRoles) {
      return this.securityDto(args.tenantId, next);
    }

    await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        twoFactorScope: scope,
        twoFactorRequiredRoleIds: roleIds,
        requireTwoFactorForManagers: legacyRequireTwoFactorForManagers(scope),
      },
    });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.security.require_2fa_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: {
        scope: { from: prev.scope, to: scope },
        roleIds: { from: [...prev.roleIds], to: roleIds },
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return this.securityDto(args.tenantId, next);
  }

  private billingDto(tenant: {
    autoChargeOnIssue: boolean;
    autoIssueRecurring: boolean;
    lateFeeEnabled: boolean;
    lateFeeType: string;
    lateFeeValue: unknown;
    lateFeeGraceDays: number;
    invoiceDueDays: number;
    firstPaymentNextMonthFromDay: number | null;
    autoChargeRetryEnabled: boolean;
    autoChargeRetryMax: number;
    autoChargeRetryIntervalDays: number;
    transferIban: string | null;
    offlineTransferEnabled: boolean;
    offlineCashEnabled: boolean;
    offlineSepaEnabled: boolean;
  }): TenantBillingSettingsResponse {
    return {
      autoChargeOnIssue: tenant.autoChargeOnIssue,
      autoIssueRecurring: tenant.autoIssueRecurring,
      lateFeeEnabled: tenant.lateFeeEnabled,
      lateFeeType: tenant.lateFeeType as 'percentage' | 'fixed',
      lateFeeValue: Number(tenant.lateFeeValue),
      lateFeeGraceDays: tenant.lateFeeGraceDays,
      invoiceDueDays: tenant.invoiceDueDays,
      firstPaymentNextMonthFromDay: tenant.firstPaymentNextMonthFromDay,
      autoChargeRetryEnabled: tenant.autoChargeRetryEnabled,
      autoChargeRetryMax: tenant.autoChargeRetryMax,
      autoChargeRetryIntervalDays: tenant.autoChargeRetryIntervalDays,
      transferIban: tenant.transferIban,
      offlineTransferEnabled: tenant.offlineTransferEnabled,
      offlineCashEnabled: tenant.offlineCashEnabled,
      offlineSepaEnabled: tenant.offlineSepaEnabled,
    };
  }

  async getBilling(tenantId: string): Promise<TenantBillingSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return this.billingDto(tenant);
  }

  async updateBilling(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantBillingSettingsInput;
    meta: RequestMeta;
  }): Promise<TenantBillingSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const { input } = args;
    const data: Record<string, string | number | boolean | null> = {};
    if (input.autoChargeOnIssue !== undefined) data.autoChargeOnIssue = input.autoChargeOnIssue;
    if (input.autoIssueRecurring !== undefined) data.autoIssueRecurring = input.autoIssueRecurring;
    if (input.lateFeeEnabled !== undefined) data.lateFeeEnabled = input.lateFeeEnabled;
    if (input.lateFeeType !== undefined) data.lateFeeType = input.lateFeeType;
    if (input.lateFeeValue !== undefined) data.lateFeeValue = input.lateFeeValue;
    if (input.lateFeeGraceDays !== undefined) data.lateFeeGraceDays = input.lateFeeGraceDays;
    if (input.invoiceDueDays !== undefined) data.invoiceDueDays = input.invoiceDueDays;
    if (input.firstPaymentNextMonthFromDay !== undefined)
      data.firstPaymentNextMonthFromDay = input.firstPaymentNextMonthFromDay;
    if (input.autoChargeRetryEnabled !== undefined)
      data.autoChargeRetryEnabled = input.autoChargeRetryEnabled;
    if (input.autoChargeRetryMax !== undefined) data.autoChargeRetryMax = input.autoChargeRetryMax;
    if (input.autoChargeRetryIntervalDays !== undefined)
      data.autoChargeRetryIntervalDays = input.autoChargeRetryIntervalDays;
    const transferIban = input.transferIban === undefined ? undefined : input.transferIban || null;
    if (input.offlineCashEnabled !== undefined) data.offlineCashEnabled = input.offlineCashEnabled;
    if (input.offlineTransferEnabled !== undefined)
      data.offlineTransferEnabled = input.offlineTransferEnabled;
    if (input.offlineSepaEnabled !== undefined) data.offlineSepaEnabled = input.offlineSepaEnabled;
    // Un recargo en porcentaje no pasa del 100 % (el mismo tope que en el
    // escalado de impagos), también si solo cambia el tipo o el valor.
    const lateFeeTypeAfter = input.lateFeeType ?? tenant.lateFeeType;
    const lateFeeValueAfter = input.lateFeeValue ?? Number(tenant.lateFeeValue);
    if (
      (input.lateFeeType !== undefined || input.lateFeeValue !== undefined) &&
      lateFeeTypeAfter === 'percentage' &&
      lateFeeValueAfter > 100
    ) {
      throw new BadRequestException({
        code: 'late_fee_percentage_too_high',
        message: 'Un recargo en porcentaje no pasa del 100 %.',
      });
    }
    // Transferencia sin IBAN: el correo no tendría a dónde enviar el dinero.
    const ibanAfter = transferIban === undefined ? tenant.transferIban : transferIban;
    if (input.offlineTransferEnabled && !ibanAfter) {
      throw new BadRequestException({
        code: 'transfer_iban_required',
        message: 'Para ofrecer el pago por transferencia, guarda antes el IBAN.',
      });
    }
    // Quitar el IBAN apaga también la opción de transferencia.
    if (transferIban === null) data.offlineTransferEnabled = false;
    if (input.offlineSepaEnabled) {
      const sepa = await this.admin.sepaSettings.findUnique({
        where: { tenantId: args.tenantId },
        select: {
          enabled: true,
          creditorAddress: true,
          creditorPostalCode: true,
          creditorCity: true,
        },
      });
      // Lo mismo que pide el área de clientes para ofrecerla.
      if (
        !sepa?.enabled ||
        !sepa.creditorAddress ||
        !sepa.creditorPostalCode ||
        !sepa.creditorCity
      ) {
        throw new BadRequestException({
          code: 'sepa_not_enabled',
          message:
            'Para ofrecer la domiciliación, activa antes las remesas SEPA con los datos del acreedor y su domicilio completo (dirección, código postal y ciudad).',
        });
      }
    }

    if (Object.keys(data).length === 0 && transferIban === undefined) {
      return this.billingDto(tenant);
    }

    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: { ...data, ...(transferIban !== undefined ? { transferIban } : {}) },
    });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.billing.settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { ...data, ...(transferIban !== undefined ? { transferIban } : {}) },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return this.billingDto(updated);
  }

  async getReviews(tenantId: string): Promise<TenantReviewsSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return {
      reviewsAutoRequest: tenant.reviewsAutoRequest,
      reviewRequestDelayDays: tenant.reviewRequestDelayDays,
      googleReviewUrl: tenant.googleReviewUrl,
      reviewsReminderEnabled: tenant.reviewsReminderEnabled,
      reviewsYearlyEnabled: tenant.reviewsYearlyEnabled,
    };
  }

  async updateReviews(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantReviewsSettingsInput;
    meta: RequestMeta;
  }): Promise<TenantReviewsSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const { input } = args;
    const data: Record<string, string | number | boolean | null> = {};
    if (input.reviewsAutoRequest !== undefined) data.reviewsAutoRequest = input.reviewsAutoRequest;
    if (input.reviewRequestDelayDays !== undefined)
      data.reviewRequestDelayDays = input.reviewRequestDelayDays;
    if (input.googleReviewUrl !== undefined) data.googleReviewUrl = input.googleReviewUrl || null;
    if (input.reviewsReminderEnabled !== undefined)
      data.reviewsReminderEnabled = input.reviewsReminderEnabled;
    if (input.reviewsYearlyEnabled !== undefined)
      data.reviewsYearlyEnabled = input.reviewsYearlyEnabled;

    const updated =
      Object.keys(data).length === 0
        ? tenant
        : await this.admin.tenant.update({ where: { id: args.tenantId }, data });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.reviews.settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: data,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return {
      reviewsAutoRequest: updated.reviewsAutoRequest,
      reviewRequestDelayDays: updated.reviewRequestDelayDays,
      googleReviewUrl: updated.googleReviewUrl,
      reviewsReminderEnabled: updated.reviewsReminderEnabled,
      reviewsYearlyEnabled: updated.reviewsYearlyEnabled,
    };
  }

  /** White-label del portal del inquilino (color + logo). */
  async getBranding(tenantId: string): Promise<TenantBrandingResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return this.toBrandingResponse(tenant);
  }

  private async toBrandingResponse(tenant: {
    id: string;
    portalBrandColor: string | null;
    webHeaderBranded: boolean;
    portalLogoUrl: string | null;
    portalLogoKey: string | null;
    customDomain: string | null;
    customDomainVerifiedAt: Date | null;
    customDomainPausedVerifiedAt?: Date | null;
    googleSiteVerification: string | null;
    googleAnalyticsId: string | null;
    ga4ApiSecretEncrypted: string | null;
    webAnalyticsEnabled: boolean;
    webEcommerceEnabled: boolean;
    webFaviconKey: string | null;
    webOgImageKey: string | null;
  }): Promise<TenantBrandingResponse> {
    return {
      portalBrandColor: tenant.portalBrandColor,
      webHeaderBranded: tenant.webHeaderBranded,
      portalLogoUrl: tenant.portalLogoUrl,
      logoUploaded: tenant.portalLogoKey !== null,
      customDomain: tenant.customDomain,
      customDomainVerifiedAt: tenant.customDomainVerifiedAt?.toISOString() ?? null,
      customDomainPaused: !!tenant.customDomainPausedVerifiedAt && !tenant.customDomainVerifiedAt,
      googleSiteVerification: tenant.googleSiteVerification,
      googleAnalyticsId: tenant.googleAnalyticsId,
      ga4ApiSecretConfigured: !!tenant.ga4ApiSecretEncrypted,
      ga4ServerConversion: await tenantServerConversionActive(this.admin, tenant),
      faviconUrl: tenant.webFaviconKey
        ? this.files.buildPublicUrl('public', tenant.webFaviconKey)
        : null,
      ogImageUrl: tenant.webOgImageKey
        ? this.files.buildPublicUrl('public', tenant.webOgImageKey)
        : null,
    };
  }

  /** URL firmada para subir el favicon de la web directo al bucket público. */
  async requestFaviconUpload(tenantId: string, mimeType: string): Promise<TenantFaviconUploadDto> {
    const ext = mimeType === 'image/x-icon' ? 'ico' : 'png';
    const key = `${tenantId}/favicon/${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  /** Fija (o quita, con `null`) el favicon de la web pública. */
  async setFavicon(args: {
    tenantId: string;
    actorUserId: string;
    key: string | null;
    meta: RequestMeta;
  }): Promise<TenantBrandingResponse> {
    const { key } = args;
    if (key) {
      if (!key.startsWith(`${args.tenantId}/favicon/`) || key.includes('..')) {
        throw new BadRequestException({
          code: 'invalid_favicon_key',
          message: 'Favicon no válido',
        });
      }
      // Los bytes reales (la URL firmada no fija el tipo): PNG o ICO, máx. 512 KB.
      await this.files.assertObjectMimeType('public', key, TENANT_FAVICON_MIME_TYPES, 512 * 1024, {
        mustExist: true,
      });
    }
    const before = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { webFaviconKey: true },
    });
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: { webFaviconKey: key, webContentUpdatedAt: new Date() },
    });
    // El favicon que deja de usarse se borra del almacenamiento.
    if (before?.webFaviconKey && before.webFaviconKey !== key) {
      await this.files.deleteObjects('public', [before.webFaviconKey]).catch(() => undefined);
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: key ? 'tenant.favicon_set' : 'tenant.favicon_removed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { key },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toBrandingResponse(updated);
  }

  /** URL firmada para subir la imagen para redes de la web (JPG o PNG) al bucket público. */
  async requestOgImageUpload(tenantId: string, mimeType: string): Promise<TenantFaviconUploadDto> {
    const ext = mimeType === 'image/png' ? 'png' : 'jpg';
    const key = `${tenantId}/og-image/${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  /**
   * Fija (o quita, con `null`) la imagen para redes de la web pública (SEO web
   * F9). Sin ella, las redes ven la generada con el nombre, el color y el logo.
   */
  async setOgImage(args: {
    tenantId: string;
    actorUserId: string;
    key: string | null;
    meta: RequestMeta;
  }): Promise<TenantBrandingResponse> {
    const { key } = args;
    if (key) {
      if (!key.startsWith(`${args.tenantId}/og-image/`) || key.includes('..')) {
        throw new BadRequestException({
          code: 'invalid_og_image_key',
          message: 'Imagen para redes no válida',
        });
      }
      // Los bytes reales (la URL firmada no fija el tipo): JPG o PNG, máx. 5 MB.
      await this.files.assertObjectMimeType(
        'public',
        key,
        TENANT_OG_IMAGE_MIME_TYPES,
        TENANT_OG_IMAGE_MAX_BYTES,
        { mustExist: true },
      );
    }
    const before = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { webOgImageKey: true },
    });
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: { webOgImageKey: key, webContentUpdatedAt: new Date() },
    });
    // La imagen que deja de usarse se borra del almacenamiento.
    if (before?.webOgImageKey && before.webOgImageKey !== key) {
      await this.files.deleteObjects('public', [before.webOgImageKey]).catch(() => undefined);
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: key ? 'tenant.og_image_set' : 'tenant.og_image_removed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { key },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toBrandingResponse(updated);
  }

  /** URL firmada para subir el logo directo al bucket público (PNG o JPG). */
  async requestLogoUpload(tenantId: string, mimeType: string): Promise<TenantFaviconUploadDto> {
    const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const key = `${tenantId}/logo/${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  /**
   * Fija (o quita, con `null`) el logo subido. Guarda la clave y su URL pública
   * en `portalLogoUrl`, que es lo que leen la web, el portal y los correos.
   */
  async setLogo(args: {
    tenantId: string;
    actorUserId: string;
    key: string | null;
    meta: RequestMeta;
  }): Promise<TenantBrandingResponse> {
    const { key } = args;
    if (key) {
      if (!key.startsWith(`${args.tenantId}/logo/`) || key.includes('..')) {
        throw new BadRequestException({ code: 'invalid_logo_key', message: 'Logo no válido' });
      }
      await this.files.assertObjectMimeType(
        'public',
        key,
        TENANT_LOGO_MIME_TYPES,
        TENANT_LOGO_MAX_BYTES,
        { mustExist: true },
      );
    }
    const before = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { portalLogoKey: true },
    });
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        portalLogoKey: key,
        portalLogoUrl: key ? this.files.buildPublicUrl('public', key) : null,
        webContentUpdatedAt: new Date(),
      },
    });
    // El logo subido que deja de usarse se borra del almacenamiento.
    await this.deleteReplacedLogo(before?.portalLogoKey ?? null, key);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: key ? 'tenant.logo_set' : 'tenant.logo_removed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { key },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toBrandingResponse(updated);
  }

  /** Borra del almacenamiento el logo subido que deja de usarse (best-effort). */
  private async deleteReplacedLogo(previousKey: string | null, nextKey: string | null) {
    if (previousKey && previousKey !== nextKey) {
      await this.files.deleteObjects('public', [previousKey]).catch(() => undefined);
    }
  }

  /** ¿El tenant tiene una feature concreta (plan + overrides)? */
  private async hasFeature(tenantId: string, feature: TenantFeature): Promise<boolean> {
    const [subscription, overrides] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: { plan: { select: { slug: true, tenantFeatures: true } } },
      }),
      this.admin.tenantFeatureOverride.findMany({
        where: { tenantId, ...liveOverrideWhere() },
        select: { feature: true, enabled: true },
      }),
    ]);
    const base = subscription ? resolvePlanFeatures(subscription.plan) : [];
    const features = effectiveFeaturesFromList(
      base,
      overrides as { feature: TenantFeature; enabled: boolean }[],
    );
    return features.includes(feature);
  }

  /**
   * Comprueba que el dominio no lo usa otra cuenta. Si otra lo pidió y lleva
   * más de {@link UNVERIFIED_DOMAIN_HOLD_DAYS} días sin verificarlo, se le
   * quita (no puede bloquear para siempre al dueño real del dominio).
   */
  private async claimCustomDomain(
    tenantId: string,
    domain: string,
    meta: RequestMeta,
  ): Promise<void> {
    // Con y sin `www.` son el mismo sitio: otra cuenta no puede tener la otra forma.
    const taken = await this.admin.tenant.findFirst({
      where: { customDomain: { in: customDomainHosts(domain) }, id: { not: tenantId } },
      select: {
        id: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        customDomainPausedVerifiedAt: true,
        deletedAt: true,
      },
    });
    if (!taken?.customDomain) return;
    // Una cuenta borrada (anonimizada) ya no lo usa: se libera.
    if (taken.deletedAt) {
      await this.admin.tenant.update({
        where: { id: taken.id },
        data: {
          customDomain: null,
          customDomainVerifiedAt: null,
          customDomainPausedVerifiedAt: null,
          customDomainReadyAt: null,
        },
      });
      return;
    }
    // Activo (o en pausa por plan): sigue siendo suyo.
    if (taken.customDomainVerifiedAt || taken.customDomainPausedVerifiedAt) {
      await notifyClaimConflict(this.admin, { tenantId, kind: 'custom_domain', value: domain });
      throw new ConflictException({
        code: 'domain_taken',
        message: 'Ese dominio no se puede usar. Si es tuyo, escríbenos a soporte.',
      });
    }
    // Cuándo lo pidió: el último cambio de marca que lo dejó puesto.
    const requested = await this.admin.auditLog.findFirst({
      where: {
        tenantId: taken.id,
        action: 'tenant.branding.settings_changed',
        changes: { path: ['customDomain'], equals: taken.customDomain },
      },
      orderBy: { occurredAt: 'desc' },
      select: { occurredAt: true },
    });
    const holdUntil = requested
      ? requested.occurredAt.getTime() + UNVERIFIED_DOMAIN_HOLD_DAYS * 24 * 60 * 60 * 1000
      : 0;
    if (holdUntil > Date.now()) {
      await notifyClaimConflict(this.admin, { tenantId, kind: 'custom_domain', value: domain });
      throw new ConflictException({
        code: 'domain_pending_elsewhere',
        message:
          'Ese dominio todavía no está disponible. Si es tuyo, vuelve a intentarlo dentro de unos días o escríbenos a soporte.',
      });
    }
    await this.admin.tenant.update({
      where: { id: taken.id },
      data: {
        customDomain: null,
        customDomainVerifiedAt: null,
        customDomainPausedVerifiedAt: null,
        customDomainReadyAt: null,
      },
    });
    await this.audit.write({
      tenantId: taken.id,
      userId: null,
      action: 'tenant.custom_domain_released',
      entityType: 'Tenant',
      entityId: taken.id,
      changes: { customDomain: taken.customDomain, claimedByTenantId: tenantId },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  async updateBranding(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantBrandingInput;
    meta: RequestMeta;
  }): Promise<TenantBrandingResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const { input } = args;
    const data: Prisma.TenantUpdateInput = {};
    if (input.portalBrandColor !== undefined)
      data.portalBrandColor = input.portalBrandColor || null;
    if (input.webHeaderBranded !== undefined) data.webHeaderBranded = input.webHeaderBranded;
    if (input.portalLogoUrl !== undefined && input.portalLogoUrl.trim() !== tenant.portalLogoUrl) {
      // Una dirección pegada sustituye al logo subido.
      const raw = input.portalLogoUrl.trim();
      data.portalLogoKey = null;
      if (raw === '') {
        data.portalLogoUrl = null;
      } else {
        // El logo se sirve al navegador del visitante (sin riesgo), pero
        // TAMBIÉN se usa server-side: `next/og` (Satori) hace un fetch desde
        // el proceso del `web` para generar la imagen Open Graph del
        // tenant — sin esta validación, un tenant podía apuntar su logo a
        // una IP privada/servicio interno (SSRF ciego, disparado por
        // cualquiera que visite la página o por el crawler de una red
        // social al generar la vista previa del enlace). Misma guarda que
        // ya protege `externalSiteUrl`.
        await this.assertSafeExternalUrl(raw, 'portal_logo_url_invalid');
        data.portalLogoUrl = raw;
      }
    }
    if (input.googleSiteVerification !== undefined)
      data.googleSiteVerification = input.googleSiteVerification || null;
    if (input.googleAnalyticsId !== undefined) {
      const id = (input.googleAnalyticsId || '').trim().toUpperCase();
      if (id) {
        // El ID de medición es público (está en el HTML de cualquier web): sirve para
        // probar que una propiedad de GA4 es tuya, así que no puede ser el de la
        // plataforma. Si ya lo tiene puesto otro negocio se guarda igual (lo
        // necesitas en tu web: antes, el primero que lo ponía te lo bloqueaba), pero
        // ninguno de los dos puede conectar la propiedad hasta que lo aclare soporte.
        const platform = await this.admin.platformWebsite.findFirst({ select: { seo: true } });
        const platformId = String(
          (platform?.seo as { ga4MeasurementId?: string } | null)?.ga4MeasurementId ?? '',
        ).toUpperCase();
        if (platformId && id === platformId) {
          throw new BadRequestException({
            code: 'ga4_measurement_id_taken',
            message:
              'Ese ID de medición de Google Analytics ya lo usa otra web de TrasterOS. Pon el de tu propia propiedad.',
          });
        }
      }
      data.googleAnalyticsId = id || null;
    }
    if (input.ga4ApiSecret !== undefined) {
      const secret = input.ga4ApiSecret.trim();
      if (secret) {
        // Medir el pago desde el servidor es de Web Premium (quitarla, siempre).
        if (!(await this.hasFeature(args.tenantId, 'web_premium'))) {
          throw new ForbiddenException({
            code: 'feature_not_in_plan',
            message: 'Medir el pago desde el servidor está incluido en Web Premium',
            details: { requiredFeature: 'web_premium' },
          });
        }
        data.ga4ApiSecretEncrypted = this.crypto.encryptString(secret, args.tenantId);
      } else {
        data.ga4ApiSecretEncrypted = null;
      }
    }

    if (input.customDomain !== undefined) {
      const domain = input.customDomain.trim().toLowerCase();
      if (domain === '') {
        // Quitar el dominio siempre se permite (p. ej. tras un downgrade).
        data.customDomain = null;
        data.customDomainVerifiedAt = null;
        data.customDomainReadyAt = null;
        this.resetDomainState(data);
      } else if (domain !== tenant.customDomain) {
        // Setear/cambiar el dominio requiere la feature del plan.
        if (!(await this.hasFeature(args.tenantId, 'custom_domain'))) {
          throw new ForbiddenException({
            code: 'feature_not_in_plan',
            message: 'El dominio propio no está incluido en tu plan',
            details: { requiredFeature: 'custom_domain' },
          });
        }
        if (this.isPlatformHost(domain)) {
          throw new BadRequestException({
            code: 'domain_not_allowed',
            message: 'Ese dominio es de TrasterOS. Escribe un dominio tuyo.',
          });
        }
        if (tenant.externalSiteUrl && sameSite(hostnameOf(tenant.externalSiteUrl), domain)) {
          throw new BadRequestException({
            code: 'domain_is_external_site',
            message:
              'Tu web externa está en ese mismo dominio. Pon aquí el dominio en el que quieres la web de TrasterOS o cambia antes la dirección de tu web externa.',
          });
        }
        await this.claimCustomDomain(args.tenantId, domain, args.meta);
        data.customDomain = domain;
        // Cambiar el dominio invalida la verificación previa (el admin debe
        // reconfigurar el Proxy Host + SSL y reactivarlo).
        data.customDomainVerifiedAt = null;
        data.customDomainReadyAt = null;
        this.resetDomainState(data);
      }
    }

    let updated = tenant;
    if (Object.keys(data).length > 0) {
      try {
        updated = await this.admin.tenant.update({
          where: { id: args.tenantId },
          data: { ...data, webContentUpdatedAt: new Date() },
        });
      } catch (err) {
        // Otra cuenta ha tomado el dominio entre la comprobación y el guardado.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException({
            code: 'domain_taken',
            message: 'Ese dominio no se puede usar. Si es tuyo, escríbenos a soporte.',
          });
        }
        throw err;
      }
    }
    // Una dirección pegada sustituye al logo subido: el fichero se borra.
    if (data.portalLogoKey === null) await this.deleteReplacedLogo(tenant.portalLogoKey, null);
    // El Proxy Host del dominio anterior ya no hace falta: el super admin lo borra.
    if (
      tenant.customDomain &&
      data.customDomain !== undefined &&
      (typeof data.customDomain === 'string' || data.customDomain === null) &&
      data.customDomain !== tenant.customDomain &&
      (tenant.customDomainVerifiedAt ||
        tenant.customDomainPausedVerifiedAt ||
        tenant.customDomainReadyAt)
    ) {
      await recordDomainCleanup(this.admin, {
        tenantId: tenant.id,
        tenantName: tenant.name,
        domain: tenant.customDomain,
        newDomain: data.customDomain,
      });
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.branding.settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      // La clave de Measurement Protocol no se guarda en el registro: solo si se puso o se quitó.
      changes: ('ga4ApiSecretEncrypted' in data
        ? { ...data, ga4ApiSecretEncrypted: data.ga4ApiSecretEncrypted ? 'set' : 'removed' }
        : data) as unknown as Prisma.InputJsonValue,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return this.toBrandingResponse(updated);
  }

  /** Al quitar o cambiar el dominio, la comprobación y la pausa del anterior ya no valen. */
  private resetDomainState(data: Prisma.TenantUpdateInput): void {
    data.customDomainPausedVerifiedAt = null;
    data.customDomainCheckedAt = null;
    data.customDomainCheckOk = null;
    data.customDomainCheckIssue = null;
  }

  async getContractTemplate(tenantId: string): Promise<ContractTemplateDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { ...CONTRACT_TEMPLATE_SELECT, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Tenant no encontrado');
    return toContractTemplateDto(tenant);
  }

  async updateContractTemplate(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateContractTemplateInput;
    meta: RequestMeta;
  }): Promise<ContractTemplateDto> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Tenant no encontrado');
    // Cada plantilla solo cambia si viene; '' = volver a la de por defecto (null).
    const norm = (v: string | undefined) => (v?.trim() ? v : null);
    const data: {
      contractClauses?: string | null;
      housingContractClauses?: string | null;
      autoEndContracts?: boolean;
      moveOutEndOfMonth?: boolean;
      depositReturnDays?: number;
      returnedPaymentFee?: number | null;
      depositRegistryStorage?: boolean;
    } = {};
    if (args.input.depositRegistryStorage !== undefined) {
      data.depositRegistryStorage = args.input.depositRegistryStorage;
    }
    if (args.input.autoEndContracts !== undefined) {
      data.autoEndContracts = args.input.autoEndContracts;
    }
    if (args.input.moveOutEndOfMonth !== undefined) {
      data.moveOutEndOfMonth = args.input.moveOutEndOfMonth;
    }
    if (args.input.depositReturnDays !== undefined) {
      data.depositReturnDays = args.input.depositReturnDays;
    }
    if (args.input.returnedPaymentFee !== undefined) {
      // 0 = ninguno: el contrato no los menciona.
      data.returnedPaymentFee = args.input.returnedPaymentFee
        ? args.input.returnedPaymentFee
        : null;
    }
    if (args.input.clauses !== undefined) data.contractClauses = norm(args.input.clauses);
    if (args.input.housingClauses !== undefined) {
      data.housingContractClauses = norm(args.input.housingClauses);
    }
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data,
      select: CONTRACT_TEMPLATE_SELECT,
    });
    const clauses = updated.contractClauses;
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.contract_template.changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: {
        hasCustomClauses: clauses !== null,
        hasHousingClauses: updated.housingContractClauses !== null,
        autoEndContracts: updated.autoEndContracts,
        moveOutEndOfMonth: updated.moveOutEndOfMonth,
        depositReturnDays: updated.depositReturnDays,
        returnedPaymentFee:
          updated.returnedPaymentFee != null ? Number(updated.returnedPaymentFee) : null,
        depositRegistryStorage: updated.depositRegistryStorage,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return toContractTemplateDto(updated);
  }

  async getWebSettings(tenantId: string): Promise<WebSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        webTemplate: true,
        webHeadline: true,
        webAbout: true,
        webSections: true,
        webContent: true,
        webSeo: true,
        externalSiteUrl: true,
        webHeroImageKey: true,
        webHeroBackgroundKey: true,
        deletedAt: true,
      },
    });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Tenant no encontrado');
    return {
      template: isWebTemplate(tenant.webTemplate) ? tenant.webTemplate : 'default',
      headline: tenant.webHeadline,
      about: tenant.webAbout,
      sections: parseWebSections(tenant.webSections),
      content: parseWebContent(tenant.webContent),
      externalSiteUrl: tenant.externalSiteUrl,
      seo: parseWebSeo(tenant.webSeo),
      heroImageUrl: tenant.webHeroImageKey
        ? this.files.buildPublicUrl('public', tenant.webHeroImageKey)
        : null,
      heroBackgroundUrl: tenant.webHeroBackgroundKey
        ? this.files.buildPublicUrl('public', tenant.webHeroBackgroundKey)
        : null,
    };
  }

  /** URL firmada para subir una foto de la portada directo al bucket público. */
  async requestWebHeroUpload(
    tenantId: string,
    input: RequestWebHeroUploadInput,
  ): Promise<WebHeroUploadDto> {
    const ext =
      input.mimeType === 'image/png' ? 'png' : input.mimeType === 'image/webp' ? 'webp' : 'jpg';
    const key = `${tenantId}/web-hero/${input.slot}-${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: input.mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': input.mimeType } };
  }

  /**
   * Fija (o quita, con `key: null`) una foto de la portada. La que deja de
   * usarse se borra del almacenamiento.
   */
  async setWebHeroImage(args: {
    tenantId: string;
    actorUserId: string;
    input: SetWebHeroImageInput;
    meta: RequestMeta;
  }): Promise<WebSettingsResponse> {
    const { slot, key } = args.input;
    if (key) {
      if (!key.startsWith(`${args.tenantId}/web-hero/${slot}-`) || key.includes('..')) {
        throw new BadRequestException({
          code: 'invalid_hero_image_key',
          message: 'Foto no válida',
        });
      }
      // Los bytes reales: la URL firmada no fija el tipo ni el tamaño.
      await this.files.assertObjectMimeType(
        'public',
        key,
        WEB_HERO_MIME_TYPES,
        WEB_HERO_MAX_BYTES,
        {
          mustExist: true,
        },
      );
    }
    const field = slot === 'image' ? 'webHeroImageKey' : 'webHeroBackgroundKey';
    const before = await this.admin.tenant.findUnique({
      where: { id: args.tenantId },
      select: { webHeroImageKey: true, webHeroBackgroundKey: true },
    });
    await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: { [field]: key, webContentUpdatedAt: new Date() },
    });
    const previous = before?.[field] ?? null;
    if (previous && previous !== key) {
      await this.files.deleteObjects('public', [previous]).catch(() => undefined);
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: key ? 'tenant.web_hero_image_set' : 'tenant.web_hero_image_removed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { slot, key },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.getWebSettings(args.tenantId);
  }

  /** Hosts de la propia plataforma (no se puede apuntar una web externa a ellos). */
  private platformHosts(): string[] {
    const hosts = new Set<string>();
    for (const raw of [
      this.config.get('WEB_BASE_URL', { infer: true }),
      this.config.get('API_BASE_URL', { infer: true }),
      this.config.get('MINIO_PUBLIC_URL', { infer: true }),
    ]) {
      try {
        hosts.add(new URL(raw).hostname.toLowerCase());
      } catch {
        // env inválida — se ignora, no bloquea el resto de la validación.
      }
    }
    return [...hosts];
  }

  /** ¿Es un dominio de la plataforma o un subdominio suyo? */
  private isPlatformHost(host: string): boolean {
    const h = host.toLowerCase();
    return this.platformHosts().some((p) => h === p || h.endsWith(`.${p}`));
  }

  private externalUrlErrorMessage(reason: string): string {
    switch (reason) {
      case 'must_be_https':
        return 'La URL debe empezar por https://';
      case 'platform_host':
        return 'No puedes apuntar a un dominio de la propia plataforma';
      case 'own_domain':
        return 'Esa es la dirección de tu dominio propio: pon la dirección en la que está alojada tu web (la que te dio tu proveedor)';
      case 'private_ip':
      case 'dns_error':
        return 'Esa dirección no es accesible públicamente';
      default:
        return 'La URL no es válida';
    }
  }

  /**
   * Valida una URL EXTERNA que el backend vaya a usar de alguna forma
   * (proxy de la web externa del tenant, o cualquier otra URL que acabe
   * disparando una petición saliente nuestra): formato (https, no
   * IP-literal privada, no nuestro propio dominio) vía `parseExternalSiteUrl`
   * (shared, sin I/O) + resolución DNS del hostname re-chequeada contra los
   * mismos rangos prohibidos (el hostname puede ser un dominio, no un literal
   * de IP — quien luego use la URL debe hacer la MISMA doble comprobación en
   * cada request, como defensa contra DNS rebinding).
   */
  private async assertSafeExternalUrl(url: string, errorCode: string): Promise<void> {
    const check = parseExternalSiteUrl(url, this.platformHosts());
    if (!check.ok) {
      throw new BadRequestException({
        code: errorCode,
        message: this.externalUrlErrorMessage(check.reason),
        details: { reason: check.reason },
      });
    }
    // Si el hostname YA es un literal de IP, `parseExternalSiteUrl` lo validó
    // por completo — resolverlo por DNS no aporta nada (y `dns.lookup` con
    // corchetes de IPv6 puede fallar). La resolución solo aplica a dominios.
    if (isIpLiteralHostname(check.hostname)) return;
    let resolvedIp: string;
    try {
      resolvedIp = (await dns.lookup(check.hostname)).address;
    } catch {
      throw new BadRequestException({
        code: errorCode,
        message: this.externalUrlErrorMessage('dns_error'),
        details: { reason: 'dns_error' },
      });
    }
    if (isDisallowedIp(resolvedIp)) {
      throw new BadRequestException({
        code: errorCode,
        message: this.externalUrlErrorMessage('private_ip'),
        details: { reason: 'private_ip' },
      });
    }
  }

  async updateWebSettings(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateWebSettingsInput;
    meta: RequestMeta;
  }): Promise<WebSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Tenant no encontrado');
    const { input } = args;
    const data: Prisma.TenantUpdateInput = {};

    // URL de la web externa: '' = borrarla; undefined = no tocarla.
    let externalSiteUrlToSave: string | null | undefined;
    if (input.externalSiteUrl !== undefined) {
      const raw = input.externalSiteUrl.trim();
      if (raw === '') {
        externalSiteUrlToSave = null;
      } else {
        // Ni la plataforma ni el propio dominio del tenant (con o sin `www`):
        // la web se pediría a sí misma sin fin.
        const host = hostnameOf(raw);
        const reason =
          host && this.isPlatformHost(host)
            ? 'platform_host'
            : host && tenant.customDomain && sameSite(host, tenant.customDomain)
              ? 'own_domain'
              : null;
        if (reason) {
          throw new BadRequestException({
            code: 'external_site_url_invalid',
            message: this.externalUrlErrorMessage(reason),
            details: { reason },
          });
        }
        await this.assertSafeExternalUrl(raw, 'external_site_url_invalid');
        externalSiteUrlToSave = raw;
      }
      data.externalSiteUrl = externalSiteUrlToSave;
    }

    if (input.template !== undefined) {
      if (input.template === 'external') {
        if (!tenant.customDomainVerifiedAt) {
          throw new BadRequestException({
            code: 'custom_domain_required',
            message: 'Configura y verifica tu dominio propio antes de usar una web externa',
          });
        }
        const effectiveUrl =
          externalSiteUrlToSave !== undefined ? externalSiteUrlToSave : tenant.externalSiteUrl;
        if (!effectiveUrl) {
          throw new BadRequestException({
            code: 'external_site_url_required',
            message: 'Indica la URL de tu web externa',
          });
        }
      }
      data.webTemplate = input.template;
    }

    // '' = borrar (null); undefined = no tocar.
    if (input.headline !== undefined) data.webHeadline = input.headline || null;
    if (input.about !== undefined) data.webAbout = input.about || null;
    if (input.sections !== undefined) {
      // Merge parcial sobre las secciones actuales.
      const current = parseWebSections(tenant.webSections);
      data.webSections = { ...current, ...input.sections } as unknown as Prisma.InputJsonValue;
    }
    if (input.content !== undefined) {
      // Merge parcial sobre el copy actual (cada sección se sobrescribe entera).
      const current = parseWebContent(tenant.webContent);
      data.webContent = { ...current, ...input.content } as unknown as Prisma.InputJsonValue;
    }
    if (input.seo !== undefined) {
      // Merge parcial; '' borra el campo (vuelve al texto generado).
      const merged: Record<string, unknown> = { ...parseWebSeo(tenant.webSeo), ...input.seo };
      data.webSeo = parseWebSeo(merged) as unknown as Prisma.InputJsonValue;
    }
    if (Object.keys(data).length > 0) {
      await this.admin.tenant.update({
        where: { id: args.tenantId },
        data: { ...data, webContentUpdatedAt: new Date() },
      });
      await this.audit.write({
        tenantId: args.tenantId,
        userId: args.actorUserId,
        action: 'tenant.web_settings.changed',
        entityType: 'Tenant',
        entityId: args.tenantId,
        // Qué títulos de SEO se tocaron (SEO Avanzado propone la actuación en su página).
        changes: {
          ...data,
          ...(input.seo !== undefined ? { webSeoFields: Object.keys(input.seo) } : {}),
        } as unknown as Prisma.InputJsonValue,
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
      // Purga la caché de la web pública para que el cambio se vea al instante.
      await this.revalidateLanding(tenant.slug);
    }
    return this.getWebSettings(args.tenantId);
  }

  async getReferrals(tenantId: string): Promise<TenantReferralSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return this.referralsDto(tenant);
  }

  private referralsDto(t: {
    referralEnabled: boolean;
    referralRewardType: TenantReferralSettingsResponse['referralRewardType'];
    referralRewardValue: unknown;
    referralFriendRewardType: string | null;
    referralFriendRewardValue: unknown;
    referralMaxRewardsPerYear: number | null;
  }): TenantReferralSettingsResponse {
    return {
      referralEnabled: t.referralEnabled,
      referralRewardType: t.referralRewardType,
      referralRewardValue: Number(t.referralRewardValue),
      referralFriendRewardType:
        t.referralFriendRewardType === 'percentage' || t.referralFriendRewardType === 'fixed'
          ? t.referralFriendRewardType
          : null,
      referralFriendRewardValue: Number(t.referralFriendRewardValue),
      referralMaxRewardsPerYear: t.referralMaxRewardsPerYear,
    };
  }

  async updateReferrals(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantReferralSettingsInput;
    meta: RequestMeta;
  }): Promise<TenantReferralSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        referralEnabled: args.input.referralEnabled,
        referralRewardType: args.input.referralRewardType,
        referralRewardValue: args.input.referralRewardValue,
        // Lo que no se envía se queda como estaba.
        ...(args.input.referralFriendRewardType !== undefined
          ? { referralFriendRewardType: args.input.referralFriendRewardType }
          : {}),
        ...(args.input.referralFriendRewardValue !== undefined
          ? { referralFriendRewardValue: args.input.referralFriendRewardValue }
          : {}),
        ...(args.input.referralMaxRewardsPerYear !== undefined
          ? { referralMaxRewardsPerYear: args.input.referralMaxRewardsPerYear }
          : {}),
      },
    });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.referrals.settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: {
        referralEnabled: { from: tenant.referralEnabled, to: updated.referralEnabled },
        referralRewardType: { from: tenant.referralRewardType, to: updated.referralRewardType },
        referralRewardValue: {
          from: Number(tenant.referralRewardValue),
          to: Number(updated.referralRewardValue),
        },
        friendReward: {
          from: `${tenant.referralFriendRewardType ?? 'ninguna'} ${Number(tenant.referralFriendRewardValue)}`,
          to: `${updated.referralFriendRewardType ?? 'ninguna'} ${Number(updated.referralFriendRewardValue)}`,
        },
        maxRewardsPerYear: {
          from: tenant.referralMaxRewardsPerYear,
          to: updated.referralMaxRewardsPerYear,
        },
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return this.referralsDto(updated);
  }

  async getAccess(tenantId: string): Promise<TenantAccessSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    return {
      extraAccessLimit: tenant.extraAccessLimit,
      nightPassEnabled: tenant.nightPassEnabled,
      nightPassPrice: Number(tenant.nightPassPrice),
      accessCutMode: tenant.accessCutMode as TenantAccessSettingsResponse['accessCutMode'],
      accessCutDays: tenant.accessCutDays,
      accessAlerts: accessAlertSettings(tenant.accessAlerts),
    };
  }

  async updateAccess(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateTenantAccessSettingsInput;
    meta: RequestMeta;
  }): Promise<TenantAccessSettingsResponse> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException('Tenant no encontrado');
    }
    const updated = await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        ...(args.input.extraAccessLimit !== undefined
          ? { extraAccessLimit: args.input.extraAccessLimit }
          : {}),
        ...(args.input.nightPassEnabled !== undefined
          ? { nightPassEnabled: args.input.nightPassEnabled }
          : {}),
        ...(args.input.nightPassPrice !== undefined
          ? { nightPassPrice: args.input.nightPassPrice }
          : {}),
        ...(args.input.accessCutMode !== undefined
          ? { accessCutMode: args.input.accessCutMode }
          : {}),
        ...(args.input.accessCutDays !== undefined
          ? { accessCutDays: args.input.accessCutDays }
          : {}),
        ...(args.input.accessAlerts !== undefined
          ? {
              accessAlerts: {
                ...accessAlertSettings(tenant.accessAlerts),
                ...args.input.accessAlerts,
              },
            }
          : {}),
      },
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.actorUserId,
      action: 'tenant.access.settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: { ...args.input },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return {
      extraAccessLimit: updated.extraAccessLimit,
      nightPassEnabled: updated.nightPassEnabled,
      nightPassPrice: Number(updated.nightPassPrice),
      accessCutMode: updated.accessCutMode as TenantAccessSettingsResponse['accessCutMode'],
      accessCutDays: updated.accessCutDays,
      accessAlerts: accessAlertSettings(updated.accessAlerts),
    };
  }
}

const CONTRACT_TEMPLATE_SELECT = {
  contractClauses: true,
  housingContractClauses: true,
  autoEndContracts: true,
  moveOutEndOfMonth: true,
  depositReturnDays: true,
  returnedPaymentFee: true,
  depositRegistryStorage: true,
} satisfies Prisma.TenantSelect;

function toContractTemplateDto(
  t: Prisma.TenantGetPayload<{ select: typeof CONTRACT_TEMPLATE_SELECT }>,
): ContractTemplateDto {
  return {
    clauses: t.contractClauses,
    housingClauses: t.housingContractClauses,
    autoEndContracts: t.autoEndContracts,
    moveOutEndOfMonth: t.moveOutEndOfMonth,
    depositReturnDays: t.depositReturnDays,
    returnedPaymentFee: t.returnedPaymentFee != null ? Number(t.returnedPaymentFee) : null,
    depositRegistryStorage: t.depositRegistryStorage,
  };
}
