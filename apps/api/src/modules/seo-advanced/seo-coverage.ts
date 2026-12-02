import { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Hasta qué día se ha descargado con éxito Search Console en esos dominios (el
 * más antiguo de ellos). null si alguno aún no se ha descargado: entonces la
 * cobertura de un periodo se mide por los días con filas.
 */
/**
 * Lo descargado de Search Console en esos dominios: hasta qué día (el más
 * antiguo) y desde qué día hay datos de la API (el más reciente de los
 * `detail_since`). Se pasa entero a `seoPeriodCovered`.
 */
export async function syncedCoverageOf(
  admin: PrismaAdminService,
  domainIds: readonly string[],
): Promise<{ syncedUntil: string | null; syncedSince: string | null }> {
  if (domainIds.length === 0) return { syncedUntil: null, syncedSince: null };
  const rows = await admin.seoProjectDomain.findMany({
    where: { id: { in: [...domainIds] } },
    select: { syncedUntil: true, detailSince: true },
  });
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const until =
    rows.length === 0 || rows.some((r) => !r.syncedUntil)
      ? null
      : rows.map((r) => day(r.syncedUntil!)).reduce((a, b) => (a < b ? a : b));
  const since =
    rows.length === 0 || rows.some((r) => !r.detailSince)
      ? null
      : rows.map((r) => day(r.detailSince!)).reduce((a, b) => (a > b ? a : b));
  return { syncedUntil: until, syncedSince: since };
}

export async function syncedUntilOf(
  admin: PrismaAdminService,
  domainIds: readonly string[],
): Promise<string | null> {
  if (domainIds.length === 0) return null;
  const rows = await admin.seoProjectDomain.findMany({
    where: { id: { in: [...domainIds] } },
    select: { syncedUntil: true },
  });
  if (rows.length === 0 || rows.some((r) => !r.syncedUntil)) return null;
  return rows
    .map((r) => r.syncedUntil!.toISOString().slice(0, 10))
    .reduce((a, b) => (a < b ? a : b));
}
