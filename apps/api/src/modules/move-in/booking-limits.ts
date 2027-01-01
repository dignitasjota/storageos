import { createHash } from 'node:crypto';

import type { Queue } from 'bullmq';

/** Reservas sin pagar que puede tener a la vez un mismo email. */
export const MAX_PENDING_BOOKINGS_PER_EMAIL = 2;
/** Reservas desde el formulario por IP, negocio y día. */
export const MAX_BOOKINGS_PER_IP_DAY = 6;

/**
 * Trasteros de un tamaño que las reservas sin pagar pueden retener a la vez:
 * la mitad, y nunca menos de tres. `pool` = libres más los ya retenidos así.
 */
export function maxUnpaidHolds(pool: number): number {
  return Math.max(3, Math.ceil(pool / 2));
}

/**
 * Suma una reserva de esta IP y dice si sigue dentro del límite del día. Sin IP
 * o sin Redis deja pasar: un fallo de infraestructura no debe parar las reservas.
 */
export async function allowBookingFromIp(
  queue: Queue,
  tenantId: string,
  ip: string | undefined,
): Promise<boolean> {
  if (!ip) return true;
  const who = createHash('sha256').update(ip).digest('hex').slice(0, 32);
  const key = `booking:ip:${tenantId}:${who}:${new Date().toISOString().slice(0, 10)}`;
  try {
    const client = await queue.client;
    const count = await client.incr(key);
    if (count === 1) await client.expire(key, 26 * 3600);
    return count <= MAX_BOOKINGS_PER_IP_DAY;
  } catch {
    return true;
  }
}
