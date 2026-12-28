import { ConflictException } from '@nestjs/common';

import { todayInTimezone } from './format';

import type { Prisma } from '@storageos/database';

/**
 * Cierre de caja: un día cerrado no admite movimientos de efectivo nuevos (un
 * cobro, una devolución o una fianza en metálico) ni cambios en los que ya
 * tiene. Para registrarlos hay que reabrir el cierre (queda de constancia).
 *
 * La caja global de un día cubre todo el efectivo del negocio; la de un local,
 * solo el suyo. Un movimiento de un local está cerrado si lo está su caja o la
 * global; uno sin local (factura simplificada suelta), si lo está la global.
 */

/**
 * Turno de la caja de un día, hasta el fin de la transacción. Los movimientos
 * de efectivo (`movement`) no se esperan entre ellos; el cierre (`closure`)
 * espera a los que están a medias y, mientras calcula el arqueo y lo guarda, no
 * deja entrar otros. Así cada movimiento queda dentro del arqueo o recibe el 409
 * de caja cerrada. Es por negocio y día (no por local): la caja global cuenta el
 * efectivo de todos.
 */
export async function lockCashDays(
  tx: Prisma.TransactionClient,
  tenantId: string,
  days: Date[],
  mode: 'movement' | 'closure',
): Promise<void> {
  // Siempre en el mismo orden, para que dos movimientos de varios días no se crucen.
  const keys = [...new Set(days.map((d) => d.toISOString().slice(0, 10)))].sort();
  for (const day of keys) {
    const key = `cash-day:${day}`;
    if (mode === 'closure') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${key}::text))`;
    } else {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${tenantId}::text), hashtext(${key}::text))`;
    }
  }
}

/** El local al que se imputa una factura: su contrato, su venta o el suyo propio. */
export async function invoiceFacilityId(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<string | null> {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      facilityId: true,
      contract: { select: { unit: { select: { facilityId: true } } } },
      productSale: { select: { facilityId: true } },
    },
  });
  return (
    invoice?.contract?.unit?.facilityId ??
    invoice?.productSale?.facilityId ??
    invoice?.facilityId ??
    null
  );
}

/** Días (fechas DATE a medianoche UTC) de esos instantes en la zona del negocio. */
export async function cashDays(
  tx: Prisma.TransactionClient,
  tenantId: string,
  at: (Date | null | undefined)[],
): Promise<Date[]> {
  const instants = at.filter((d): d is Date => !!d && !Number.isNaN(d.getTime()));
  if (instants.length === 0) return [];
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { timezone: true },
  });
  const tz = tenant?.timezone ?? 'Europe/Madrid';
  const days = new Set(instants.map((d) => todayInTimezone(tz, d).getTime()));
  return [...days].map((t) => new Date(t));
}

/**
 * 409 `cash_day_closed` si alguno de esos días tiene la caja cerrada. Tiene que
 * ir en la MISMA transacción que registra el movimiento: toma el turno de la
 * caja (`lockCashDays`) para que no se cierre entre la comprobación y el apunte.
 */
export async function assertCashDayOpen(
  tx: Prisma.TransactionClient,
  args: {
    tenantId: string;
    facilityId: string | null;
    /** Instantes del movimiento (cuándo se cobró, cuándo se devolvió…). */
    at: (Date | null | undefined)[];
    /** Qué se intenta hacer, para el mensaje («un cobro en efectivo»). */
    what?: string;
  },
): Promise<void> {
  const days = await cashDays(tx, args.tenantId, args.at);
  if (days.length === 0) return;
  await lockCashDays(tx, args.tenantId, days, 'movement');
  const closed = await tx.cashClosure.findFirst({
    where: {
      tenantId: args.tenantId,
      closureDate: { in: days },
      reopenedAt: null,
      OR: [{ facilityId: null }, ...(args.facilityId ? [{ facilityId: args.facilityId }] : [])],
    },
    select: { id: true, closureDate: true, facilityId: true },
    orderBy: { closureDate: 'asc' },
  });
  if (!closed) return;
  const day = closed.closureDate.toISOString().slice(0, 10).split('-').reverse().join('/');
  throw new ConflictException({
    code: 'cash_day_closed',
    message: `La caja del ${day} ya está cerrada: ${args.what ?? 'un movimiento en efectivo'} de ese día no se puede registrar ni cambiar. Si hace falta, reabre el cierre en Cierre de caja.`,
    details: {
      closureId: closed.id,
      closureDate: closed.closureDate.toISOString().slice(0, 10),
      facilityId: closed.facilityId,
    },
  });
}
