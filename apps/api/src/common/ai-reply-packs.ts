import { addonFitsPlan } from './addon-plan';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type { Prisma } from '@storageos/database';
import type { AiPackKind, AiReplyPackDto } from '@storageos/shared';

/**
 * Paquetes de IA: extras del catálogo que suman al mes consultas al asistente
 * del panel («IA ampliada»), respuestas a la IA de WhatsApp o al chat con IA
 * de la web. Cada unidad contratada y **no suspendida** suma lo que diga el
 * catálogo; al suspender o quitar el extra, deja de sumar. Único sitio donde
 * se lee cuánto aportan (el límite lo calcula `effectiveAiMonthlyLimit`).
 */

type Db = Pick<PrismaAdminService, 'tenantSubscriptionAddon' | 'subscriptionAddon'>;

interface Grants {
  grantsAiQueries: number | null;
  grantsWhatsappReplies: number | null;
  grantsWebChatReplies: number | null;
}

const GRANTS_SELECT = {
  grantsAiQueries: true,
  grantsWhatsappReplies: true,
  grantsWebChatReplies: true,
} as const;

/** Lo que suma una unidad del extra a ese límite (0 = nada). */
export function packGrant(addon: Partial<Grants>, kind: AiPackKind): number {
  const n =
    kind === 'ai'
      ? addon.grantsAiQueries
      : kind === 'whatsapp'
        ? addon.grantsWhatsappReplies
        : addon.grantsWebChatReplies;
  return n && n > 0 ? n : 0;
}

/** Extras del catálogo que amplían ese límite. */
export function packWhere(kind: AiPackKind): Prisma.SubscriptionAddonWhereInput {
  if (kind === 'ai') return { grantsAiQueries: { gt: 0 } };
  if (kind === 'whatsapp') return { grantsWhatsappReplies: { gt: 0 } };
  return { grantsWebChatReplies: { gt: 0 } };
}

/** Lo que suman al mes los paquetes activos de varios tenants (sin ids = todos). */
export async function packExtraByTenant(
  db: Db,
  kind: AiPackKind,
  tenantIds?: string[],
): Promise<Map<string, number>> {
  if (tenantIds && tenantIds.length === 0) return new Map();
  const rows = await db.tenantSubscriptionAddon.findMany({
    where: {
      ...(tenantIds ? { tenantId: { in: tenantIds } } : {}),
      suspendedAt: null,
      addon: packWhere(kind),
    },
    select: { tenantId: true, quantity: true, addon: { select: GRANTS_SELECT } },
  });
  const by = new Map<string, number>();
  for (const r of rows) {
    by.set(r.tenantId, (by.get(r.tenantId) ?? 0) + packGrant(r.addon, kind) * r.quantity);
  }
  return by;
}

/** Lo que suman al mes los paquetes activos de un tenant. */
export async function packExtra(db: Db, tenantId: string, kind: AiPackKind): Promise<number> {
  return (await packExtraByTenant(db, kind, [tenantId])).get(tenantId) ?? 0;
}

/**
 * El paquete con el que ese tenant puede ampliar el límite: el que ya tiene
 * (para ver su cantidad) o, si no tiene ninguno, el más barato del catálogo
 * que se pueda tener en su plan. null si el catálogo no ofrece ninguno. Quien
 * llama decide si toca ofrecerlo (con la función, sin clave propia…).
 */
export async function findPack(
  db: Db,
  tenantId: string,
  kind: AiPackKind,
  planSlug: string | null,
): Promise<AiReplyPackDto | null> {
  const [owned, catalog] = await Promise.all([
    db.tenantSubscriptionAddon.findFirst({
      where: { tenantId, addon: packWhere(kind) },
      orderBy: { createdAt: 'asc' },
      select: {
        quantity: true,
        suspendedAt: true,
        addon: {
          select: { id: true, slug: true, name: true, priceMonthly: true, ...GRANTS_SELECT },
        },
      },
    }),
    db.subscriptionAddon.findMany({
      where: { isActive: true, isSystem: false, ...packWhere(kind) },
      orderBy: [{ priceMonthly: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        slug: true,
        name: true,
        priceMonthly: true,
        planSlugs: true,
        ...GRANTS_SELECT,
      },
    }),
  ]);
  const addon = owned?.addon ?? catalog.find((a) => addonFitsPlan(a, planSlug));
  if (!addon) return null;
  return {
    addonId: addon.id,
    slug: addon.slug,
    name: addon.name,
    replies: packGrant(addon, kind),
    priceMonthly: Number(addon.priceMonthly),
    quantity: owned?.quantity ?? 0,
    suspended: !!owned?.suspendedAt,
  };
}
