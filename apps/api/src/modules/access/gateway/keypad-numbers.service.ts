import { Injectable } from '@nestjs/common';

import { keypadKind, pickNumber, unitNumber } from './keypad-numbers';

import type { Prisma } from '@storageos/database';

/** Lo que hace falta de un código para darle número. */
export interface KeypadCredential {
  id: string;
  method: string;
  customerId: string | null;
  metadata: unknown;
  allowedUnitIds: string[];
  createdAt: Date;
}

/** El número de un código en un local con gateway, para enseñarlo. */
export interface KeypadNumberView {
  facilityId: string;
  facilityName: string;
  number: number;
}

const sourceOf = (metadata: unknown): string | null =>
  (metadata as { source?: string } | null)?.source ?? null;

/**
 * Números de usuario de los códigos PIN en cada local con gateway (ver `keypad-numbers.ts`).
 *
 * Un código conserva su número mientras vale. Un número no se vuelve a dar hasta que el
 * código anterior ya no vale y se ha quitado de las puertas de ese local: dos personas con el
 * mismo número en una controladora se pisarían la ficha.
 */
@Injectable()
export class KeypadNumbersService {
  /**
   * Da número a los PIN que aún no lo tienen en ese local y devuelve el de todos.
   * Va dentro de la transacción de quien llama (con el tenant ya puesto).
   */
  async ensure(
    tx: Prisma.TransactionClient,
    tenantId: string | null,
    facilityId: string,
    credentials: KeypadCredential[],
  ): Promise<Map<string, number>> {
    const pins = credentials.filter((c) => c.method === 'pin');
    const out = new Map<string, number>();
    if (pins.length === 0) return out;
    // Dos asignaciones a la vez en el mismo local darían el mismo número.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('keypad'), hashtext(${facilityId}))`;
    await this.release(tx, facilityId);

    const rows = await tx.accessKeypadNumber.findMany({
      where: { facilityId },
      select: { credentialId: true, number: true },
    });
    const taken = new Set(rows.map((r) => r.number));
    for (const r of rows) out.set(r.credentialId, r.number);

    const missing = pins
      .filter((c) => !out.has(c.id))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    if (missing.length === 0) return out;

    const units = await this.unitsOf(tx, facilityId, missing);
    const created: { credentialId: string; number: number }[] = [];
    for (const c of missing) {
      const kind = keypadKind(sourceOf(c.metadata), !!c.customerId);
      const unit =
        sourceOf(c.metadata) === 'unit_cession'
          ? (units.byUnit.get(c.allowedUnitIds[0] ?? '') ?? null)
          : c.customerId
            ? (units.byCustomer.get(c.customerId) ?? null)
            : null;
      const number = pickNumber(kind, unit, taken);
      if (number === null) continue;
      taken.add(number);
      out.set(c.id, number);
      created.push({ credentialId: c.id, number });
    }
    if (created.length > 0) {
      const tenant = tenantId ?? (await this.currentTenant(tx));
      await tx.accessKeypadNumber.createMany({
        data: created.map((c) => ({ ...c, tenantId: tenant, facilityId })),
      });
    }
    return out;
  }

  /** Da número en cada local a la vez. */
  async ensureMany(
    tx: Prisma.TransactionClient,
    facilityIds: string[],
    credentials: KeypadCredential[],
  ): Promise<Map<string, Map<string, number>>> {
    const out = new Map<string, Map<string, number>>();
    for (const facilityId of [...new Set(facilityIds)].sort()) {
      out.set(facilityId, await this.ensure(tx, null, facilityId, credentials));
    }
    return out;
  }

