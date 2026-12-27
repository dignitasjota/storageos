import type { PrismaClient } from '@storageos/database';

/**
 * Lo que pide el servidor para anonimizar ya un tenant de prueba: su
 * identificador, sin días de gracia y sin exigir exportación.
 */
export async function anonymizeNow(
  db: PrismaClient,
  tenantId: string,
): Promise<{ confirmSlug: string; graceDays: number; force: boolean }> {
  const { slug } = await db.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { slug: true },
  });
  return { confirmSlug: slug, graceDays: 0, force: true };
}
