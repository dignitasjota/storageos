import { nextContractCharge, type NextChargeContract } from '../next-charge';

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const day = (x: Date | undefined) => x?.toISOString().slice(0, 10);

const monthly = (over: Partial<NextChargeContract> = {}): NextChargeContract => ({
  billingIntervalMonths: 1,
  startDate: d('2025-01-10'),
  billingStartsOn: null,
  endDate: null,
  freeMonthsRemaining: 0,
  prepayDiscountPct: 0,
  coveredUntil: null,
  ...over,
});
const AMOUNTS = { rent: 60, insurance: 0 };

describe('nextContractCharge', () => {
  it('contrato activado hoy que factura desde el día 1: el mes en curso, esta noche', () => {
    const r = nextContractCharge(
      monthly({ billingStartsOn: d('2026-12-01'), coveredUntil: null }),
      AMOUNTS,
      d('2026-12-04'),
    );
    expect(day(r?.date)).toBe('2026-12-04');
    expect(day(r?.periodStart)).toBe('2026-12-01');
    expect(day(r?.periodEnd)).toBe('2026-12-31');
    expect(r?.amount).toBe(60);
  });

  it('con el mes en curso ya facturado: el día 1 del mes siguiente', () => {
    const r = nextContractCharge(
      monthly({ billingStartsOn: d('2026-12-01'), coveredUntil: d('2026-12-31') }),
      AMOUNTS,
      d('2026-12-04'),
    );
    expect(day(r?.date)).toBe('2027-01-01');
    expect(day(r?.periodStart)).toBe('2027-01-01');
    expect(r?.amount).toBe(60);
  });

  it('alta a mitad de mes sin primera factura: la parte de este mes', () => {
    const r = nextContractCharge(monthly({ startDate: d('2026-12-16') }), AMOUNTS, d('2026-12-16'));
    expect(day(r?.date)).toBe('2026-12-16');
    expect(day(r?.periodStart)).toBe('2026-12-16');
    expect(r?.amount).toBeCloseTo((60 * 16) / 31, 6);
  });

  it('alta a mitad de mes con la primera factura hasta fin de mes: el mes siguiente entero', () => {
    const r = nextContractCharge(
      monthly({ startDate: d('2026-12-16'), coveredUntil: d('2026-12-31') }),
      AMOUNTS,
      d('2026-12-16'),
    );
    expect(day(r?.date)).toBe('2027-01-01');
    expect(r?.amount).toBe(60);
  });

  it('primer pago con el mes siguiente (alta desde el día 20): salta ese mes', () => {
    const r = nextContractCharge(
      monthly({
        startDate: d('2026-12-22'),
        billingStartsOn: d('2027-02-01'),
        coveredUntil: d('2027-01-31'),
      }),
      AMOUNTS,
      d('2026-12-22'),
    );
    expect(day(r?.date)).toBe('2027-02-01');
    expect(r?.amount).toBe(60);
  });

  it('migrado que empieza a facturar a mitad del mes que viene: la parte, el día 1', () => {
    const r = nextContractCharge(
      monthly({ billingStartsOn: d('2027-01-16') }),
      AMOUNTS,
      d('2026-12-04'),
    );
    expect(day(r?.date)).toBe('2027-01-01');
    expect(day(r?.periodStart)).toBe('2027-01-16');
    expect(r?.amount).toBeCloseTo((60 * 16) / 31, 6);
  });

  it('mes gratis: el alquiler a 0 y la protección se cobra', () => {
    const r = nextContractCharge(
      monthly({ freeMonthsRemaining: 1, coveredUntil: d('2026-12-31') }),
      { rent: 60, insurance: 5 },
      d('2026-12-04'),
    );
    expect(r?.amount).toBe(5);
  });

  it('mes gratis: los días sueltos (alta o baja a mitad de mes) se cobran y no lo gastan', () => {
    const start = nextContractCharge(
      monthly({ freeMonthsRemaining: 1, startDate: d('2027-01-30') }),
      { rent: 62, insurance: 0 },
      d('2027-01-30'),
    );
    expect(start).toMatchObject({ amount: 4, freeMonth: false });
    const next = nextContractCharge(
      monthly({
        freeMonthsRemaining: 1,
        startDate: d('2027-01-30'),
        coveredUntil: d('2027-01-31'),
      }),
      { rent: 62, insurance: 0 },
      d('2027-01-30'),
    );
    expect(day(next?.periodEnd)).toBe('2027-02-28');
    expect(next).toMatchObject({ amount: 0, freeMonth: true });
    const leaving = nextContractCharge(
      monthly({
        freeMonthsRemaining: 1,
        coveredUntil: d('2026-12-31'),
        endDate: d('2027-01-15'),
      }),
      { rent: 62, insurance: 0 },
      d('2026-12-04'),
    );
    expect(leaving).toMatchObject({ amount: 30, freeMonth: false });
  });

  it('con la baja este mes y el mes ya facturado: no hay próxima factura', () => {
    const r = nextContractCharge(
      monthly({ endDate: d('2026-12-20'), coveredUntil: d('2026-12-20') }),
      AMOUNTS,
      d('2026-12-04'),
    );
    expect(r).toBeNull();
  });

  it('con la baja a mitad del mes siguiente: lo prorratea', () => {
    const r = nextContractCharge(
      monthly({ endDate: d('2027-01-15'), coveredUntil: d('2026-12-31') }),
      { rent: 62, insurance: 0 },
      d('2026-12-04'),
    );
    expect(day(r?.periodEnd)).toBe('2027-01-15');
    expect(r?.amount).toBeCloseTo(30, 6);
  });

  describe('prepago', () => {
    const annual = (over: Partial<NextChargeContract> = {}) =>
      monthly({ billingIntervalMonths: 12, prepayDiscountPct: 10, ...over });

    it('anual activado hoy desde el día 1 y sin facturar: este periodo, esta noche', () => {
      const r = nextContractCharge(
        annual({ billingStartsOn: d('2026-12-01') }),
        AMOUNTS,
        d('2026-12-04'),
      );
      expect(day(r?.date)).toBe('2026-12-04');
      expect(day(r?.periodStart)).toBe('2026-12-01');
      expect(day(r?.periodEnd)).toBe('2027-11-30');
      expect(r?.amount).toBeCloseTo(60 * 12 * 0.9, 6);
    });

    it('anual ya facturado: el siguiente, el día 1 del mes en que empieza', () => {
      const r = nextContractCharge(
        annual({ coveredUntil: d('2027-01-09') }),
        AMOUNTS,
        d('2026-12-04'),
      );
      expect(day(r?.periodStart)).toBe('2027-01-10');
      expect(day(r?.date)).toBe('2027-01-01');
    });

    it('semestral con el periodo que empieza más adelante este mes: sale ya', () => {
      const r = nextContractCharge(
        monthly({ billingIntervalMonths: 6, coveredUntil: d('2026-12-19') }),
        AMOUNTS,
        d('2026-12-04'),
      );
      expect(day(r?.periodStart)).toBe('2026-12-20');
      expect(day(r?.date)).toBe('2026-12-04');
      expect(r?.amount).toBe(360);
    });
  });
});
