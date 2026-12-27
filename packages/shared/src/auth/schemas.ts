import { z } from 'zod';

import { sanitizeLandingPath } from '../communications/schemas';
import { isValidIban, normalizeIban } from '../sepa';
import { Ga4ApiSecretSchema, Ga4ClientContextSchema } from '../web/ga4-measurement';
import { isReservedTenantSlug, RESERVED_TENANT_SLUG_MESSAGE } from '../web/subdomain';

import { TWO_FACTOR_POLICY_MAX_ROLES, TwoFactorPolicyScopeEnum } from './two-factor-policy';

/**
 * Regla de slug: solo minusculas, digitos y guiones simples. Sin guion al
 * inicio o al final, sin guiones consecutivos. Longitud 3-63 (limite de
 * dominio DNS).
 */
const slugRegex = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const passwordSchema = z
  .string()
  .min(8, 'La contrasena debe tener al menos 8 caracteres')
  .max(128, 'La contrasena no puede tener mas de 128 caracteres')
  .refine((p) => /[A-Z]/.test(p), 'Debe incluir al menos una mayuscula')
  .refine((p) => /[a-z]/.test(p), 'Debe incluir al menos una minuscula')
  .refine((p) => /\d/.test(p), 'Debe incluir al menos un digito');

/**
 * POST /auth/register — body.
 *
 * `tenantSlug` es opcional: si se omite, el backend lo deriva de `tenantName`
 * y le aplica un sufijo numerico si colisiona.
 */
/**
 * Planes de serie que se pueden elegir al darse de alta. No es la lista
 * cerrada: vale cualquier plan activo y público del catálogo (el servidor lo
 * comprueba); esta sirve donde no hay catálogo (enlaces del blog).
 */
export const REGISTER_PLAN_SLUGS = ['basic', 'starter', 'pro', 'administrador'] as const;
/** Slug de un plan (los de serie o uno creado en el panel). */
export type RegisterPlanSlug = string;
/** Plan de la prueba si no se elige otro. */
export const DEFAULT_TRIAL_PLAN_SLUG: RegisterPlanSlug = 'starter';

export const RegisterSchema = z.object({
  tenantName: z
    .string()
    .trim()
    .min(2, 'El nombre de la empresa debe tener al menos 2 caracteres')
    .max(100, 'El nombre de la empresa no puede tener mas de 100 caracteres'),
  tenantSlug: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, 'El identificador debe tener al menos 3 caracteres')
    .max(63, 'El identificador no puede tener más de 63 caracteres')
    .regex(slugRegex, 'Solo letras, dígitos y guiones (no al inicio ni al final)')
    .refine((slug) => !isReservedTenantSlug(slug), RESERVED_TENANT_SLUG_MESSAGE)
    .optional(),
  fullName: z
    .string()
    .trim()
    .min(2, 'El nombre debe tener al menos 2 caracteres')
    .max(200, 'El nombre no puede tener mas de 200 caracteres'),
  email: z.string().trim().toLowerCase().email('Email no valido').max(254, 'Email demasiado largo'),
  password: passwordSchema,
  acceptTerms: z
    .boolean()
    .refine((v) => v === true, { message: 'Debes aceptar los terminos y condiciones' }),
  /** De dónde vino la visita (lo guarda el navegador; va a su lead). */
  utmSource: z.string().trim().max(120).optional(),
  utmMedium: z.string().trim().max(120).optional(),
  utmCampaign: z.string().trim().max(120).optional(),
  /** Primera página que vio en trasteros.pro (la ruta; cuenta las altas desde Google). */
  landingPath: z
    .string()
    .trim()
    .max(300)
    .optional()
    .transform((v) => sanitizeLandingPath(v)),
  /** Código de comercial: del enlace o el QR del comercial, o escrito a mano. */
  salesCode: z.string().trim().max(40).optional(),
  /** `link` si lo puso el enlace del comercial; `typed` si lo escribió el cliente. */
  salesCodeFrom: z.enum(['link', 'typed']).optional(),
  /** Plan con el que empieza la prueba (sus límites valen desde el primer día). */
  planSlug: z
    .string()
    .trim()
    .toLowerCase()
    .max(64)
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  /**
   * Identificador de GA4 de trasteros.pro de este navegador (solo con
   * «Aceptar todas»): el alta y la verificación del correo se mandan desde el
   * servidor (cuentan aunque el correo se confirme en otro navegador).
   */
  ga4: Ga4ClientContextSchema.optional(),
});
export type RegisterInput = z.infer<typeof RegisterSchema>;

