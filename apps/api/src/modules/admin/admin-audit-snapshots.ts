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
}

interface SnapshotHook {
  /** Antes de ejecutar (p. ej. la fila que se va a borrar). */
  before?: (ctx: SnapshotContext) => Promise<unknown>;
  /** Después, con lo leído antes. */
  after: (ctx: SnapshotContext, before: unknown) => Promise<AuditSnapshot | null>;
}

/** Campos que nunca van al registro, aunque cambien: claves, secretos y cuentas. */
const SECRET_FIELD = /encrypted|secret|password|token|apiKey|iban/i;
const IGNORED_FIELD = new Set(['id', 'createdAt', 'updatedAt']);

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
      : { before: a[key] ?? null, after: b[key] ?? null };
  }
  return changed;
}

function settingsHook(read: (db: PrismaAdminService) => Promise<unknown>): SnapshotHook {
  return {
    before: ({ db }) => read(db),
    after: async ({ db }, before) => ({
      details: { changed: settingsDiff(before, await read(db)) },
    }),
  };
}

const HOOKS: Record<string, SnapshotHook> = {
  'admin.security_settings.updated': settingsHook((db) => db.platformSecuritySettings.findFirst()),
  'admin.platform_billing.settings_updated': settingsHook((db) =>
    db.platformBillingSettings.findFirst(),
  ),
  'admin.platform_holded.settings_updated': settingsHook((db) =>
    db.platformBillingSettings.findFirst({
      select: {
        holdedEnabled: true,
        holdedApiKeyEncrypted: true,
        holdedInvoiceSeriesId: true,
        holdedCreditNoteSeriesId: true,
      },
    }),
  ),
  'admin.tenant.web_indexing_changed': {
    before: ({ db, params }) =>
      db.tenant.findUnique({ where: { id: params.id ?? '' }, select: { webIndexing: true } }),
    after: async ({ db, params }, before) => ({
      details: {
        changed: settingsDiff(
          before,
          await db.tenant.findUnique({
            where: { id: params.id ?? '' },
            select: { webIndexing: true },
          }),
        ),
      },
    }),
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
