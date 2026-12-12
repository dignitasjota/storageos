import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * «Qué se hizo» en las acciones en las que los nombres de los campos no bastan:
 * el antes y el después, o sobre qué fila se actuó. Va aparte para que los
 * controladores no tengan que saber nada del registro.
 */
export interface AuditSnapshot {
  targetTenantId?: string;
  /** Nombre del objetivo cuando la fila puede dejar de existir. */
  targetLabel?: string;
  /** Lo que se suma al detalle de la entrada. */
  details?: Record<string, unknown>;
}

interface SnapshotContext {
  db: PrismaAdminService;
  params: Record<string, string>;
  body?: Record<string, unknown> | null;
}

interface SnapshotHook {
  /** Antes de ejecutar (p. ej. la fila que se va a borrar). */
  before?: (ctx: SnapshotContext) => Promise<unknown>;
  /** Después, con lo leído antes. */
  after: (ctx: SnapshotContext, before: unknown) => Promise<AuditSnapshot | null>;
}

/** Campos que nunca van al registro, aunque cambien: claves, secretos y cuentas. */
const SECRET_FIELD = /encrypted|secret|password|token|apiKey|webhook|iban/i;
const IGNORED_FIELD = new Set(['id', 'createdAt', 'updatedAt', 'updatedById', 'contentUpdatedAt']);
/** Un texto o un bloque más largo se resume: el registro no es una copia. */
const MAX_VALUE_LENGTH = 300;

