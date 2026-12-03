import { isSepaBusinessDay, sepaMandateExpiresOn } from '../sepa/collection';

/**
 * Reglas puras de las mejoras de la domiciliación de la plataforma: remesa
 * automática por lotes, fecha límite para subir el fichero al banco, aviso de
 * caducidad del mandato y desglose de lo que se cobra en cada adeudo.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function utc(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Días del mes que se pueden elegir para la remesa automática (del 1 al 28). */
export const PLATFORM_SEPA_AUTO_DAY_MAX = 28;

/** Los días elegidos, sin repetir, ordenados y dentro de 1–28. */
export function normalizeAutoPrepareDays(days: readonly number[]): number[] {
  return [
    ...new Set(
      days.filter((d) => Number.isInteger(d) && d >= 1 && d <= PLATFORM_SEPA_AUTO_DAY_MAX),
    ),
  ].sort((a, b) => a - b);
}

/**
 * ¿Toca preparar la remesa automática hoy? Sin días elegidos, cada día (como
 * antes). Con días, solo esos días del mes (`today` en `YYYY-MM-DD`, hora de
 * España).
 */
export function isAutoPrepareDay(today: string, days: readonly number[]): boolean {
  const list = normalizeAutoPrepareDays(days);
  if (list.length === 0) return true;
  return list.includes(Number(today.slice(8, 10)));
}

/** El siguiente día de preparación después de `today` (o null si es cada día). */
export function nextAutoPrepareDate(today: string, days: readonly number[]): string | null {
  const list = normalizeAutoPrepareDays(days);
  if (list.length === 0) return null;
  const d = utc(today);
  for (let i = 1; i <= 62; i++) {
    const next = new Date(d.getTime() + i * DAY_MS);
    if (list.includes(next.getUTCDate())) return isoOf(next);
  }
  return null;
}

/**
 * Último día para subir el fichero al banco: el día hábil SEPA anterior al
 * cargo (los bancos españoles admiten los adeudos CORE hasta D-1).
 */
export function sepaUploadDeadline(collectionDate: string): string {
  let d = new Date(utc(collectionDate).getTime() - DAY_MS);
  while (!isSepaBusinessDay(isoOf(d))) d = new Date(d.getTime() - DAY_MS);
  return isoOf(d);
}

/** Días que faltan desde `today` hasta `date` (negativo si ya pasó). */
export function sepaDaysBetween(today: string, date: string): number {
  return Math.round((utc(date).getTime() - utc(today).getTime()) / DAY_MS);
}

/** Días de antelación con los que se avisa de que un mandato sin cobros caduca. */
export const PLATFORM_SEPA_MANDATE_EXPIRY_NOTICE_DAYS = 60;

/**
 * Caducidad del mandato (36 meses sin adeudos) y si toca avisar ya: faltan 60
 * días o menos y aún no ha caducado.
 */
export function mandateExpiryNotice(
  lastCollectedAt: string | null,
  signedAt: string,
  today: string,
): { expiresOn: string; daysLeft: number; due: boolean } {
  const expiresOn = sepaMandateExpiresOn(lastCollectedAt, signedAt);
  const daysLeft = sepaDaysBetween(today, expiresOn);
  return {
    expiresOn,
    daysLeft,
    due: daysLeft > 0 && daysLeft <= PLATFORM_SEPA_MANDATE_EXPIRY_NOTICE_DAYS,
  };
}

/** Una línea del desglose de un adeudo (con IVA si los precios son +IVA). */
export interface PlatformSepaDebitLineDto {
  label: string;
  amount: number;
}

/** Lo que lleva un adeudo: cuotas, cupón y el IVA que incluye. */
export interface PlatformSepaDebitBreakdownDto {
  /** Conceptos de todas las cuotas que reúne (ya multiplicados por el número de cuotas). */
  lines: PlatformSepaDebitLineDto[];
  /** Descuento del cupón (en positivo; 0 si no hay). */
  couponDiscount: number;
  couponCode: string | null;
  /** Tipo y cuota de IVA que incluye el total (la factura sale con ellos). */
  vatRate: number;
  vatAmount: number;
  total: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Desglose de un adeudo a partir de los conceptos de una cuota. Si el importe
 * de las cuotas no coincide con la suma (un extra ya pagado por adelantado no
 * entra en esa cuota), la diferencia va en una línea propia: el desglose
 * siempre suma el total.
 */
export function platformSepaDebitBreakdown(args: {
  periodLines: readonly PlatformSepaDebitLineDto[];
  periods: number;
  /** Importe de las cuotas sin el cupón. */
  gross: number;
  discount: number;
  couponCode: string | null;
  vatRate: number;
}): PlatformSepaDebitBreakdownDto {
  const n = Math.max(1, Math.floor(args.periods));
  const lines = args.periodLines
    .filter((l) => l.amount !== 0)
    .map((l) => ({
      label: n > 1 ? `${l.label} × ${n} cuotas` : l.label,
      amount: round2(l.amount * n),
    }));
  const sum = round2(lines.reduce((s, l) => s + l.amount, 0));
  const gap = round2(args.gross - sum);
  if (Math.abs(gap) >= 0.01) {
    lines.push({
      label: gap < 0 ? 'Extras ya pagados por adelantado' : 'Otros conceptos',
      amount: gap,
    });
  }
  const total = round2(args.gross - args.discount);
  const rate = args.vatRate > 0 ? args.vatRate : 0;
  const vatAmount = rate > 0 ? round2(total - total / (1 + rate / 100)) : 0;
  return {
    lines,
    couponDiscount: round2(args.discount),
    couponCode: args.discount > 0 ? args.couponCode : null,
    vatRate: rate,
    vatAmount,
    total,
  };
}
