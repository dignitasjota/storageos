import { toCents } from '../../common/money';

import type { Prisma } from '@storageos/database';

/**
 * Definición única de «cobrado» del negocio: cada cobro cuenta el día en que
 * entra y cada devolución (reembolso o devolución del banco) el día en que se
 * hace. Un mes pasado no cambia porque después se devuelva algo.
 */

/** Una devolución fechada de un cobro, en céntimos. */
export interface DatedRefund {
  at: Date;
  cents: number;
}

/** Cobro con importe devuelto, para repartirle las devoluciones de su factura. */
export interface RefundedPayment {
  id: string;
  invoiceId: string | null;
  refundedCents: number;
  /** Fecha si la devolución no tiene constancia propia. */
  fallbackAt: Date;
}

export interface RefundRecord {
  invoiceId: string;
  paymentId: string | null;
  cents: number;
  at: Date;
}

/**
 * Reparte las devoluciones registradas de cada factura entre sus cobros. El
 * pago solo guarda el total devuelto y la fecha de la última; la fecha de cada
 * una está en `invoice_refunds`. Una devolución repartida entre varios cobros
 * a mano tiene una sola constancia (la del primero), y las anteriores a que
 * existieran las constancias no tienen ninguna: esas llevan la fecha del pago.
 * La suma por cobro es siempre su total devuelto.
 */
export function dateRefunds(
  payments: RefundedPayment[],
  records: RefundRecord[],
): Map<string, DatedRefund[]> {
  const left = new Map(payments.map((p) => [p.id, p.refundedCents]));
  const result = new Map<string, DatedRefund[]>(payments.map((p) => [p.id, []]));
  const take = (paymentId: string, record: { at: Date; cents: number }) => {
    const cents = Math.min(record.cents, left.get(paymentId) ?? 0);
    if (cents <= 0) return;
    left.set(paymentId, left.get(paymentId)! - cents);
    record.cents -= cents;
    result.get(paymentId)!.push({ at: record.at, cents });
  };

  const pending = records.map((r) => ({ ...r }));
  for (const record of pending) if (record.paymentId) take(record.paymentId, record);
  for (const record of pending) {
    for (const p of payments) {
      if (p.invoiceId === record.invoiceId) take(p.id, record);
    }
  }
  for (const p of payments) {
    const cents = left.get(p.id)!;
    if (cents > 0) result.get(p.id)!.push({ at: p.fallbackAt, cents });
  }
  return result;
}

/** Cobros que entraron, aunque después se devolvieran. */
const ENTERED: Prisma.PaymentWhereInput = {
  OR: [
    { status: { in: ['succeeded', 'partially_refunded', 'refunded'] } },
    { status: 'failed', returnedAt: { not: null } },
  ],
};

export interface CashEntry<P> {
  /** `collected` suma; `refunded` y `returned` (banco) restan. */
  kind: 'collected' | 'refunded' | 'returned';
  at: Date;
  /** Con signo. */
  cents: number;
  payment: P;
}

type Client = Pick<Prisma.TransactionClient, 'payment' | 'invoiceRefund'>;

/**
 * Entradas y devoluciones de dinero entre dos instantes (`from` incluido, `to`
 * no). `where` filtra los cobros (factura, forma de pago…), sin estados ni
 * fechas.
 */
export async function cashEntries<S extends Prisma.PaymentSelect>(
  db: Client,
  args: { from: Date; to: Date; where: Prisma.PaymentWhereInput; select: S },
): Promise<CashEntry<Prisma.PaymentGetPayload<{ select: S }> & { id: string }>[]> {
  const { from, to, where } = args;
  const select = {
    ...args.select,
    id: true,
    invoiceId: true,
    amount: true,
    refundedAmount: true,
    refundedAt: true,
    returnedAt: true,
    paidAt: true,
  } satisfies Prisma.PaymentSelect;
  type Row = Prisma.PaymentGetPayload<{ select: S }> & {
    id: string;
    invoiceId: string | null;
    amount: Prisma.Decimal;
    refundedAmount: Prisma.Decimal;
    refundedAt: Date | null;
    returnedAt: Date | null;
    paidAt: Date | null;
  };
  const find = async (extra: Prisma.PaymentWhereInput) =>
    (await db.payment.findMany({
      where: { AND: [where, extra] },
      select,
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
    })) as unknown as Row[];

  const [entered, returned, refunded] = await Promise.all([
    find({ AND: [ENTERED, { paidAt: { gte: from, lt: to } }] }),
    find({ status: 'failed', returnedAt: { gte: from, lt: to } }),
    // La fecha del pago es la de la última devolución: desde `from` en adelante
    // puede haber alguna dentro del periodo.
    find({
      AND: [
        ENTERED,
        { refundedAmount: { gt: 0 } },
        { OR: [{ refundedAt: { gte: from } }, { refundedAt: null, paidAt: { gte: from } }] },
      ],
    }),
  ]);

  const entries: CashEntry<Row>[] = [
    ...entered.map((p) => ({
      kind: 'collected' as const,
      at: p.paidAt!,
      cents: toCents(p.amount),
      payment: p,
    })),
    ...returned.map((p) => ({
      kind: 'returned' as const,
      at: p.returnedAt!,
      cents: -(toCents(p.amount) - toCents(p.refundedAmount)),
      payment: p,
    })),
  ];

  if (refunded.length > 0) {
    const invoiceIds = [
      ...new Set(refunded.map((p) => p.invoiceId).filter((id): id is string => !!id)),
    ];
    // Todos los cobros devueltos de esas facturas, también los que el filtro
    // deja fuera: si no, sus devoluciones se repartirían entre los demás.
    const [siblings, records] = await Promise.all([
      db.payment.findMany({
        where: { invoiceId: { in: invoiceIds }, refundedAmount: { gt: 0 } },
        select: {
          id: true,
          invoiceId: true,
          refundedAmount: true,
          refundedAt: true,
          paidAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      db.invoiceRefund.findMany({
        // Un saldo a favor no es dinero que salga.
        where: { invoiceId: { in: invoiceIds }, via: { not: 'credit' } },
        select: { invoiceId: true, paymentId: true, amount: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const all = new Map(
      [...refunded.filter((p) => !p.invoiceId), ...siblings].map((p) => [p.id, p]),
    );
    const dated = dateRefunds(
      [...all.values()].map((p) => ({
        id: p.id,
        invoiceId: p.invoiceId,
        refundedCents: toCents(p.refundedAmount),
        fallbackAt: p.refundedAt ?? p.paidAt ?? from,
      })),
      records.map((r) => ({
        invoiceId: r.invoiceId,
        paymentId: r.paymentId,
        cents: toCents(r.amount),
        at: r.createdAt,
      })),
    );
    for (const p of refunded) {
      for (const r of dated.get(p.id) ?? []) {
        if (r.at >= from && r.at < to) {
          entries.push({ kind: 'refunded', at: r.at, cents: -r.cents, payment: p });
        }
      }
    }
  }

  return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Total neto en euros. */
export function netAmount(entries: { cents: number }[]): number {
  return entries.reduce((sum, e) => sum + e.cents, 0) / 100;
}

/** Número de cobros (las devoluciones no cuentan como cobro). */
export function countCollected(entries: { kind: CashEntry<unknown>['kind'] }[]): number {
  return entries.filter((e) => e.kind === 'collected').length;
}