/**
 * POST /auth/login — body.
 *
 * Exigimos `tenantSlug` explicitamente: el mismo email puede repetirse entre
 * tenants distintos, asi que la pareja `(tenantSlug, email)` identifica
 * univocamente al usuario.
 */
export const LoginSchema = z.object({
  tenantSlug: z.string().trim().toLowerCase().min(3).max(63).regex(slugRegex, 'Slug invalido'),
  email: z.string().trim().toLowerCase().email('Email no valido').max(320, 'Email demasiado largo'),
  password: z.string().min(1, 'La contrasena es obligatoria'),
});
export type LoginInput = z.infer<typeof LoginSchema>;

const tokenRegex = /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{20,}$/;

/** POST /auth/verify-email — body. */
export const VerifyEmailSchema = z.object({
  token: z.string().regex(tokenRegex, 'Token de verificacion invalido'),
});
export type VerifyEmailInput = z.infer<typeof VerifyEmailSchema>;

/** POST /auth/resend-verification — body. */
export const ResendVerificationSchema = z.object({
  tenantSlug: z.string().trim().toLowerCase().min(3).max(63).regex(slugRegex, 'Slug invalido'),
  email: z.string().trim().toLowerCase().email('Email no valido').max(320, 'Email demasiado largo'),
});
export type ResendVerificationInput = z.infer<typeof ResendVerificationSchema>;

