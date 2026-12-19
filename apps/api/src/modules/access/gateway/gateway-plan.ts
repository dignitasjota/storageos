import { createHash } from 'node:crypto';

import { accessWindowsFrom } from '@storageos/shared';

import { isPassSpent } from '../../../common/access-pass';
import { syncRowShouldExist } from '../../../common/pending-access-revocation';

import type { AccessCredential, Prisma } from '@storageos/database';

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

/**
 * Lo que hace falta de una credencial para el plan y para darle número de usuario. Solo esto:
 * el gateway pregunta cada pocos segundos.
 */
export const PLAN_CREDENTIAL_SELECT = {
  id: true,
  status: true,
  method: true,
  rfidUid: true,
  secretHash: true,
  secretEncrypted: true,
  allowedFacilityIds: true,
  allowedUnitIds: true,
  allowedHours: true,
  bypassCurfew: true,
  maxUses: true,
  usesCount: true,
  firstUsedAt: true,
  validFrom: true,
  expiresAt: true,
  customerId: true,
  metadata: true,
  createdAt: true,
} satisfies Prisma.AccessCredentialSelect;

/** Credenciales que pueden estar en las puertas de un local (las que llegan a él). */
export function reachingFacilityWhere(
  facilityId: string,
  now = new Date(),
): Prisma.AccessCredentialWhereInput {
  return {
    status: 'active',
    method: { in: ['pin', 'rfid'] },
    AND: [
      {
        OR: [
          { allowedFacilityIds: { isEmpty: true } },
          { allowedFacilityIds: { has: facilityId } },
        ],
      },
      { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    ],
  };
}

/** ¿Esta credencial llega a ese local? */
export function reachesFacility(c: { allowedFacilityIds: string[] }, facilityId: string): boolean {
  return c.allowedFacilityIds.length === 0 || c.allowedFacilityIds.includes(facilityId);
}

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
  /** Cuándo la recogió el gateway (`delivered`). */
  deliveredAt?: Date | null;
  /** Intentos seguidos sin éxito con esta referencia, contando esta orden (1 = el primero). */
  attempt?: number;
}

export type PlannedOrder =
  | { kind: 'put'; code: DesiredCode; attempt: number }
  | { kind: 'remove'; ref: string; credentialId: string | null; attempt: number };

/** Marca de una orden `remove` pedida desde el panel para una ficha desconocida. */
export const MANUAL_REMOVE = 'manual-remove';

/** Un código rechazado se vuelve a intentar pasado este tiempo (se dobla en cada fallo). */
const RETRY_REJECTED_MS = 60 * 60_000;
const RETRY_REJECTED_MAX_MS = 24 * 60 * 60_000;
/** Quitar un código, o uno que no se sabe si entró, corre más prisa. */
const RETRY_SOON_MS = 5 * 60_000;
const RETRY_SOON_MAX_MS = 6 * 60 * 60_000;
/**
 * Una orden que el gateway recogió y de la que no ha dicho nada en este tiempo se da por no
 * confirmada (se perdió en el camino o el gateway se reinició a mitad).
 */
export const DELIVERED_STALE_MS = 30 * 60_000;

/** Lo que se espera antes de volver a mandar una orden que falló `attempt` veces seguidas. */
export function retryDelayMs(kind: string, status: string, attempt: number): number {
  const rejected = kind === 'put' && status === 'failed';
  const base = rejected ? RETRY_REJECTED_MS : RETRY_SOON_MS;
  const max = rejected ? RETRY_REJECTED_MAX_MS : RETRY_SOON_MAX_MS;
  return Math.min(max, base * 2 ** Math.max(0, Math.min(attempt, 20) - 1));
}

/** Recogida por el gateway y sin noticias desde hace demasiado. */
export function isStaleDelivered(
  order: Pick<PlanOrder, 'status' | 'deliveredAt'>,
  now: Date,
): boolean {
  return (
    order.status === 'delivered' &&
    !!order.deliveredAt &&
    now.getTime() - order.deliveredAt.getTime() >= DELIVERED_STALE_MS
  );
}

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

/**
 * @param last la orden más nueva de cada referencia, sin contar las sustituidas.
 * @param sent la más nueva de cada referencia que llegó a salir hacia el gateway: desde
 *   entonces el código puede estar en la controladora.
 * @param opts.controllerOnline sin conexión con la controladora no se reintenta nada (lo
 *   nuevo sí se pide: el gateway lo manda en cuanto vuelva).
 */
export function planOrders(
  desired: Map<string, DesiredCode>,
  last: Map<string, PlanOrder>,
  sent: Map<string, { kind: string; credentialId: string | null }>,
  now = new Date(),
  opts: { controllerOnline?: boolean } = {},
): { create: PlannedOrder[]; supersede: string[] } {
  const online = opts.controllerOnline ?? true;
  const create: PlannedOrder[] = [];
  const supersede: string[] = [];
  const replace = (order: PlanOrder | undefined) => {
    if (order && (order.status === 'pending' || order.status === 'delivered')) {
      supersede.push(order.id);
    }
  };
  /** ¿La orden no salió bien (o no se sabe) y ya no se espera noticia suya? */
  const unsuccessful = (order: PlanOrder, scheduled: boolean) =>
    order.status === 'failed' ||
    order.status === 'unconfirmed' ||
    (!scheduled && isStaleDelivered(order, now));
  /** ¿Hay que esperar antes de pedirla otra vez? */
  const waiting = (order: PlanOrder, scheduled: boolean) => {
    if (order.status === 'pending' || order.status === 'applied') return true;
    if (order.status === 'delivered') return scheduled || !isStaleDelivered(order, now);
    if (!online) return true; // sin la controladora, reintentar solo llena la tabla
    if (order.status === 'failed' || order.status === 'unconfirmed') {
      const delay = retryDelayMs(order.kind, order.status, order.attempt ?? 1);
      return !!order.finishedAt && now.getTime() - order.finishedAt.getTime() < delay;
    }
    return false;
  };
  const nextAttempt = (prev: PlanOrder | undefined, kind: string, scheduled: boolean) =>
    prev && prev.kind === kind && unsuccessful(prev, scheduled) ? (prev.attempt ?? 1) + 1 : 1;

  for (const code of desired.values()) {
    const prev = last.get(code.ref);
    const scheduled = isScheduled(code.credential, now);
    const same = prev?.kind === 'put' && prev.fingerprint === code.fingerprint;
    if (same && waiting(prev, scheduled)) continue;
    replace(prev);
    create.push({
      kind: 'put',
      code,
      attempt: same ? nextAttempt(prev, 'put', scheduled) : 1,
    });
  }
  for (const ref of new Set([...last.keys(), ...sent.keys()])) {
    if (desired.has(ref)) continue;
    const prev = last.get(ref);
    const before = sent.get(ref);
    if (!before) {
      // Una orden de quitar una ficha que TrasterOS no conoce (desde el panel) sale aunque
      // no haya un código nuestro detrás.
      if (prev?.kind === 'remove' && prev.fingerprint === MANUAL_REMOVE) continue;
      replace(prev); // nunca salió: no hay nada que quitar
      continue;
    }
    if (prev?.kind === 'remove' && waiting(prev, false)) continue;
    replace(prev);
    create.push({
      kind: 'remove',
      ref,
      credentialId: before.credentialId,
      attempt: nextAttempt(prev, 'remove', false),
    });
  }
  return { create, supersede };
}
