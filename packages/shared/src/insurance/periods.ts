/**
 * Periodos de seguro de los contratos: qué días cubre cada uno y el resumen de
 * un mes (asegurados, altas, bajas, cambios de plan, días y prima devengada).
 * Fechas `YYYY-MM-DD`, desde y hasta incluidos.
 */

export interface InsurancePeriodInput {
  contractId: string;
  startsOn: string;
  /** null = sigue. */
  endsOn: string | null;
  /** Empieza con el contrato: sigue su fecha de inicio aunque cambie. */
  startsWithContract: boolean;
  monthlyPremium: number;
  taxRate: number;
}

export interface InsuranceContractInput {
  startDate: string;
  /** Último día del contrato si ya terminó (o se canceló); null si sigue. */
  endDate: string | null;
}

export interface InsuranceCoverage {
  from: string;
  /** null = sigue cubierto. */
  to: string | null;
}

const DAY = 86_400_000;

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parse(day: string): Date {
  return new Date(`${day.slice(0, 10)}T00:00:00Z`);
}

function shiftYmd(day: string, n: number): string {
  return ymd(new Date(parse(day).getTime() + n * DAY));
}

/** Días entre dos fechas, ambas incluidas (0 si `to` < `from`). */
export function daysBetweenInclusive(from: string, to: string): number {
  const n = Math.round((parse(to).getTime() - parse(from).getTime()) / DAY) + 1;
  return Math.max(0, n);
}

/**
 * Días que cubre de verdad un periodo: no antes del inicio del contrato ni
 * después de su fin. null si no cubre ninguno.
 */
export function insuranceCoverage(
  period: Pick<InsurancePeriodInput, 'startsOn' | 'endsOn' | 'startsWithContract'>,
  contract: InsuranceContractInput,
): InsuranceCoverage | null {
  const start = contract.startDate.slice(0, 10);
  const from = period.startsWithContract || period.startsOn < start ? start : period.startsOn;
  let to = period.endsOn ? period.endsOn.slice(0, 10) : null;
  if (contract.endDate && (!to || contract.endDate < to)) to = contract.endDate.slice(0, 10);
  if (to && to < from) return null;
  return { from, to };
}

export function coveredOn(coverage: InsuranceCoverage, day: string): boolean {
  return coverage.from <= day && (coverage.to === null || coverage.to >= day);
}

/** Primer y último día de un mes `YYYY-MM`, y cuántos días tiene. */
export function insuranceMonthBounds(month: string): { first: string; last: string; days: number } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const last = new Date(Date.UTC(y, m, 0));
  return { first: ymd(first), last: ymd(last), days: last.getUTCDate() };
}

export type InsuranceMovement = 'start' | 'end' | 'start_end' | 'change_in' | 'change_out';

export const INSURANCE_MOVEMENT_LABELS: Record<InsuranceMovement, string> = {
  start: 'Alta',
  end: 'Baja',
  start_end: 'Alta y baja',
  change_in: 'Cambio de plan (entra)',
  change_out: 'Cambio de plan (sale)',
};

export interface InsuranceMonthLine<T> {
  item: T;
  /** Días cubiertos dentro del mes. */
  firstDay: string;
  lastDay: string;
  days: number;
  movements: InsuranceMovement[];
  /** Prima del mes en proporción a los días, sin IVA (céntimos). */
  accruedCents: number;
  /** Su IVA (céntimos). */
  vatCents: number;
}

export interface InsuranceMonthSummary<T> {
  lines: InsuranceMonthLine<T>[];
  /** Contratos con algún día cubierto en el mes. */
  insured: number;
  /** Contratos que empiezan a estar asegurados en el mes. */
  started: number;
  /** Contratos que dejan de estar asegurados en el mes. */
  ended: number;
  /** Cambios de plan o de prima dentro del mes. */
  changed: number;
  days: number;
  accruedCents: number;
  vatCents: number;
  /** Contratos asegurados el último día del mes. */
  insuredAtMonthEnd: number;
}

