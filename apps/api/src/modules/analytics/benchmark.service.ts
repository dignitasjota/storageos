import { Injectable } from '@nestjs/common';

import { TtlCache } from '../../common/cache/ttl-cache';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { computeMetric, sampleBracket } from './benchmark.util';

import type { Prisma } from '@storageos/database';
import type { BenchmarkDto } from '@storageos/shared';

/**
 * Muestra mínima de operadores para publicar agregados del sector. Por debajo
 * de este umbral la comparativa NO se devuelve (`available:false`) para
 * garantizar el anonimato: con pocos operadores, una mediana/percentil podría
 * revelar el dato de un competidor concreto.
 */
const MIN_SAMPLE = 10;

interface TenantAgg {
  total: number;
  occupied: number;
  priceSum: number;
  priceCount: number;
  sqmSum: number;
  sqmCount: number;
}

/** Recorre todos los trasteros de la plataforma: una foto al día. */
const CACHE_TTL_MS = process.env.NODE_ENV === 'test' ? 0 : 24 * 60 * 60 * 1000;

/** Múltiplos a los que se redondean las cifras del sector. */
const STEPS = { occupancy: 5, price: 5, pricePerSqm: 0.5 };

/** Los trasteros que se pueden alquilar de locales abiertos (sin los de un
 * local borrado o por abrir, ni los que están fuera de servicio). */
const RENTABLE_UNIT_WHERE = {
  facility: { deletedAt: null, preOpening: false },
  status: { in: ['available', 'reserved', 'occupied'] },
} satisfies Prisma.UnitWhereInput;

const UNIT_SELECT = {
  tenantId: true,
  status: true,
  basePriceMonthly: true,
  areaM2: true,
} satisfies Prisma.UnitSelect;

type UnitRow = Prisma.UnitGetPayload<{ select: typeof UNIT_SELECT }>;

/** Las cifras de un operador. Ocupación en % (0-100). */
interface OperatorValues {
  occupancy: number;
  price: number;
  pricePerSqm: number | null;
}

/**
 * Benchmarking anónimo entre tenants. Agrega ocupación/precio/€m² de los
 * operadores activos y le devuelve al tenant que consulta sólo los agregados del
 * sector (mediana/p25/p75 redondeados y tramo de la muestra) + sus propios
 * valores y percentil por decenas.
 *
 * Usa `PrismaAdminService` (bypass RLS) porque necesita datos cross-tenant, pero
 * SÓLO produce agregados anónimos: nunca ids, nombres ni valores individuales de
 * otros operadores salen de este servicio. La foto del sector es común y la
 * respuesta de cada tenant no cambia en el día, para que no se pueda tantear
 * cambiando los precios propios.
 */
@Injectable()
export class BenchmarkService {
  private readonly sector = new TtlCache<Map<string, OperatorValues>>(CACHE_TTL_MS);
  private readonly cache = new TtlCache<BenchmarkDto>(CACHE_TTL_MS);

  constructor(private readonly admin: PrismaAdminService) {}

  getBenchmark(tenantId: string): Promise<BenchmarkDto> {
    const day = new Date().toISOString().slice(0, 10);
    return this.cache.get(`${day}:${tenantId}`, () => this.compute(day, tenantId));
  }

  private async compute(day: string, tenantId: string): Promise<BenchmarkDto> {
    const sector = await this.sector.get(day, () => this.loadSector());
    if (sector.size < MIN_SAMPLE) {
      // Muestra insuficiente: ni agregados ni cuántos operadores hay.
      return { available: false, sampleSize: 0 };
    }

    // Quien aún no entra en la muestra (sin contratos, demo…) se compara igual.
    const mine = sector.get(tenantId) ?? (await this.loadOwn(tenantId));
    const operators = [...sector.values()];
    const sqmVec = operators.flatMap((o) => (o.pricePerSqm == null ? [] : [o.pricePerSqm]));

    return {
      available: true,
      sampleSize: sampleBracket(sector.size),
      occupancy: computeMetric(
        operators.map((o) => o.occupancy),
        mine?.occupancy ?? 0,
        STEPS.occupancy,
      ),
      price: computeMetric(
        operators.map((o) => o.price),
        mine?.price ?? 0,
        STEPS.price,
      ),
      // €/m² sólo si su propio vector alcanza el mínimo y el tenant tiene dato.
      ...(sqmVec.length >= MIN_SAMPLE && mine?.pricePerSqm != null
        ? { pricePerSqm: computeMetric(sqmVec, mine.pricePerSqm, STEPS.pricePerSqm) }
        : {}),
    };
  }

  private async loadSector(): Promise<Map<string, OperatorValues>> {
    // Cargamos las units con un `select` MÍNIMO y agregamos en JS por tenant. A
    // escala de cientos de operadores × units es asumible.
    // Operadores con actividad real: al menos un contrato firmado (fuera las
    // cuentas de prueba recién creadas o con datos de demostración).
    const units = await this.admin.unit.findMany({
      where: {
        ...RENTABLE_UNIT_WHERE,
        tenant: {
          deletedAt: null,
          status: { in: ['active', 'trial'] },
          // Ni las demos de los comerciales ni las cuentas de la casa.
          billingExempt: false,
          contracts: {
            some: { signedAt: { not: null }, deletedAt: null, customer: { isTest: false } },
          },
        },
      },
      select: UNIT_SELECT,
    });
    return aggregate(units);
  }

  private async loadOwn(tenantId: string): Promise<OperatorValues | undefined> {
    const units = await this.admin.unit.findMany({
      where: { ...RENTABLE_UNIT_WHERE, tenantId },
      select: UNIT_SELECT,
    });
    return aggregate(units).get(tenantId);
  }
}

/** Un valor por operador para cada métrica. */
function aggregate(units: UnitRow[]): Map<string, OperatorValues> {
  const byTenant = new Map<string, TenantAgg>();
  for (const u of units) {
    let agg = byTenant.get(u.tenantId);
    if (!agg) {
      agg = { total: 0, occupied: 0, priceSum: 0, priceCount: 0, sqmSum: 0, sqmCount: 0 };
      byTenant.set(u.tenantId, agg);
    }
    agg.total += 1;
    if (u.status === 'occupied') agg.occupied += 1;
    const price = Number(u.basePriceMonthly);
    if (Number.isFinite(price)) {
      agg.priceSum += price;
      agg.priceCount += 1;
      const area = u.areaM2 == null ? 0 : Number(u.areaM2);
      if (Number.isFinite(area) && area > 0) {
        agg.sqmSum += price / area;
        agg.sqmCount += 1;
      }
    }
  }
  return new Map(
    [...byTenant].map(([id, agg]) => [
      id,
      {
        occupancy: (agg.occupied / agg.total) * 100,
        price: agg.priceCount > 0 ? agg.priceSum / agg.priceCount : 0,
        // €/m²: sólo con trasteros con superficie > 0.
        pricePerSqm: agg.sqmCount > 0 ? agg.sqmSum / agg.sqmCount : null,
      },
    ]),
  );
}
