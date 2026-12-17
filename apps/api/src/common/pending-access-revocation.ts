import { ConflictException } from '@nestjs/common';

import type { Prisma } from '@storageos/database';
import type { PendingAccessRevocationDto } from '@storageos/shared';

/** Lo que importa de una credencial para saber en qué terminales debe estar. */
export interface SyncScopeCredential {
  status: string;
  allowedFacilityIds: string[];
  allowedUnitIds: string[];
}

/** Lo que importa de un terminal para saber qué credenciales le tocan. */
export interface SyncScopeDevice {
  facilityId: string;
  unitId: string | null;
}

/**
 * ¿Debe estar esta credencial en este terminal? La misma regla que usa
 * el gateway al enviarla: viva (activa o suspendida),
 * del local del terminal (o de todos) y, si el terminal es la cerradura de un
 * trastero, de ese trastero (o sin restricción).
 */
export function syncRowShouldExist(cred: SyncScopeCredential, device: SyncScopeDevice): boolean {
  if (cred.status !== 'active' && cred.status !== 'suspended') return false;
  if (cred.allowedFacilityIds.length > 0 && !cred.allowedFacilityIds.includes(device.facilityId)) {
    return false;
  }
  const unrestricted = cred.allowedFacilityIds.length === 0 && cred.allowedUnitIds.length === 0;
  return !device.unitId || unrestricted || cred.allowedUnitIds.includes(device.unitId);
}

/** Cómo se llama quien tiene un acceso. */
export function holderNameOf(cred: {
  holderName: string | null;
  label: string | null;
  customer: {
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
  } | null;
}): string {
  if (cred.holderName) return cred.holderName;
  if (cred.customer) {
    const name =
      cred.customer.companyName ??
      `${cred.customer.firstName ?? ''} ${cred.customer.lastName ?? ''}`.trim();
    if (name) return name;
  }
  return cred.label ?? 'Sin nombre';
}

/**
 * Accesos que deberían haberse quitado de un terminal y siguen en él, con el
 * trastero al que afectan. Un acceso afecta a un trastero si está en su
 * cerradura, o si está en una puerta del local y es de alguien que tuvo ese
 * trastero (contrato o cesión). Solo cuentan las puertas activas (o de un
 * gateway) y lo que llegó de verdad al terminal (`hardwareRef` no vacío).
 *
 * `ignoreCustomerId`: lo que quede del propio inquilino no bloquea (vuelve a
 * alquilar él). `facilityIds`: alcance por local de quien pregunta.
 */
