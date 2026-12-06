import {
  platformNewsOptOutSourceLabel,
  type PlatformNewsOptOutDto,
  type PlatformNewsOptOutSource,
} from '@storageos/shared';

import type { PrismaAdminService } from '../../modules/database/prisma-admin.service';

/**
 * Baja única de las «novedades y ofertas» de TrasterOS, por dirección
 * (`platform_news_opt_outs`, global con REVOKE: siempre con la conexión de
 * administración). La consultan los anuncios comerciales, el resumen mensual
 * de novedades, el playbook de retención, las ofertas de extras y el reenvío
 * de un comercial desde «Correos enviados».
 *
 * La dirección se guarda en minúsculas y sin espacios, así que se compara por
 * igualdad exacta (nunca con `mode: 'insensitive'`, ver `insensitive-match`).
 */

type Db = Pick<PrismaAdminService, 'platformNewsOptOut'>;

export const normalizeNewsEmail = (email: string): string => email.trim().toLowerCase();

/** Bajas de un conjunto de direcciones (clave: dirección normalizada). */
export async function platformNewsOptOutsFor(
  db: Db,
  emails: readonly string[],
): Promise<Map<string, { optedOutAt: Date; source: string }>> {
  const list = [...new Set(emails.map(normalizeNewsEmail).filter((e) => e.includes('@')))];
  if (list.length === 0) return new Map();
  const rows = await db.platformNewsOptOut.findMany({
    where: { email: { in: list } },
    select: { email: true, optedOutAt: true, source: true },
  });
  return new Map(rows.map((r) => [r.email, { optedOutAt: r.optedOutAt, source: r.source }]));
}

export async function platformNewsOptOutOf(
  db: Db,
  email: string,
): Promise<PlatformNewsOptOutDto | null> {
  const row = (await platformNewsOptOutsFor(db, [email])).get(normalizeNewsEmail(email));
  return row ? toPlatformNewsOptOutDto(row) : null;
}

export function toPlatformNewsOptOutDto(row: {
  optedOutAt: Date;
  source: string;
}): PlatformNewsOptOutDto {
  return {
    optedOutAt: row.optedOutAt.toISOString(),
    source: row.source,
    sourceLabel: platformNewsOptOutSourceLabel(row.source),
  };
}

/**
 * Da de baja una dirección (idempotente: si ya lo estaba no cambia nada, salvo
 * que una queja de spam se anota como motivo, que es la señal más fuerte).
 * Devuelve true si la dirección no estaba de baja.
 */
export async function optOutPlatformNews(
  db: Db,
  args: {
    email: string;
    source: PlatformNewsOptOutSource;
    userId?: string | null;
    superAdminId?: string | null;
    emailLogId?: string | null;
  },
): Promise<boolean> {
  const email = normalizeNewsEmail(args.email);
  if (!email.includes('@')) return false;
  const existing = await db.platformNewsOptOut.findUnique({
    where: { email },
    select: { source: true },
  });
  if (existing) {
    if (args.source === 'spam_complaint' && existing.source !== 'spam_complaint') {
      await db.platformNewsOptOut.update({
        where: { email },
        data: { source: 'spam_complaint', emailLogId: args.emailLogId ?? null },
      });
    }
    return false;
  }
  try {
    await db.platformNewsOptOut.create({
      data: {
        email,
        source: args.source,
        userId: args.userId ?? null,
        superAdminId: args.superAdminId ?? null,
        emailLogId: args.emailLogId ?? null,
      },
    });
    return true;
  } catch (err) {
    // Dos bajas a la vez de la misma dirección: ya está registrada.
    if ((err as { code?: string }).code === 'P2002') return false;
    throw err;
  }
}

/** Vuelve a dar de alta una dirección. Devuelve true si estaba de baja. */
export async function optInPlatformNews(db: Db, email: string): Promise<boolean> {
  const res = await db.platformNewsOptOut.deleteMany({
    where: { email: normalizeNewsEmail(email) },
  });
  return res.count > 0;
}
