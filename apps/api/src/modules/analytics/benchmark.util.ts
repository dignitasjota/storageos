import type { BenchmarkMetricDto } from '@storageos/shared';

/**
 * Percentil por interpolación lineal simple sobre un array ORDENADO ascendente.
 * `p` en [0, 100]. Devuelve 0 si el array está vacío.
 */
export function percentile(sortedAsc: number[], p: number): number {
  const n = sortedAsc.length;
  if (n === 0) return 0;
  if (n === 1) return sortedAsc[0] ?? 0;
  const rank = (p / 100) * (n - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const loVal = sortedAsc[lo] ?? 0;
  if (lo === hi) return loVal;
  const hiVal = sortedAsc[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (rank - lo);
}

/** Mediana (p50) de un array ORDENADO ascendente. */
export function median(sortedAsc: number[]): number {
  return percentile(sortedAsc, 50);
}

/**
 * Percentil del valor `value` dentro del vector: % de elementos ESTRICTAMENTE
 * por debajo de `value`. Devuelve 0 si el vector está vacío.
 */
export function percentileRank(values: number[], value: number): number {
  if (values.length === 0) return 0;
  let below = 0;
  for (const v of values) if (v < value) below += 1;
  return (below / values.length) * 100;
}

/** Tramos en los que se publica el tamaño de la muestra («al menos N»). */
const SAMPLE_BRACKETS = [10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000];

/** Tramo (por abajo) de la muestra; 0 si no llega al primero. */
export function sampleBracket(n: number): number {
  return SAMPLE_BRACKETS.reduce((found, bracket) => (n >= bracket ? bracket : found), 0);
}

/** Múltiplo de `step` más cercano a `value`, con 2 decimales como mucho. */
export function roundTo(value: number, step: number): number {
  return Math.round(Math.round(value / step) * step * 100) / 100;
}

/**
 * Construye el DTO de una métrica. Los valores del sector se redondean a
 * múltiplos de `step` y el percentil propio baja a la decena: con las cifras
 * exactas se podrían reconstruir las de otro operador.
 */
export function computeMetric(values: number[], mine: number, step: number): BenchmarkMetricDto {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: roundTo(percentile(sorted, 50), step),
    p25: roundTo(percentile(sorted, 25), step),
    p75: roundTo(percentile(sorted, 75), step),
    mine: Math.round(mine * 100) / 100,
    myPercentile: Math.floor(percentileRank(sorted, mine) / 10) * 10,
  };
}
