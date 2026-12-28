import { ConflictException } from '@nestjs/common';
import { normalizeTaxId } from '@storageos/shared';

import { notifyClaimConflict } from './claim-conflict';
import { insensitiveEquals } from './insensitive-match';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/**
 * Un NIF solo puede emitir desde un sitio de la plataforma: una empresa o un
 * propietario (plan Administrador) de una empresa. Veri*Factu encadena los
 * registros por emisor: con el mismo NIF en dos sitios habría dos cadenas y dos
 * numeraciones del mismo obligado, y dos facturas suyas podrían llevar el mismo
 * número.
 *
 * Se comprueba al poner o cambiar el NIF, nunca al facturar ni al editar otro
 * dato: lo que ya estaba repetido sigue funcionando y solo se avisa.
 */
type TaxIdHolder =
  | { kind: 'company'; name: string }
  | { kind: 'owner'; name: string; tenantId: string; tenantName: string };

/**
 * Otra empresa, o un propietario activo, con ese NIF. Un propietario inactivo no
 * cuenta: así uno que cambia de administrador se puede dar de alta en el nuevo.
 */
async function findTaxIdHolder(
  admin: PrismaAdminService,
  args: { tenantId: string; taxId: string; ownOwners: boolean },
): Promise<TaxIdHolder | null> {
  const company = await admin.tenant.findFirst({
    where: {
      id: { not: args.tenantId },
      deletedAt: null,
      taxId: insensitiveEquals(args.taxId),
    },
    select: { name: true },
  });
  if (company) return { kind: 'company', name: company.name };
  const ownerWith = (tenantId: string | { not: string }) =>
    admin.owner.findFirst({
      where: {
        tenantId,
        isActive: true,
        tenant: { deletedAt: null },
        taxId: insensitiveEquals(args.taxId),
      },
      select: { legalName: true, tenantId: true, tenant: { select: { name: true } } },
    });
  // El propio primero: su mensaje dice qué hacer.
  const owner =
    (args.ownOwners ? await ownerWith(args.tenantId) : null) ??
    (await ownerWith({ not: args.tenantId }));
  if (!owner) return null;
  return {
    kind: 'owner',
    name: owner.legalName,
    tenantId: owner.tenantId,
    tenantName: owner.tenant.name,
  };
}

/** Dos altas a la vez con el mismo NIF: la segunda espera y ya ve la primera. */
export async function lockTaxId(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  taxId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tax_id'), hashtext(${normalizeTaxId(taxId)}))`;
}

/**
 * NIF de una empresa: 409 `tax_id_in_use` si lo tiene otra empresa o un
 * propietario de otra, y 409 `tax_id_is_owner` si es el de un propietario suyo.
 */
export async function assertTaxIdFree(
  admin: PrismaAdminService,
  tenantId: string,
  taxId: string | null | undefined,
  /** Solo para el super admin: el error dice quién lo tiene. */
  options: { revealOwner?: boolean } = {},
): Promise<void> {
  if (!taxId) return;
  const normalized = normalizeTaxId(taxId);
  if (!normalized) return;
  const holder = await findTaxIdHolder(admin, { tenantId, taxId: normalized, ownOwners: true });
  if (!holder) return;
  if (holder.kind === 'owner' && holder.tenantId === tenantId) {
    throw new ConflictException({
      code: 'tax_id_is_owner',
      message: `El NIF ${normalized} es el de ${holder.name}, dado de alta en Propietarios. Si es la propia empresa, sus locales no necesitan propietario: quítaselos y desactívalo antes de guardar.`,
    });
  }
  if (!options.revealOwner) {
    await notifyClaimConflict(admin, { tenantId, kind: 'tax_id', value: normalized });
  }
  throw new ConflictException({
    code: 'tax_id_in_use',
    message: options.revealOwner
      ? holder.kind === 'company'
        ? `El NIF ${normalized} ya lo usa otra empresa de la plataforma (${holder.name}). Cada NIF solo puede tener una cuenta.`
        : `El NIF ${normalized} ya lo usa un propietario de otra empresa de la plataforma (${holder.name}, en ${holder.tenantName}). Cada NIF solo puede emitir desde una cuenta.`
      : `No se puede usar el NIF ${normalized} en esta cuenta. Si tu empresa ya tiene otra, añade allí los locales; si no, escríbenos a soporte.`,
  });
}

/**
 * NIF de un propietario: 409 `owner_tax_id_is_company` si es el de la propia
 * empresa y 409 `tax_id_in_use` si ya emite con él otra cuenta.
 */
export async function assertOwnerTaxIdFree(
  admin: PrismaAdminService,
  tenantId: string,
  taxId: string,
): Promise<void> {
  const normalized = normalizeTaxId(taxId);
  const own = await admin.tenant.findUnique({
    where: { id: tenantId },
    select: { taxId: true },
  });
  if (own?.taxId && normalizeTaxId(own.taxId) === normalized) {
    throw new ConflictException({
      code: 'owner_tax_id_is_company',
      message: `El NIF ${normalized} es el de tu empresa. Tus propios locales no necesitan propietario: déjalos sin asignar y sus facturas salen a nombre de tu empresa.`,
    });
  }
  if (!(await findTaxIdHolder(admin, { tenantId, taxId: normalized, ownOwners: false }))) return;
  await notifyClaimConflict(admin, { tenantId, kind: 'owner_tax_id', value: normalized });
  throw new ConflictException({
    code: 'tax_id_in_use',
    message: `No se puede usar el NIF ${normalized} para un propietario de esta cuenta. Escríbenos a soporte y lo revisamos.`,
  });
}

/**
 * Un NIF que no cambia pero ya estaba repetido en otra cuenta: avisa al super
 * admin (una vez al día) y no bloquea nada.
 */
export async function warnSharedTaxId(
  admin: PrismaAdminService,
  args: { tenantId: string; kind: 'tax_id' | 'owner_tax_id'; taxId: string | null | undefined },
): Promise<void> {
  if (!args.taxId) return;
  try {
    const value = normalizeTaxId(args.taxId);
    const holder = await findTaxIdHolder(admin, {
      tenantId: args.tenantId,
      taxId: value,
      ownOwners: false,
    });
    if (!holder) return;
    await notifyClaimConflict(admin, {
      tenantId: args.tenantId,
      kind: args.kind,
      value,
      existing: true,
    });
  } catch {
    // Solo es un aviso.
  }
}
