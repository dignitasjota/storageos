import { ConflictException } from '@nestjs/common';
import { normalizeTaxId } from '@storageos/shared';

import { notifyClaimConflict } from './claim-conflict';
import { insensitiveEquals } from './insensitive-match';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/**
 * Un NIF solo puede pertenecer a una empresa de la plataforma. Veri*Factu
 * encadena los registros por emisor: dos tenants con el mismo NIF llevarían
 * dos cadenas distintas para el mismo obligado (y dos numeraciones), algo que
 * la AEAT no admite. 409 `tax_id_in_use` si otra empresa activa ya lo usa.
 */
export async function assertTaxIdFree(
  admin: PrismaAdminService,
  tenantId: string,
  taxId: string | null | undefined,
  /** Solo para el super admin: el error dice qué empresa lo tiene. */
  options: { revealOwner?: boolean } = {},
): Promise<void> {
  if (!taxId) return;
  const normalized = normalizeTaxId(taxId);
  if (!normalized) return;
  const other = await admin.tenant.findFirst({
    where: {
      id: { not: tenantId },
      deletedAt: null,
      taxId: insensitiveEquals(normalized),
    },
    select: { name: true },
  });
  if (!other) return;
  if (!options.revealOwner) {
    await notifyClaimConflict(admin, { tenantId, kind: 'tax_id', value: normalized });
  }
  throw new ConflictException({
    code: 'tax_id_in_use',
    message: options.revealOwner
      ? `El NIF ${normalized} ya lo usa otra empresa de la plataforma (${other.name}). Cada NIF solo puede tener una cuenta.`
      : `No se puede usar el NIF ${normalized} en esta cuenta. Si tu empresa ya tiene otra, añade allí los locales; si no, escríbenos a soporte.`,
  });
}