/** POST /auth/password/forgot — body. */
export const ForgotPasswordSchema = z.object({
  tenantSlug: z.string().trim().toLowerCase().min(3).max(63).regex(slugRegex, 'Slug invalido'),
  email: z.string().trim().toLowerCase().email('Email no valido').max(320, 'Email demasiado largo'),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordSchema>;

/** POST /auth/forgot-tenant — body: recuerda por correo el identificador de la empresa. */
export const ForgotTenantSchema = z.object({
  email: z.string().trim().toLowerCase().email('Email no valido').max(320, 'Email demasiado largo'),
});
export type ForgotTenantInput = z.infer<typeof ForgotTenantSchema>;

/** POST /auth/password/reset — body. */
export const ResetPasswordSchema = z.object({
  token: z.string().regex(tokenRegex, 'Token invalido'),
  password: passwordSchema,
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordSchema>;

// ============================================================================
// 2FA TOTP
// ============================================================================

const totpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'El codigo debe tener 6 digitos');

const recoveryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(8, 'Codigo de recuperacion invalido')
  .max(20, 'Codigo de recuperacion invalido');

/** POST /auth/2fa/verify — body. Activa 2FA con el primer codigo TOTP. */
export const Verify2faSetupSchema = z.object({
  code: totpCodeSchema,
});
export type Verify2faSetupInput = z.infer<typeof Verify2faSetupSchema>;

/** POST /auth/2fa/setup — body. Activar pide la contraseña actual. */
export const Setup2faSchema = z.object({
  currentPassword: z.string().min(1, 'La contraseña actual es obligatoria'),
});
export type Setup2faInput = z.infer<typeof Setup2faSchema>;

/** POST /auth/2fa/disable — body. Requiere password + un metodo de prueba. */
export const Disable2faSchema = z
  .object({
    currentPassword: z.string().min(1, 'La contrasena actual es obligatoria'),
    code: totpCodeSchema.optional(),
    recoveryCode: recoveryCodeSchema.optional(),
  })
  .refine((v) => v.code !== undefined || v.recoveryCode !== undefined, {
    message: 'Debes enviar el codigo TOTP o un codigo de recuperacion',
    path: ['code'],
  });
export type Disable2faInput = z.infer<typeof Disable2faSchema>;

/** POST /auth/2fa/recovery-codes/regenerate — body. */
export const Regenerate2faRecoveryCodesSchema = z.object({
  currentPassword: z.string().min(1, 'La contrasena actual es obligatoria'),
  code: totpCodeSchema,
});
export type Regenerate2faRecoveryCodesInput = z.infer<typeof Regenerate2faRecoveryCodesSchema>;

/** POST /auth/2fa/challenge — body. */
export const Challenge2faSchema = z
  .object({
    pendingToken: z.string().min(20),
    code: totpCodeSchema.optional(),
    recoveryCode: recoveryCodeSchema.optional(),
  })
  .refine((v) => v.code !== undefined || v.recoveryCode !== undefined, {
    message: 'Debes enviar el codigo TOTP o un codigo de recuperacion',
    path: ['code'],
  });
export type Challenge2faInput = z.infer<typeof Challenge2faSchema>;

// ============================================================================
// 2FA enrolment forzoso (regla de 2FA del negocio)
// ============================================================================

/**
 * POST /auth/2fa/enrol-required/setup — body. El endpoint es publico
 * (sin JwtAuthGuard); la autenticacion la aporta el `enrolmentToken` JWT
 * corto que devuelve el login cuando el tenant exige 2FA al user.
 */
export const Enrol2faRequiredSetupSchema = z.object({
  enrolmentToken: z.string().min(20),
});
export type Enrol2faRequiredSetupInput = z.infer<typeof Enrol2faRequiredSetupSchema>;

/**
 * POST /auth/2fa/enrol-required/verify — body. Verifica el primer codigo
 * TOTP, activa 2FA, emite recovery codes (una sola vez) y la sesion
 * (access + refresh cookie) en una unica llamada.
 */
export const Enrol2faRequiredVerifySchema = z.object({
  enrolmentToken: z.string().min(20),
  code: totpCodeSchema,
});
export type Enrol2faRequiredVerifyInput = z.infer<typeof Enrol2faRequiredVerifySchema>;

// ============================================================================
// Politica de seguridad del tenant
// ============================================================================

/**
 * PATCH /settings/tenant/security — body. Solo el propietario. Elige a quién
 * exige el negocio la verificación en dos pasos: `twoFactorScope` (nadie,
 * propietarios y gestores, todo el equipo) y, además, roles a medida
 * concretos (`twoFactorRoleIds`). Se acepta todavía el antiguo
 * `requireTwoFactorForManagers` (true = propietarios y gestores, false =
 * nadie; no toca los roles a medida). Al activar NO se cierran sesiones: quien
 * no la tenga la activará al entrar o al renovarse su sesión.
 */
export const UpdateTenantSecuritySettingsSchema = z
  .object({
    requireTwoFactorForManagers: z.boolean().optional(),
    twoFactorScope: TwoFactorPolicyScopeEnum.optional(),
    twoFactorRoleIds: z
      .array(z.string().uuid())
      .max(TWO_FACTOR_POLICY_MAX_ROLES)
      .transform((ids) => [...new Set(ids)])
      .optional(),
  })
  .refine(
    (v) =>
      v.requireTwoFactorForManagers !== undefined ||
      v.twoFactorScope !== undefined ||
      v.twoFactorRoleIds !== undefined,
    { message: 'Indica a quién se exige la verificación en dos pasos', path: ['twoFactorScope'] },
  );
export type UpdateTenantSecuritySettingsInput = z.infer<typeof UpdateTenantSecuritySettingsSchema>;

/** Zona horaria IANA válida (la comprueba el motor de Intl del entorno). */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * PATCH /settings/tenant/profile — nombre comercial del negocio (web, portal,
 * correos) y zona horaria (decide «hoy», los avisos y las fechas de factura).
 */
export const UpdateTenantProfileSchema = z
  .object({
    name: z.string().trim().min(2, 'Indica el nombre del negocio').max(120).optional(),
    timezone: z.string().trim().refine(isValidTimeZone, 'Zona horaria no válida').optional(),
    /** `''` lo quita. */
    contactPhone: z
      .string()
      .trim()
      .max(40)
      .refine((v) => v === '' || /^[+\d][\d\s().-]{5,}$/.test(v), 'Teléfono no válido')
      .optional(),
    contactEmail: z.string().trim().toLowerCase().email().max(320).or(z.literal('')).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Nada que cambiar',
  });
export type UpdateTenantProfileInput = z.infer<typeof UpdateTenantProfileSchema>;

/**
 * PATCH /settings/tenant/billing — body. Solo rol `owner`. Activa o
 * desactiva el cobro automatico al emitir factura: con el flag activo,
 * cada factura emitida encola un cobro al metodo de pago predeterminado
 * del cliente (las facturas sin metodo quedan pendientes sin error).
 */
export const UpdateTenantBillingSettingsSchema = z
  .object({
    autoChargeOnIssue: z.boolean().optional(),
    /** Emite automáticamente las facturas recurrentes (opt-in) en vez de dejarlas en borrador. */
    autoIssueRecurring: z.boolean().optional(),
    /** Recargo por mora (opt-in): emite una factura de recargo a los N días de vencimiento. */
    lateFeeEnabled: z.boolean().optional(),
    lateFeeType: z.enum(['percentage', 'fixed']).optional(),
    lateFeeValue: z.number().nonnegative().max(100_000).optional(),
    lateFeeGraceDays: z.number().int().min(0).max(120).optional(),
    /** Días de plazo para pagar, contados desde que se emite la factura. */
    invoiceDueDays: z.number().int().min(0).max(120).optional(),
    /**
     * Primer pago mensual: a partir de este día del mes, incluye también el mes
     * siguiente completo (null = desactivado).
     */
    firstPaymentNextMonthFromDay: z.number().int().min(2).max(28).nullable().optional(),
    /** Reintentos de cobro automático de las facturas vencidas (opt-in, requiere auto-charge). */
    autoChargeRetryEnabled: z.boolean().optional(),
    autoChargeRetryMax: z.number().int().min(1).max(10).optional(),
    autoChargeRetryIntervalDays: z.number().int().min(1).max(30).optional(),
    /** IBAN para pagos por transferencia ('' = quitar). Sale en el correo de cada factura. */
    transferIban: z
      .string()
      .trim()
      .max(42)
      .refine((v) => v === '' || isValidIban(v), 'IBAN no válido')
      .transform((v) => (v === '' ? '' : normalizeIban(v)))
      .optional(),
    /** Formas de pago sin pasarela que el inquilino puede elegir (cada una opt-in). */
    offlineTransferEnabled: z.boolean().optional(),
    offlineCashEnabled: z.boolean().optional(),
    offlineSepaEnabled: z.boolean().optional(),
  })
  .refine((v) => v.lateFeeType !== 'percentage' || (v.lateFeeValue ?? 0) <= 100, {
    // El mismo tope que en el escalado de impagos (collections/dunning.ts).
    message: 'Un recargo en porcentaje no pasa del 100 %',
    path: ['lateFeeValue'],
  });
export type UpdateTenantBillingSettingsInput = z.infer<typeof UpdateTenantBillingSettingsSchema>;

/**
 * PATCH /settings/tenant/reviews — body. Activa la auto-solicitud de
 * valoraciones (NPS) N días tras firmar el contrato. Opt-in por tenant.
 */
export const UpdateTenantReviewsSettingsSchema = z.object({
  reviewsAutoRequest: z.boolean().optional(),
  reviewRequestDelayDays: z.number().int().min(1).max(180).optional(),
  /** Link "deja tu reseña" en Google Business Profile (vacío = desactivado). */
  googleReviewUrl: z
    .string()
    .trim()
    .url()
    .max(500)
    // Solo https: se enlaza en la web pública del negocio.
    .refine((u) => u.startsWith('https://'), 'El enlace debe empezar por https://')
    .optional()
    .or(z.literal('')),
  /** Recordar a los 7 días a quien no ha respondido. */
  reviewsReminderEnabled: z.boolean().optional(),
  /** Pedir una valoración al año a los inquilinos que siguen. */
  reviewsYearlyEnabled: z.boolean().optional(),
});
export type UpdateTenantReviewsSettingsInput = z.infer<typeof UpdateTenantReviewsSettingsSchema>;

/** Informe mensual por email al operador (opt-in). */
export const UpdateMonthlyDigestSchema = z.object({
  enabled: z.boolean(),
});
export type UpdateMonthlyDigestInput = z.infer<typeof UpdateMonthlyDigestSchema>;

/** White-label del portal del inquilino: color de marca (hex) + URL del logo. */
/**
 * Nombre de host de un dominio propio: sin esquema, puerto ni ruta; al menos un
 * punto (dominio con TLD). Se valida el formato aquí y se normaliza a
 * minúsculas en el backend.
 */
export const HOSTNAME_REGEX = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

/** ¿Es un hostname de dominio propio válido (formato, no resolución DNS)? */
export function isValidCustomDomain(value: string): boolean {
  const v = value.trim();
  return v.length > 0 && v.length <= 253 && HOSTNAME_REGEX.test(v);
}

/** Formatos admitidos para el favicon (sin SVG: se sirve desde el dominio de ficheros). */
export const TENANT_FAVICON_MIME_TYPES = ['image/png', 'image/x-icon'] as const;
export const RequestTenantFaviconUploadSchema = z.object({
  mimeType: z.enum(TENANT_FAVICON_MIME_TYPES),
});
export type RequestTenantFaviconUploadInput = z.infer<typeof RequestTenantFaviconUploadSchema>;
/** `null` quita el favicon (vuelve el de TrasterOS). */
export const SetTenantFaviconSchema = z.object({ key: z.string().min(1).max(300).nullable() });
export type SetTenantFaviconInput = z.infer<typeof SetTenantFaviconSchema>;

/**
 * Imagen para redes (Open Graph) de la web del tenant (SEO web F9). JPG o PNG
 * (sin WebP: el generador de la imagen de 1200×630 no lo lee). Máx. 5 MB.
 */
export const TENANT_OG_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'] as const;
export const TENANT_OG_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const RequestTenantOgImageUploadSchema = z.object({
  mimeType: z.enum(TENANT_OG_IMAGE_MIME_TYPES),
});
export type RequestTenantOgImageUploadInput = z.infer<typeof RequestTenantOgImageUploadSchema>;
/** `null` quita la imagen (vuelve la generada con el nombre, el color y el logo). */
export const SetTenantOgImageSchema = z.object({ key: z.string().min(1).max(300).nullable() });
export type SetTenantOgImageInput = z.infer<typeof SetTenantOgImageSchema>;

/**
 * Formatos admitidos para el logo subido. Sin SVG (se sirve desde el dominio de
 * ficheros) ni WebP (el generador de iconos de la app no lo lee).
 */
export const TENANT_LOGO_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export const TENANT_LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const RequestTenantLogoUploadSchema = z.object({
  mimeType: z.enum(TENANT_LOGO_MIME_TYPES),
});
export type RequestTenantLogoUploadInput = z.infer<typeof RequestTenantLogoUploadSchema>;
/** `null` quita el logo. */
export const SetTenantLogoSchema = z.object({ key: z.string().min(1).max(300).nullable() });
export type SetTenantLogoInput = z.infer<typeof SetTenantLogoSchema>;

export const UpdateTenantBrandingSchema = z.object({
  /** Color de marca en hex (#RRGGBB); '' lo desactiva. */
  portalBrandColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Color hex (#RRGGBB)')
    .optional()
    .or(z.literal('')),
  /** Cabecera de la web pública con el color de la marca. */
  webHeaderBranded: z.boolean().optional(),
  /** URL pública del logo; '' lo quita. */
  portalLogoUrl: z.string().trim().url().max(500).optional().or(z.literal('')),
  /** Dominio propio (white-label); '' lo quita. Requiere el plan/feature. */
  customDomain: z
    .string()
    .trim()
    .max(253)
    .regex(HOSTNAME_REGEX, 'Dominio no válido (p. ej. trasteros.com)')
    .optional()
    .or(z.literal('')),
  /** Contenido de la meta tag de verificación de Google Search Console; '' la quita. */
  googleSiteVerification: z.string().trim().max(255).optional().or(z.literal('')),
  /** Measurement ID de Google Analytics 4 (`G-XXXXXXXXXX`); '' lo quita. */
  googleAnalyticsId: z
    .string()
    .trim()
    .regex(/^G-[A-Za-z0-9]{4,}$/, 'Formato G-XXXXXXXXXX')
    .optional()
    .or(z.literal('')),
  /**
   * Clave secreta de la API de Measurement Protocol de su GA4 (el primer pago
   * se manda desde el servidor). Se guarda cifrada y no se devuelve; `''` la
   * quita. Solo con Web Premium.
   */
  ga4ApiSecret: Ga4ApiSecretSchema.optional(),
});
export type UpdateTenantBrandingInput = z.infer<typeof UpdateTenantBrandingSchema>;

/** PATCH /settings/tenant/access — accesos adicionales + pase nocturno. */
export const UpdateTenantAccessSettingsSchema = z.object({
  extraAccessLimit: z.number().int().min(0).max(10).optional(),
  /** Pase nocturno: el inquilino compra un código de un solo uso que salta el toque de queda. */
  nightPassEnabled: z.boolean().optional(),
  nightPassPrice: z.number().min(0).max(1000).optional(),
  /** Qué corta el impago: todo, solo los accesos adicionales o nada. */
  accessCutMode: z.enum(['all', 'extras', 'none']).optional(),
  /** Días tras el vencimiento hasta cortar. */
  accessCutDays: z.number().int().min(1).max(90).optional(),
  accessAlerts: z
    .object({
      cutAttempt: z.boolean(),
      repeatedFailures: z.boolean(),
      nightAttempt: z.boolean(),
      deviceOffline: z.boolean(),
    })
    .partial()
    .optional(),
});
export type UpdateTenantAccessSettingsInput = z.infer<typeof UpdateTenantAccessSettingsSchema>;