export async function pendingAccessRevocations(
  tx: Prisma.TransactionClient,
  args: {
    tenantId: string;
    unitId?: string | undefined;
    facilityId?: string | undefined;
    facilityIds?: string[] | null | undefined;
    ignoreCustomerId?: string | null | undefined;
  },
): Promise<PendingAccessRevocationDto[]> {
  const target = args.unitId
    ? await tx.unit.findFirst({
        where: { id: args.unitId, tenantId: args.tenantId },
        select: { id: true, facilityId: true },
      })
    : null;
  if (args.unitId && !target) return [];
  const facilityFilter: string[] | null = target
    ? [target.facilityId]
    : args.facilityId
      ? [args.facilityId]
      : null;
  const scope = args.facilityIds ?? null;
  const allowedFacilities =
    facilityFilter && scope
      ? facilityFilter.filter((f) => scope.includes(f))
      : (facilityFilter ?? scope);
  if (allowedFacilities && allowedFacilities.length === 0) return [];

  const rows = await tx.accessCredentialSync.findMany({
    where: {
      tenantId: args.tenantId,
      hardwareRef: { not: '' },
      device: {
        // Una puerta de gateway desactivada sigue abriendo hasta que se quitan sus códigos.
        OR: [{ isActive: true }, { controllerId: { not: null } }],
        ...(allowedFacilities ? { facilityId: { in: allowedFacilities } } : {}),
      },
    },
    select: {
      id: true,
      deviceId: true,
      lastError: true,
      syncedAt: true,
      credentialId: true,
      device: { select: { name: true, facilityId: true, unitId: true } },
      credential: {
        select: {
          status: true,
          customerId: true,
          allowedFacilityIds: true,
          allowedUnitIds: true,
          holderName: true,
          label: true,
          metadata: true,
          customer: { select: { firstName: true, lastName: true, companyName: true } },
        },
      },
    },
  });
  const stale = rows.filter(
    (r) =>
      !syncRowShouldExist(r.credential, r.device) &&
      !(args.ignoreCustomerId && r.credential.customerId === args.ignoreCustomerId),
  );
  if (stale.length === 0) return [];

  // Puertas del local: el acceso afecta a los trasteros que tuvo esa persona.
  const doorRows = stale.filter((r) => !r.device.unitId);
  const customerIds = [
    ...new Set(doorRows.map((r) => r.credential.customerId).filter((c): c is string => !!c)),
  ];
  const cessionIds = [
    ...new Set(
      doorRows
        .map((r) => (r.credential.metadata as { cessionId?: unknown } | null)?.cessionId)
        .filter((c): c is string => typeof c === 'string'),
    ),
  ];
  const [contracts, cessions] = await Promise.all([
    customerIds.length > 0
      ? tx.contract.findMany({
          where: { tenantId: args.tenantId, customerId: { in: customerIds } },
          select: { customerId: true, unitId: true, unit: { select: { facilityId: true } } },
        })
      : Promise.resolve([]),
    cessionIds.length > 0
      ? tx.unitCession.findMany({
          where: { tenantId: args.tenantId, id: { in: cessionIds } },
          select: { id: true, unitId: true, unit: { select: { facilityId: true } } },
        })
      : Promise.resolve([]),
  ]);

  const byUnit = new Map<string, typeof stale>();
  const add = (unitId: string, row: (typeof stale)[number]) => {
    if (target && unitId !== target.id) return;
    const list = byUnit.get(unitId) ?? [];
    if (!list.some((r) => r.id === row.id)) list.push(row);
    byUnit.set(unitId, list);
  };
  for (const row of stale) {
    if (row.device.unitId) {
      add(row.device.unitId, row);
      continue;
    }
    const cessionId = (row.credential.metadata as { cessionId?: unknown } | null)?.cessionId;
    for (const c of contracts) {
      if (
        c.customerId === row.credential.customerId &&
        c.unit.facilityId === row.device.facilityId
      ) {
        add(c.unitId, row);
      }
    }
    for (const c of cessions) {
      if (c.id === cessionId && c.unit.facilityId === row.device.facilityId) add(c.unitId, row);
    }
  }
  if (byUnit.size === 0) return [];

  const units = await tx.unit.findMany({
    where: { tenantId: args.tenantId, id: { in: [...byUnit.keys()] } },
    select: { id: true, code: true },
  });
  const codes = new Map(units.map((u) => [u.id, u.code]));
  const out: PendingAccessRevocationDto[] = [];
  for (const [unitId, list] of byUnit) {
    for (const r of list) {
      out.push({
        syncId: r.id,
        unitId,
        unitCode: codes.get(unitId) ?? '',
        deviceId: r.deviceId,
        deviceName: r.device.name,
        credentialId: r.credentialId,
        holderName: holderNameOf(r.credential),
        lastError: r.lastError,
        since: r.syncedAt.toISOString(),
      });
    }
  }
  return out.sort(
    (a, b) => a.unitCode.localeCompare(b.unitCode, 'es') || a.since.localeCompare(b.since),
  );
}

/** Trasteros de un local que no se pueden volver a alquilar todavía. */
export async function unitsWithPendingAccessRevocation(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; facilityId: string },
): Promise<string[]> {
  const pending = await pendingAccessRevocations(tx, args);
  return [...new Set(pending.map((p) => p.unitId))];
}

/**
 * Antes de alquilar un trastero (firmar, trasladar a él): si en un terminal
 * sigue el acceso de quien lo tuvo, 409. Sin conexión, el terminal valida solo y
 * el inquilino anterior podría seguir abriendo.
 */
export async function assertNoPendingAccessRevocation(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; unitId: string; customerId?: string | null },
): Promise<void> {
  const pending = await pendingAccessRevocations(tx, {
    tenantId: args.tenantId,
    unitId: args.unitId,
    ignoreCustomerId: args.customerId ?? null,
  });
  if (pending.length === 0) return;
  const first = pending[0]!;
  const more = pending.length > 1 ? ` (y ${pending.length - 1} más)` : '';
  throw new ConflictException({
    code: 'unit_access_revocation_pending',
    message:
      `Aún no se puede alquilar el trastero ${first.unitCode}: el terminal «${first.deviceName}» ` +
      `no ha confirmado que ha quitado el acceso de ${first.holderName}${more}. ` +
      'El gateway lo vuelve a intentar solo; en la ficha del trastero puedes ' +
      'reintentarlo ahora o marcarlo como quitado a mano.',
    details: {
      unitId: args.unitId,
      pending: pending.map((p) => ({
        syncId: p.syncId,
        deviceName: p.deviceName,
        holderName: p.holderName,
      })),
    },
  });
}
