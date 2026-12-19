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

  /**
   * De quién es hoy cada número en un local, y desde cuándo, sin dar ninguno nuevo. Un
   * acceso anterior a `since` era de otro código que tenía ese número.
   */
  async existing(
    tx: Prisma.TransactionClient,
    facilityId: string,
    numbers: number[],
  ): Promise<Map<number, { credentialId: string; since: Date }>> {
    if (numbers.length === 0) return new Map();
    const rows = await tx.accessKeypadNumber.findMany({
      where: { facilityId, number: { in: numbers } },
      select: { credentialId: true, number: true, createdAt: true },
    });
    return new Map(
      rows.map((r) => [r.number, { credentialId: r.credentialId, since: r.createdAt }]),
    );
  }

  /**
   * Número de cada código en cada local, sin dar ninguno nuevo (para enseñar o contar).
   * Solo los códigos que llegan a ese local.
   */
  async lookupMany(
    tx: Prisma.TransactionClient,
    facilityIds: string[],
    credentials: (Pick<KeypadCredential, 'id' | 'method'> & { allowedFacilityIds: string[] })[],
  ): Promise<Map<string, Map<string, number>>> {
    const facilities = [...new Set(facilityIds)];
    const out = new Map(facilities.map((f) => [f, new Map<string, number>()]));
    const pins = credentials.filter((c) => c.method === 'pin');
    if (facilities.length === 0 || pins.length === 0) return out;
    const reach = new Map(pins.map((c) => [c.id, c.allowedFacilityIds]));
    const rows = await tx.accessKeypadNumber.findMany({
      where: { facilityId: { in: facilities }, credentialId: { in: pins.map((c) => c.id) } },
      select: { credentialId: true, facilityId: true, number: true },
    });
    for (const r of rows) {
      const allowed = reach.get(r.credentialId) ?? [];
      if (allowed.length > 0 && !allowed.includes(r.facilityId)) continue;
      out.get(r.facilityId)?.set(r.credentialId, r.number);
    }
    return out;
  }

  /**
   * Número del código en cada local con gateway al que llega, para enseñárselo a quien lo
   * usa. Vacío si el negocio no tiene gateway o el código no es un PIN.
   */
  async forCredentials(
    tx: Prisma.TransactionClient,
    tenantId: string,
    credentials: (KeypadCredential & {
      allowedFacilityIds: string[];
      status?: string;
      expiresAt?: Date | null;
    })[],
  ): Promise<Map<string, KeypadNumberView[]>> {
    const out = new Map<string, KeypadNumberView[]>();
    const pins = credentials.filter((c) => c.method === 'pin');
    if (pins.length === 0) return out;
    // Siempre por el mismo orden (el de `ensureMany`): dos peticiones a la vez no se
    // esperan una a otra en cruz.
    const gateways = await tx.gateway.findMany({
      where: { facility: { deletedAt: null } },
      select: { facilityId: true, facility: { select: { name: true } } },
      orderBy: { facilityId: 'asc' },
    });
    const now = new Date();
    // Solo se da número a lo que vale: uno revocado o caducado se enseña con el que tenga.
    const live = (c: (typeof pins)[number]) =>
      (c.status === undefined || ['active', 'suspended', 'pending'].includes(c.status)) &&
      (!c.expiresAt || c.expiresAt > now);
    const seen = new Set<string>();
    for (const g of gateways) {
      if (seen.has(g.facilityId)) continue;
      seen.add(g.facilityId);
      const reach = pins.filter(
        (c) => c.allowedFacilityIds.length === 0 || c.allowedFacilityIds.includes(g.facilityId),
      );
      if (reach.length === 0) continue;
      const toAssign = reach.filter(live);
      const numbers =
        toAssign.length > 0
          ? await this.ensure(tx, tenantId, g.facilityId, toAssign)
          : new Map<string, number>();
      const rest = reach.filter((c) => !live(c));
      if (rest.length > 0) {
        const rows = await tx.accessKeypadNumber.findMany({
          where: { facilityId: g.facilityId, credentialId: { in: rest.map((c) => c.id) } },
          select: { credentialId: true, number: true },
        });
        for (const r of rows) numbers.set(r.credentialId, r.number);
      }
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
