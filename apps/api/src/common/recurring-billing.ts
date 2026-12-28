import { COMMITTED_CONTRACT_WHERE } from './online-booking';
import { STARTED_CONTRACT_WHERE } from './pre-opening';

import type { Prisma } from '@storageos/database';

const DAY = 86_400_000;

/** Meses ya cerrados que se repasan en busca de contratos sin factura. */
export const UNBILLED_LOOKBACK_MONTHS = 2;

/**
 * Contratos que factura la facturación mensual: vivos, ya empezados (no las
 * reservas de un local por abrir), sin los de prueba y, si nacieron de una
 * reserva online, con el primer pago hecho: hasta entonces el contrato no está
 * en vigor y puede caducar.
 */
export function recurringContractWhere(tenantId: string): Prisma.ContractWhereInput {
  return {
    tenantId,
    status: { in: ['active', 'ending'] },
    deletedAt: null,
    customer: { isTest: false },
    AND: [
      STARTED_CONTRACT_WHERE,
      {
        OR: [
          COMMITTED_CONTRACT_WHERE,
          // Pagó y después se le devolvió algo: el contrato ya entró en vigor.
          {
            invoices: {
              some: { kind: 'invoice', status: { in: ['partially_refunded', 'refunded'] } },
            },
          },
        ],
      },
    ],
  };
}

/**
 * Facturas que dan un periodo por facturado: cualquiera que lo solape, también
 * un borrador o una anulada (quien la canceló no quiere que vuelva a salir
 * sola). `[a,b]` solapa con `[from,to]` si `a <= to && b >= from`.
 */
export function coveringInvoiceWhere(from: Date, to: Date): Prisma.InvoiceWhereInput {
  return { deletedAt: null, periodStart: { lte: to }, periodEnd: { gte: from } };
}

export interface UnbilledPeriod {
  contractId: string;
  contractNumber: string;
  facilityId: string;
  unitCode: string;
  customer: {
    customerType: string;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
  };
  /** `YYYY-MM` del tramo (el mes que hay que generar en «Cierre del mes»). */
  month: string;
  from: Date;
  to: Date;
}

/**
 * Tramos de meses ya cerrados que se quedaron sin factura: un alta con fecha
 * atrasada, una firma del último día del mes después del proceso nocturno, un
 * mes en el que el proceso no llegó a correr… La facturación diaria solo mira
 * el mes en curso y no los recupera: se avisa y el negocio decide si los
 * factura («Cierre del mes»).
 *
 * No cuentan: lo anterior a `billingStartsOn` (contrato migrado o primer pago
 * que ya cubre meses), lo que solapa con cualquier factura con periodo, los
 * prepagos (su siguiente periodo sale solo desde el fin del último) ni un
 * contrato que empezó antes de la ventana y se firmó aquí después del mes: lo
 * de entonces lo facturó el negocio por su cuenta.
 */
export async function findUnbilledPeriods(
  db: Pick<Prisma.TransactionClient, 'contract'>,
  tenantId: string,
  today: Date,
  unit?: Prisma.UnitWhereInput,
): Promise<UnbilledPeriod[]> {
  const monthStart = (offset: number) =>
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
  const windowStart = monthStart(-UNBILLED_LOOKBACK_MONTHS);
  const windowEnd = new Date(monthStart(0).getTime() - DAY);
  const contracts = await db.contract.findMany({
    where: {
      ...recurringContractWhere(tenantId),
      billingIntervalMonths: 1,
      startDate: { lte: windowEnd },
      ...(unit ? { unit: { is: unit } } : {}),
    },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      contractNumber: true,
      startDate: true,
      endDate: true,
      signedAt: true,
      billingStartsOn: true,
      unit: { select: { code: true, facilityId: true } },
      customer: {
        select: { customerType: true, firstName: true, lastName: true, companyName: true },
      },
      invoices: {
        where: coveringInvoiceWhere(windowStart, windowEnd),
        select: { periodStart: true, periodEnd: true },
      },
    },
  });
  const out: UnbilledPeriod[] = [];
  for (const c of contracts) {
    for (let offset = -UNBILLED_LOOKBACK_MONTHS; offset < 0; offset += 1) {
      const first = monthStart(offset);
      const last = new Date(monthStart(offset + 1).getTime() - DAY);
      const from = [c.startDate, c.billingStartsOn].reduce<Date>(
        (a, b) => (b && b > a ? b : a),
        first,
      );
      const to = c.endDate && c.endDate < last ? c.endDate : last;
      if (from > to) continue;
      if (c.startDate < windowStart && c.signedAt && c.signedAt.getTime() >= last.getTime() + DAY) {
        continue;
      }
      if (c.invoices.some((i) => i.periodStart! <= to && i.periodEnd! >= from)) continue;
      out.push({
        contractId: c.id,
        contractNumber: c.contractNumber,
        facilityId: c.unit.facilityId,
        unitCode: c.unit.code,
        customer: c.customer,
        month: first.toISOString().slice(0, 7),
        from,
        to,
      });
    }
  }
  return out;
}

/** «noviembre de 2026» a partir de `YYYY-MM`. */
export function monthName(month: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
