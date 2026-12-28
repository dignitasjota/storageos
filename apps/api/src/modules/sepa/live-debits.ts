import { ConflictException } from '@nestjs/common';

import { formatEur, todayInTimezone } from '../../common/format';
import { UNAPPLIED_DEBIT_ITEM } from '../../common/sepa-remittance-guard';

import type { Prisma } from '@storageos/database';

/** Lo que cobrará igualmente el banco de un mandato que se retira. */
export interface LiveDebit {
  remittanceId: string;
  remittanceName: string;
  collectionDate: string;
  amountCents: number;
  ibanLast4: string;
}

export function liveDebitsText(live: LiveDebit[]): string {
  const list = live
    .map(
      (d) =>
        `${formatEur(d.amountCents / 100)} en la remesa «${d.remittanceName}» (cargo del ${d.collectionDate.split('-').reverse().join('/')})`,
    )
    .join(' y ');
  return `El banco cobrará ${list} en la cuenta anterior, acabada en ${live[0]!.ibanLast4}: el fichero ya la lleva.`;
}

export function mandateInRemittance(live: LiveDebit[]): ConflictException {
  return new ConflictException({
    code: 'mandate_in_remittance',
    message: `${liveDebitsText(live)} Si aún no lo has subido al banco, cancela antes la remesa; si ya está subido, puedes seguir y registrar después lo que responda el banco.`,
    details: {
      remittances: live.map((d) => ({
        id: d.remittanceId,
        name: d.remittanceName,
        collectionDate: d.collectionDate,
        amount: d.amountCents / 100,
      })),
    },
  });
}

/**
 * Adeudos sin resolver de esos mandatos en remesas vivas. Bloquea los
 * mandatos: una remesa que se esté generando a la vez, o ya se ve aquí, o ve
 * después que el mandato no está activo.
 */
export async function liveDebits(
  tx: Prisma.TransactionClient,
  where: Prisma.SepaMandateWhereInput,
): Promise<LiveDebit[]> {
  const mandates = await tx.sepaMandate.findMany({ where, select: { id: true } });
  if (mandates.length === 0) return [];
  const ids = mandates.map((m) => m.id);
  await tx.$queryRaw`SELECT id FROM sepa_mandates WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const items = await tx.sepaRemittanceItem.findMany({
    where: { mandateId: { in: ids }, status: 'pending' },
    select: {
      amount: true,
      mandate: { select: { ibanLast4: true } },
      remittance: { select: { id: true, name: true, collectionDate: true } },
    },
    orderBy: { id: 'asc' },
  });
  const byRemittance = new Map<string, LiveDebit>();
  for (const i of items) {
    const cur = byRemittance.get(i.remittance.id);
    if (cur) cur.amountCents += i.amount;
    else {
      byRemittance.set(i.remittance.id, {
        remittanceId: i.remittance.id,
        remittanceName: i.remittance.name,
        collectionDate: i.remittance.collectionDate.toISOString().slice(0, 10),
        amountCents: i.amount,
        ibanLast4: i.mandate.ibanLast4,
      });
    }
  }
  return [...byRemittance.values()];
}

/** Adeudos de un inquilino que impiden anonimizarlo (número de adeudos). */
export async function debitsBlockingAnonymize(
  tx: Prisma.TransactionClient,
  customerId: string,
): Promise<{ pending: number; unapplied: number }> {
  const own: Prisma.SepaRemittanceItemWhereInput = {
    OR: [{ mandate: { customerId } }, { invoice: { customerId } }],
  };
  const [pending, unapplied] = await Promise.all([
    tx.sepaRemittanceItem.count({ where: { ...own, status: 'pending' } }),
    tx.sepaRemittanceItem.count({ where: { ...own, ...UNAPPLIED_DEBIT_ITEM } }),
  ]);
  return { pending, unapplied };
}

/**
 * Anonimizar no tiene vuelta atrás: con un adeudo en una remesa viva, el banco
 * le cobrará igualmente (409 `mandate_in_remittance`), y con uno cobrado sin
 * aplicar quizá haya que devolverle el dinero (409 `sepa_debit_unapplied`).
 * Bloquea sus mandatos, así que una remesa que se genere a la vez, o ya se ve
 * aquí, o ve después que no hay mandato activo.
 */
export async function assertNoDebitsBeforeAnonymize(
  tx: Prisma.TransactionClient,
  customerId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM sepa_mandates WHERE customer_id = ${customerId}::uuid ORDER BY id FOR UPDATE`;
  const { pending, unapplied } = await debitsBlockingAnonymize(tx, customerId);
  if (pending > 0) {
    throw new ConflictException({
      code: 'mandate_in_remittance',
      message:
        'Tiene un adeudo en una remesa SEPA sin cerrar: el banco se lo cobrará aunque lo anonimices. Registra antes el resultado de la remesa, o cancélala si no la has subido al banco.',
    });
  }
  if (unapplied > 0) {
    throw new ConflictException({
      code: 'sepa_debit_unapplied',
      message:
        'El banco le cobró un adeudo que falta aplicar y puede que haya que devolverle el dinero: aplícalo o márcalo como resuelto en la remesa antes de anonimizarlo.',
    });
  }
}

/**
 * Adeudos de los inquilinos de un negocio que el banco aún no ha cargado (el
 * cargo es hoy o más adelante). Con la fecha pasada ya no cuentan: un negocio de
 * baja no puede cerrar sus remesas y se quedaría sin anonimizar para siempre.
 */
export async function tenantUpcomingDebits(
  db: Pick<Prisma.TransactionClient, 'sepaRemittanceItem'>,
  tenantId: string,
): Promise<{ count: number; amountCents: number; until: string } | null> {
  const items = await db.sepaRemittanceItem.findMany({
    where: {
      tenantId,
      status: 'pending',
      remittance: { collectionDate: { gte: todayInTimezone('Europe/Madrid') } },
    },
    select: { amount: true, remittance: { select: { collectionDate: true } } },
  });
  if (items.length === 0) return null;
  const last = Math.max(...items.map((i) => i.remittance.collectionDate.getTime()));
  return {
    count: items.length,
    amountCents: items.reduce((sum, i) => sum + i.amount, 0),
    until: new Date(last).toISOString().slice(0, 10),
  };
}

export function tenantUpcomingDebitsText(d: {
  count: number;
  amountCents: number;
  until: string;
}): string {
  return `Sus inquilinos tienen ${d.count === 1 ? 'un adeudo' : `${d.count} adeudos`} por ${formatEur(d.amountCents / 100)} en remesas SEPA sin cobrar (último cargo, el ${d.until.split('-').reverse().join('/')}). No se puede anonimizar hasta que pase ese día o el negocio cancele la remesa: el banco les cobraría igualmente.`;
}