/** Fechas y decimales como texto o número, y lo muy largo recortado. */
function compact(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    return value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…` : value;
  }
  if (typeof value !== 'object') return value;
  // Un decimal de la base de datos saldría como texto.
  const decimal = value as { toNumber?: () => number };
  if (typeof decimal.toNumber === 'function') return decimal.toNumber();
  const json = JSON.stringify(value);
  if (json.length > MAX_VALUE_LENGTH) return '(contenido largo)';
  return JSON.parse(json) as unknown;
}

/** Solo lo que ha cambiado, con el valor de antes y el de ahora. */
export function settingsDiff(before: unknown, after: unknown): Record<string, unknown> {
  const a = (before ?? {}) as Record<string, unknown>;
  const b = (after ?? {}) as Record<string, unknown>;
  const changed: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (IGNORED_FIELD.has(key)) continue;
    if (JSON.stringify(a[key] ?? null) === JSON.stringify(b[key] ?? null)) continue;
    changed[key] = SECRET_FIELD.test(key)
      ? { before: '(oculto)', after: '(cambiado)' }
      : { before: compact(a[key]), after: compact(b[key]) };
  }
  return changed;
}

function settingsHook(
  read: (db: PrismaAdminService, ctx: SnapshotContext) => PromiseLike<unknown>,
  label?: string | ((row: Record<string, unknown>) => string | undefined),
): SnapshotHook {
  return {
    before: async (ctx) => read(ctx.db, ctx),
    after: async (ctx, before) => {
      const now = await read(ctx.db, ctx);
      const row = (now ?? before) as Record<string, unknown> | null;
      const targetLabel = typeof label === 'function' ? row && label(row) : label;
      return {
        ...(targetLabel ? { targetLabel } : {}),
        details: { changed: settingsDiff(before, now) },
      };
    },
  };
}

const alertSettings = settingsHook(
  (db) => db.platformAlertSettings.findFirst(),
  'Ajustes de avisos',
);
const dunningSettings = settingsHook(
  (db) => db.platformDunningSettings.findFirst(),
  'Recordatorios de impago',
);
const website = settingsHook((db) => db.platformWebsite.findFirst(), 'Web de TrasterOS');
const tenantField = (field: 'webIndexing' | 'cityPageForSingleFacility'): SnapshotHook =>
  settingsHook((db, { params }) =>
    db.tenant.findUnique({ where: { id: params.id ?? '' }, select: { [field]: true } }),
  );

const HOOKS: Record<string, SnapshotHook> = {
  'admin.security_settings.updated': settingsHook(
    (db) => db.platformSecuritySettings.findFirst(),
    'Política de acceso',
  ),
  'admin.platform_alerts.settings_updated': alertSettings,
  'admin.alert_delivery.updated': alertSettings,
  'admin.tenant_lifecycle.settings_updated': alertSettings,
  'admin.business_alerts.settings_updated': alertSettings,
  'admin.chat_alerts.settings_updated': alertSettings,
  'admin.platform_dunning.settings_updated': dunningSettings,
  'admin.platform_dunning.template_updated': dunningSettings,
  'admin.platform_dunning.template_restored': dunningSettings,
  'admin.renewal_notices.settings_updated': settingsHook(
    (db) => db.platformRenewalNoticeSettings.findFirst(),
    'Avisos de renovación',
  ),
  'admin.email_health.settings_updated': settingsHook(
    (db) => db.platformEmailSettings.findFirst(),
    'Salud del correo',
  ),
  'admin.health_settings.updated': settingsHook(
    (db) => db.platformHealthSettings.findFirst(),
    'Salud de los tenants',
  ),
  'admin.finance_settings.updated': settingsHook(
    (db) => db.platformFinanceSettings.findFirst(),
    'Costes estimados',
  ),
  'admin.business_goals.updated': settingsHook(
    (db) => db.platformBusinessGoals.findFirst(),
    'Objetivos del negocio',
  ),
  'admin.marketing_spend.updated': settingsHook(
    (db, { params }) =>
      db.platformMarketingSpend.findUnique({
        where: { month: params.month ?? '' },
        select: { amount: true, note: true },
      }),
    undefined,
  ),
  'admin.service_status.updated': settingsHook(
    (db) =>
      db.platformServiceStatus.findFirst({
        select: { status: true, message: true, showBanner: true },
      }),
    'Estado del servicio',
  ),
  'admin.telegram.bot_changed': settingsHook(
    (db) => db.platformTelegramSettings.findFirst(),
    'Bot de Telegram',
  ),
  'admin.platform.founder_offer_updated': settingsHook(
    (db) => db.platformFounderOffer.findFirst(),
    'Oferta fundador',
  ),
  'admin.platform.website_seo_updated': website,
  'admin.platform.website_ga4_secret_updated': website,
  'admin.platform.website_og_image_updated': website,
  'admin.platform.website_footer_updated': website,
  'admin.platform.website_home_updated': website,
  'admin.platform.website_logo_updated': website,
  'admin.platform.contact_settings_updated': website,
  'admin.platform.blog_settings_updated': website,
  'admin.nps.settings_changed': settingsHook((db, { params }) =>
    db.platformNpsSurvey.findUnique({ where: { id: params.id ?? '' } }),
  ),
  'admin.platform.banner_updated': settingsHook((db, { params }) =>
    db.platformBanner.findUnique({ where: { id: params.id ?? '' } }),
  ),
  'admin.platform_billing.settings_updated': settingsHook(
    (db) => db.platformBillingSettings.findFirst(),
    'Facturación de la suscripción',
  ),
  'admin.platform_holded.settings_updated': settingsHook(
    (db) =>
      db.platformBillingSettings.findFirst({
        select: {
          holdedEnabled: true,
          holdedApiKeyEncrypted: true,
          holdedInvoiceSeriesId: true,
          holdedCreditNoteSeriesId: true,
        },
      }),
    'Holded de la plataforma',
  ),
  'admin.tenant.web_indexing_changed': tenantField('webIndexing'),
  'admin.tenant.city_page_single_facility_changed': tenantField('cityPageForSingleFacility'),
  'admin.security_block.created': {
    after: async ({ body }) =>
      typeof body?.value === 'string' ? { targetLabel: body.value.trim() } : null,
  },
  'admin.security_block.removed': {
    before: ({ db, params }) =>
      db.securityBlock.findUnique({
        where: { id: params.id ?? '' },
        select: { kind: true, value: true, reason: true, expiresAt: true },
      }),
    after: async (_ctx, before) => {
      const block = before as { value: string } | null;
      return block ? { targetLabel: block.value, details: { block } } : null;
    },
  },
};

/** Facturas de suscripción: la entrada queda ligada al tenant y dice cuál era. */
const platformInvoiceHook: SnapshotHook = {
  after: async ({ db, params }) => {
    const invoice = await db.platformInvoice.findUnique({
      where: { id: params.id ?? params.invoiceId ?? '' },
      select: { tenantId: true, tenantName: true, fullNumber: true, total: true, status: true },
    });
    if (!invoice) return null;
    const { tenantId, ...rest } = invoice;
    return {
      targetTenantId: tenantId,
      targetLabel: `Factura ${invoice.fullNumber}`,
      details: { invoice: { ...rest, total: Number(invoice.total) } },
    };
  },
};

export function snapshotHookFor(
  action: string,
  params: Record<string, string>,
): SnapshotHook | null {
  const hook = HOOKS[action];
  if (hook) return hook;
  if (action.startsWith('admin.platform_invoice.') && params.id) return platformInvoiceHook;
  if (action === 'admin.platform_holded.review_resolved') return platformInvoiceHook;
  return null;
}