/**
 * Resumen de un mes a partir de los periodos ya recortados al contrato
 * (`coverage`). Dos periodos seguidos del mismo contrato (uno acaba el día
 * antes de que empiece el otro) son un cambio de plan, no una baja y un alta.
 */
export function summarizeInsuranceMonth<T>(
  rows: {
    contractId: string;
    coverage: InsuranceCoverage;
    monthlyPremium: number;
    taxRate: number;
    item: T;
  }[],
  month: string,
): InsuranceMonthSummary<T> {
  const { first, last, days: monthDays } = insuranceMonthBounds(month);
  const byContract = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byContract.get(r.contractId) ?? [];
    list.push(r);
    byContract.set(r.contractId, list);
  }
  const lines: InsuranceMonthLine<T>[] = [];
  const insured = new Set<string>();
  const atEnd = new Set<string>();
  let started = 0;
  let ended = 0;
  let changed = 0;
  for (const [contractId, list] of byContract) {
    list.sort((a, b) => a.coverage.from.localeCompare(b.coverage.from));
    list.forEach((r, i) => {
      const from = r.coverage.from > first ? r.coverage.from : first;
      const to = r.coverage.to === null || r.coverage.to > last ? last : r.coverage.to;
      if (to < from) return;
      const prev = list[i - 1];
      const next = list[i + 1];
      const joinedBefore = !!prev && prev.coverage.to === shiftYmd(r.coverage.from, -1);
      const joinedAfter =
        !!next && r.coverage.to !== null && next.coverage.from === shiftYmd(r.coverage.to, 1);
      const startsHere = r.coverage.from >= first && r.coverage.from <= last;
      const endsHere = r.coverage.to !== null && r.coverage.to >= first && r.coverage.to <= last;
      const movements: InsuranceMovement[] = [];
      if (startsHere && joinedBefore) {
        movements.push('change_in');
        changed += 1;
      }
      if (endsHere && joinedAfter) movements.push('change_out');
      const isStart = startsHere && !joinedBefore;
      const isEnd = endsHere && !joinedAfter;
      if (isStart && isEnd) movements.push('start_end');
      else if (isStart) movements.push('start');
      else if (isEnd) movements.push('end');
      if (isStart) started += 1;
      if (isEnd) ended += 1;
      const days = daysBetweenInclusive(from, to);
      const premiumCents = Math.round(r.monthlyPremium * 100);
      const accruedCents = Math.round((premiumCents * days) / monthDays);
      const vatCents = Math.round((accruedCents * r.taxRate) / 100);
      insured.add(contractId);
      if (to === last) atEnd.add(contractId);
      lines.push({
        item: r.item,
        firstDay: from,
        lastDay: to,
        days,
        movements,
        accruedCents,
        vatCents,
      });
    });
  }
  lines.sort((a, b) => a.firstDay.localeCompare(b.firstDay));
  return {
    lines,
    insured: insured.size,
    started,
    ended,
    changed,
    days: lines.reduce((s, l) => s + l.days, 0),
    accruedCents: lines.reduce((s, l) => s + l.accruedCents, 0),
    vatCents: lines.reduce((s, l) => s + l.vatCents, 0),
    insuredAtMonthEnd: atEnd.size,
  };
}

/** Fila de la lista de asegurados (pestaña «Asegurados» de Seguros). */
export interface InsuredUnitDto {
  contractId: string;
  contractNumber: string;
  customerId: string;
  customerName: string;
  unitId: string;
  unitCode: string;
  facilityId: string;
  facilityName: string;
  planName: string;
  coverageAmount: number;
  /** Prima al mes sin IVA. */
  monthlyPremium: number;
  taxRate: number;
  /** Prima al mes con IVA. */
  monthlyPremiumWithVat: number;
  /** Desde cuándo tiene este plan (`YYYY-MM-DD`). */
  since: string;
}

export interface InsuredUnitsDto {
  atDate: string;
  items: InsuredUnitDto[];
  totals: {
    contracts: number;
    monthlyPremium: number;
    monthlyPremiumWithVat: number;
    coverageAmount: number;
  };
}
