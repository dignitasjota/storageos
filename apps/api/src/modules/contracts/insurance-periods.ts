import type { Prisma } from '@storageos/database';

/**
 * Periodos de seguro de un contrato (`contract_insurance_periods`). Se
 * escriben al poner, cambiar o quitar el seguro y al terminar el contrato, en
 * la misma transacción que el cambio del contrato.
 */

const DAY = 86_400_000;

/** Lo que hace falta del plan para congelarlo en el periodo. */
export const INSURANCE_PLAN_SNAPSHOT_SELECT = {
  id: true,
  name: true,
  monthlyPrice: true,
  coverageAmount: true,
  taxRate: true,
} as const;

export function insuranceSnapshot(plan: {
  id: string;
  name: string;
  monthlyPrice: Prisma.Decimal | number;
  coverageAmount: Prisma.Decimal | number;
  taxRate: Prisma.Decimal | number;
}): InsurancePlanSnapshot {
  return {
    id: plan.id,
    name: plan.name,
    monthlyPremium: Number(plan.monthlyPrice),
    coverageAmount: Number(plan.coverageAmount),
    taxRate: Number(plan.taxRate),
  };
}

export interface InsurancePlanSnapshot {
  id: string;
  name: string;
  /** Prima congelada en el contrato. */
  monthlyPremium: number;
  coverageAmount: number;
  taxRate: number;
}

/**
 * Cierra el periodo abierto el día anterior a `effectiveOn` y, con plan, abre
 * uno nuevo desde `effectiveOn`. Un periodo que se cerraría antes de empezar
 * (cambio el mismo día o antes de que empiece el contrato) se borra. Si el plan
 * y la prima no cambian, no hace nada.
 */
export async function switchInsurancePeriod(
  tx: Prisma.TransactionClient,
  args: {
    tenantId: string;
    contractId: string;
    plan: InsurancePlanSnapshot | null;
    effectiveOn: Date;
    /** El nuevo periodo empieza con el contrato (alta o borrador). */
    startsWithContract: boolean;
  },
): Promise<void> {
  const open = await tx.contractInsurancePeriod.findFirst({
    where: { contractId: args.contractId, endsOn: null },
  });
  if (
    open &&
    args.plan &&
    open.insurancePlanId === args.plan.id &&
    Number(open.monthlyPremium) === args.plan.monthlyPremium
  ) {
    return;
  }
  if (open) {
    await closePeriod(
      tx,
      open,
      new Date(args.effectiveOn.getTime() - DAY),
      args.startsWithContract,
    );
  }
  if (!args.plan) return;
  await tx.contractInsurancePeriod.create({
    data: {
      tenantId: args.tenantId,
      contractId: args.contractId,
      insurancePlanId: args.plan.id,
      planName: args.plan.name,
      monthlyPremium: args.plan.monthlyPremium,
      coverageAmount: args.plan.coverageAmount,
      taxRate: args.plan.taxRate,
      startsOn: args.effectiveOn,
      startsWithContract: args.startsWithContract,
    },
  });
}

/** Cierra el seguro de un contrato que termina: el último día cubierto es `lastDay`. */
export async function closeInsurancePeriods(
  tx: Prisma.TransactionClient,
  contractId: string,
  lastDay: Date,
): Promise<void> {
  // También los que ya tenían fin más allá (seguro dado de baja a fin de mes).
  const open = await tx.contractInsurancePeriod.findMany({
    where: { contractId, OR: [{ endsOn: null }, { endsOn: { gt: lastDay } }] },
  });
  for (const p of open) await closePeriod(tx, p, lastDay, false);
}

/** Deshace una baja del seguro que aún no se ha cumplido: el periodo sigue abierto. */
export async function reopenInsurancePeriod(
  tx: Prisma.TransactionClient,
  contractId: string,
  endsOn: Date,
): Promise<void> {
  await tx.contractInsurancePeriod.updateMany({
    where: { contractId, endsOn },
    data: { endsOn: null },
  });
}

async function closePeriod(
  tx: Prisma.TransactionClient,
  period: { id: string; startsOn: Date },
  lastDay: Date,
  /** Cambio antes de firmar: el periodo anterior no llegó a cubrir nada. */
  replaceFromStart: boolean,
): Promise<void> {
  if (replaceFromStart || lastDay < period.startsOn) {
    await tx.contractInsurancePeriod.delete({ where: { id: period.id } });
    return;
  }
  await tx.contractInsurancePeriod.update({
    where: { id: period.id },
    data: { endsOn: lastDay },
  });
}
