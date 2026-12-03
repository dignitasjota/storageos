import { closeInsurancePeriods, switchInsurancePeriod } from '../insurance-periods';

import type { Prisma } from '@storageos/database';

const day = (s: string) => new Date(`${s}T00:00:00Z`);

function fakeTx(
  open: { id: string; startsOn: Date; insurancePlanId: string; monthlyPremium: number }[],
) {
  const tx = {
    contractInsurancePeriod: {
      findFirst: jest.fn().mockResolvedValue(open[0] ?? null),
      findMany: jest.fn().mockResolvedValue(open),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  return { tx, db: tx as unknown as Prisma.TransactionClient };
}

const plan = (id: string, premium: number) => ({
  id,
  name: `Plan ${id}`,
  monthlyPremium: premium,
  coverageAmount: 3000,
  taxRate: 21,
});

describe('insurance-periods', () => {
  it('cambiar de plan cierra el periodo el día antes y abre otro', async () => {
    const { tx, db } = fakeTx([
      { id: 'p1', startsOn: day('2026-01-01'), insurancePlanId: 'A', monthlyPremium: 5 },
    ]);
    await switchInsurancePeriod(db, {
      tenantId: 't',
      contractId: 'c',
      plan: plan('B', 8),
      effectiveOn: day('2026-03-16'),
      startsWithContract: false,
    });
    expect(tx.contractInsurancePeriod.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { endsOn: day('2026-03-15') },
    });
    expect(tx.contractInsurancePeriod.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        insurancePlanId: 'B',
        planName: 'Plan B',
        monthlyPremium: 8,
        startsOn: day('2026-03-16'),
        startsWithContract: false,
      }),
    });
  });

  it('el mismo plan con la misma prima no cambia nada', async () => {
    const { tx, db } = fakeTx([
      { id: 'p1', startsOn: day('2026-01-01'), insurancePlanId: 'A', monthlyPremium: 5 },
    ]);
    await switchInsurancePeriod(db, {
      tenantId: 't',
      contractId: 'c',
      plan: plan('A', 5),
      effectiveOn: day('2026-03-16'),
      startsWithContract: false,
    });
    expect(tx.contractInsurancePeriod.update).not.toHaveBeenCalled();
    expect(tx.contractInsurancePeriod.create).not.toHaveBeenCalled();
  });

  it('cambiar el mismo día que empezó borra el periodo anterior', async () => {
    const { tx, db } = fakeTx([
      { id: 'p1', startsOn: day('2026-03-16'), insurancePlanId: 'A', monthlyPremium: 5 },
    ]);
    await switchInsurancePeriod(db, {
      tenantId: 't',
      contractId: 'c',
      plan: null,
      effectiveOn: day('2026-03-16'),
      startsWithContract: false,
    });
    expect(tx.contractInsurancePeriod.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
    expect(tx.contractInsurancePeriod.create).not.toHaveBeenCalled();
  });

  it('en un borrador el plan nuevo sustituye al anterior desde el inicio', async () => {
    const { tx, db } = fakeTx([
      { id: 'p1', startsOn: day('2026-01-01'), insurancePlanId: 'A', monthlyPremium: 5 },
    ]);
    await switchInsurancePeriod(db, {
      tenantId: 't',
      contractId: 'c',
      plan: plan('B', 8),
      effectiveOn: day('2026-01-01'),
      startsWithContract: true,
    });
    expect(tx.contractInsurancePeriod.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
    expect(tx.contractInsurancePeriod.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ startsOn: day('2026-01-01'), startsWithContract: true }),
    });
  });

  it('al terminar el contrato se cierra en su último día (o se borra si no empezó)', async () => {
    const { tx, db } = fakeTx([
      { id: 'p1', startsOn: day('2026-01-01'), insurancePlanId: 'A', monthlyPremium: 5 },
      { id: 'p2', startsOn: day('2026-06-01'), insurancePlanId: 'A', monthlyPremium: 5 },
    ]);
    await closeInsurancePeriods(db, 'c', day('2026-04-30'));
    expect(tx.contractInsurancePeriod.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { endsOn: day('2026-04-30') },
    });
    expect(tx.contractInsurancePeriod.delete).toHaveBeenCalledWith({ where: { id: 'p2' } });
  });
});