  private async currentTenant(tx: Prisma.TransactionClient): Promise<string> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT current_setting('app.current_tenant', true) AS id`;
    if (!row?.id) throw new Error('keypad: sin tenant en la transacción');
    return row.id;
  }

  /** Números que ya tienen los códigos en un local, sin dar ninguno nuevo. */
  async existing(
    tx: Prisma.TransactionClient,
    facilityId: string,
    numbers: number[],
  ): Promise<Map<number, string>> {
    if (numbers.length === 0) return new Map();
    const rows = await tx.accessKeypadNumber.findMany({
      where: { facilityId, number: { in: numbers } },
      select: { credentialId: true, number: true },
    });
    return new Map(rows.map((r) => [r.number, r.credentialId]));
  }

  /**
   * Número del código en cada local con gateway al que llega, para enseñárselo a quien lo
   * usa. Vacío si el negocio no tiene gateway o el código no es un PIN.
   */
  async forCredentials(
    tx: Prisma.TransactionClient,
    tenantId: string,
    credentials: (KeypadCredential & { allowedFacilityIds: string[] })[],
  ): Promise<Map<string, KeypadNumberView[]>> {
    const out = new Map<string, KeypadNumberView[]>();
    const pins = credentials.filter((c) => c.method === 'pin');
    if (pins.length === 0) return out;
    const gateways = await tx.gateway.findMany({
      where: { facility: { deletedAt: null } },
      select: { facilityId: true, facility: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    for (const g of gateways) {
      const reach = pins.filter(
        (c) => c.allowedFacilityIds.length === 0 || c.allowedFacilityIds.includes(g.facilityId),
      );
      if (reach.length === 0) continue;
      const numbers = await this.ensure(tx, tenantId, g.facilityId, reach);
      for (const c of reach) {
        const number = numbers.get(c.id);
        if (number === undefined) continue;
        const list = out.get(c.id) ?? [];
        list.push({ facilityId: g.facilityId, facilityName: g.facility.name, number });
        out.set(c.id, list);
      }
    }
    return out;
  }

  /** Libera los números de códigos que ya no valen y ya no están en las puertas del local. */
  private async release(tx: Prisma.TransactionClient, facilityId: string): Promise<void> {
    await tx.$executeRaw`
      DELETE FROM access_keypad_numbers n
      USING access_credentials c
      WHERE n.credential_id = c.id
        AND n.facility_id = ${facilityId}::uuid
        AND (c.status IN ('revoked', 'expired') OR (c.expires_at IS NOT NULL AND c.expires_at <= now()))
        AND NOT EXISTS (
          SELECT 1 FROM access_credential_sync s
          JOIN access_devices d ON d.id = s.device_id
          WHERE s.credential_id = c.id AND d.facility_id = ${facilityId}::uuid
        )`;
  }

  /** El trastero de número más bajo de cada inquilino en el local, y el de cada cesión. */
  private async unitsOf(
    tx: Prisma.TransactionClient,
    facilityId: string,
    credentials: KeypadCredential[],
  ): Promise<{ byCustomer: Map<string, number>; byUnit: Map<string, number> }> {
    const customers = [
      ...new Set(credentials.flatMap((c) => (c.customerId ? [c.customerId] : []))),
    ];
    const ceded = [
      ...new Set(
        credentials.flatMap((c) =>
          sourceOf(c.metadata) === 'unit_cession' && c.allowedUnitIds[0]
            ? [c.allowedUnitIds[0]]
            : [],
        ),
      ),
    ];
    const byCustomer = new Map<string, number>();
    const byUnit = new Map<string, number>();
    if (customers.length > 0) {
      const contracts = await tx.contract.findMany({
        where: {
          customerId: { in: customers },
          status: { in: ['active', 'ending'] },
          deletedAt: null,
          unit: { facilityId },
        },
        select: { customerId: true, unit: { select: { code: true } } },
      });
      for (const c of contracts) {
        const n = unitNumber(c.unit.code);
        if (n === null) continue;
        const current = byCustomer.get(c.customerId);
        if (current === undefined || n < current) byCustomer.set(c.customerId, n);
      }
    }
    if (ceded.length > 0) {
      const units = await tx.unit.findMany({
        where: { id: { in: ceded }, facilityId },
        select: { id: true, code: true },
      });
      for (const u of units) {
        const n = unitNumber(u.code);
        if (n !== null) byUnit.set(u.id, n);
      }
    }
    return { byCustomer, byUnit };
  }
}
