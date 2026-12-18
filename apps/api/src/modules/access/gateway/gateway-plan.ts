import { createHash } from 'node:crypto';

import { accessWindowsFrom } from '@storageos/shared';

import { isPassSpent } from '../../../common/access-pass';
import { syncRowShouldExist } from '../../../common/pending-access-revocation';

import type { AccessCredential } from '@storageos/database';

/**
 * Qué códigos tiene que tener una controladora y qué hay que pedirle para llegar ahí.
 * Funciones puras: se calculan cada vez que el gateway pregunta, así que ningún cambio
 * depende de que alguien se acuerde de mandarlo.
 */

export type PlanCredential = Pick<
  AccessCredential,
  | 'id'
  | 'status'
  | 'method'
  | 'rfidUid'
  | 'secretHash'
  | 'secretEncrypted'
  | 'allowedFacilityIds'
  | 'allowedUnitIds'
  | 'allowedHours'
  | 'bypassCurfew'
  | 'maxUses'
  | 'usesCount'
  | 'firstUsedAt'
  | 'validFrom'
  | 'expiresAt'
>;

export interface PlanDoor {
  door: number;
  facilityId: string;
  unitId: string | null;
}

export interface DesiredCode {
  ref: string;
  credential: PlanCredential;
  doors: number[];
  /** Cambia cuando el código tiene que quedar de otra manera. Nunca lleva el PIN. */
  fingerprint: string;
}

/** Una orden de código ya creada, la más nueva de su referencia. */
export interface PlanOrder {
  id: string;
  ref: string;
  kind: string;
  status: string;
  fingerprint: string | null;
  finishedAt: Date | null;
}

export type PlannedOrder =
  | { kind: 'put'; code: DesiredCode }
  | { kind: 'remove'; ref: string; credentialId: string | null };

/** Un código rechazado se vuelve a intentar pasado este tiempo. */
const RETRY_REJECTED_MS = 60 * 60_000;
/** Quitar un código, o uno que no se sabe si entró, corre más prisa. */
const RETRY_SOON_MS = 5 * 60_000;

/**
 * Con qué número está en la controladora. Null: no es de los que ella lee, o aún no tiene
 * número en ese local. Un PIN va con su número de usuario del local (`keypad-numbers.ts`).
 */
export function codeRef(c: PlanCredential, numbers?: ReadonlyMap<string, number>): string | null {
  if (c.method === 'pin') {
    const number = numbers?.get(c.id);
    return c.secretEncrypted && number !== undefined ? String(number) : null;
  }
  if (c.method === 'rfid') return c.rfidUid?.toUpperCase() ?? null;
  return null; // QR y cara: estas controladoras no los leen
}

export function desiredCodes(
  credentials: PlanCredential[],
  doors: PlanDoor[],
  now = new Date(),
  numbers?: ReadonlyMap<string, number>,
): Map<string, DesiredCode> {
  const out = new Map<string, DesiredCode>();
  for (const c of credentials) {
    // Suspendido = fuera de la controladora: es lo único que corta siempre.
    if (c.status !== 'active' || (c.expiresAt && c.expiresAt <= now) || isPassSpent(c, now)) {
      continue;
    }
    const ref = codeRef(c, numbers);
    if (!ref) continue;
    const own = doors
      .filter((d) => syncRowShouldExist(c, d))
      .map((d) => d.door)
      .sort((a, b) => a - b);
    if (own.length === 0) continue;
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          c.id,
          c.secretHash,
          own,
          c.validFrom,
          c.expiresAt,
          accessWindowsFrom(c.allowedHours),
          c.bypassCurfew,
          c.maxUses,
        ]),
      )
      .digest('hex');
    out.set(ref, { ref, credential: c, doors: own, fingerprint });
  }
  return out;
}

/** El gateway lo tiene, pero solo lo pone en la puerta a su hora o desde su día. */
export function isScheduled(c: PlanCredential, now = new Date()): boolean {
  return (!!c.validFrom && c.validFrom > now) || accessWindowsFrom(c.allowedHours).length > 0;
}

/**
 * Cuántos códigos faltan por poner, cambiar o quitar. Se compara con lo que debería haber:
 * con el gateway sin conexión aún no hay ninguna orden creada.
 */
export function countPending(
  desired: Map<string, DesiredCode>,
  last: Pick<PlanOrder, 'ref' | 'kind' | 'status' | 'fingerprint'>[],
  now = new Date(),
): number {
  const byRef = new Map(last.map((o) => [o.ref, o]));
  let pending = 0;
  for (const code of desired.values()) {
    const order = byRef.get(code.ref);
    const current = order?.kind === 'put' && order.fingerprint === code.fingerprint;
    if (!current || order.status === 'pending') pending += 1;
    else if (order.status === 'delivered' && !isScheduled(code.credential, now)) pending += 1;
  }
  for (const order of last) {
    if (desired.has(order.ref)) continue;
    const live = order.status === 'pending' || order.status === 'delivered';
    if (live || (order.kind === 'put' && order.status === 'applied')) pending += 1;
  }
  return pending;
}

const LIVE_OR_DONE = new Set(['pending', 'delivered', 'applied']);

/**
 * @param last la orden más nueva de cada referencia, sin contar las sustituidas.
 * @param sent la más nueva de cada referencia que llegó a salir hacia el gateway: desde
 *   entonces el código puede estar en la controladora.
 */
export function planOrders(
  desired: Map<string, DesiredCode>,
  last: Map<string, PlanOrder>,
  sent: Map<string, { kind: string; credentialId: string | null }>,
  now = new Date(),
): { create: PlannedOrder[]; supersede: string[] } {
  const create: PlannedOrder[] = [];
  const supersede: string[] = [];
  const replace = (order: PlanOrder | undefined) => {
    if (order && (order.status === 'pending' || order.status === 'delivered')) {
      supersede.push(order.id);
    }
  };
  const waiting = (order: PlanOrder) => {
    if (LIVE_OR_DONE.has(order.status)) return true;
    const retryMs =
      order.kind === 'put' && order.status === 'failed' ? RETRY_REJECTED_MS : RETRY_SOON_MS;
    return !!order.finishedAt && now.getTime() - order.finishedAt.getTime() < retryMs;
  };

  for (const code of desired.values()) {
    const prev = last.get(code.ref);
    if (prev?.kind === 'put' && prev.fingerprint === code.fingerprint && waiting(prev)) {
      continue;
    }
    replace(prev);
    create.push({ kind: 'put', code });
  }
  for (const ref of new Set([...last.keys(), ...sent.keys()])) {
    if (desired.has(ref)) continue;
    const prev = last.get(ref);
    const before = sent.get(ref);
    if (!before) {
      replace(prev); // nunca salió: no hay nada que quitar
      continue;
    }
    if (prev?.kind === 'remove' && waiting(prev)) continue;
    replace(prev);
    create.push({ kind: 'remove', ref, credentialId: before.credentialId });
  }
  return { create, supersede };
}
