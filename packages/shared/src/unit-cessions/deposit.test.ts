import { describe, expect, it } from 'vitest';

import {
  CreateUnitCessionSchema,
  EndUnitCessionSchema,
  UpdateUnitCessionDepositSchema,
  cessionDepositHeld,
  cessionDepositIssue,
  cessionDepositKept,
  cessionDepositStatus,
} from './index';

const base = { amount: 100, receivedOn: null, returnedOn: null, returnedAmount: null };

describe('cessionDepositStatus', () => {
  it('sin importe o a cero, sin fianza', () => {
    expect(cessionDepositStatus({ ...base, amount: null })).toBe('none');
    expect(cessionDepositStatus({ ...base, amount: 0 })).toBe('none');
  });

  it('con importe y sin recibir, pendiente; recibida, en tu poder', () => {
    expect(cessionDepositStatus(base)).toBe('pending');
    expect(cessionDepositStatus({ ...base, receivedOn: '2026-12-03' })).toBe('received');
    expect(cessionDepositHeld({ ...base, receivedOn: '2026-12-03' })).toBe(100);
    expect(cessionDepositHeld(base)).toBe(0);
  });

  it('devuelta entera o en parte', () => {
    const received = { ...base, receivedOn: '2026-12-03', returnedOn: '2026-12-05' };
    expect(cessionDepositStatus(received)).toBe('returned');
    expect(cessionDepositStatus({ ...received, returnedAmount: 100 })).toBe('returned');
    expect(cessionDepositStatus({ ...received, returnedAmount: 60.5 })).toBe('partially_returned');
    expect(cessionDepositKept({ ...received, returnedAmount: 60.5 })).toBe(39.5);
    expect(cessionDepositHeld({ ...received, returnedAmount: 60.5 })).toBe(0);
  });
});

describe('cessionDepositIssue', () => {
  const today = '2026-12-07';
  it('acepta una fianza coherente', () => {
    expect(cessionDepositIssue(base, today)).toBeNull();
    expect(
      cessionDepositIssue(
        { ...base, receivedOn: '2026-12-01', returnedOn: today, returnedAmount: 40 },
        today,
      ),
    ).toBeNull();
  });

  it('rechaza lo incoherente', () => {
    const code = (d: Partial<typeof base> & Record<string, unknown>) =>
      cessionDepositIssue({ ...base, ...d } as never, today)?.code;
    expect(code({ amount: null, receivedOn: '2026-12-01' })).toBe('deposit_amount_required');
    expect(code({ receivedOn: '2026-12-08' })).toBe('deposit_date_in_future');
    expect(code({ receivedOn: '2026-12-01', returnedOn: '2026-12-08' })).toBe(
      'deposit_date_in_future',
    );
    expect(code({ returnedOn: '2026-12-05' })).toBe('deposit_not_received');
    expect(code({ receivedOn: '2026-12-05', returnedOn: '2026-12-01' })).toBe(
      'deposit_returned_before_received',
    );
    expect(code({ receivedOn: '2026-12-01', returnedAmount: 10 })).toBe(
      'deposit_returned_on_required',
    );
    expect(code({ receivedOn: '2026-12-01', returnedOn: today, returnedAmount: 100.01 })).toBe(
      'deposit_returned_too_much',
    );
  });
});

describe('esquemas de la fianza', () => {
  it('ceder con fianza recibida exige el importe y como mucho dos decimales', () => {
    const ok = CreateUnitCessionSchema.safeParse({
      holderName: 'Ana',
      months: 3,
      depositAmount: 100,
      depositReceivedOn: '2026-12-03',
    });
    expect(ok.success).toBe(true);
    expect(
      CreateUnitCessionSchema.safeParse({
        holderName: 'Ana',
        months: 3,
        depositReceivedOn: '2026-12-03',
      }).success,
    ).toBe(false);
    expect(
      CreateUnitCessionSchema.safeParse({ holderName: 'Ana', months: 3, depositAmount: 10.555 })
        .success,
    ).toBe(false);
    expect(
      CreateUnitCessionSchema.safeParse({ holderName: 'Ana', months: 3, depositAmount: -1 })
        .success,
    ).toBe(false);
    expect(
      CreateUnitCessionSchema.safeParse({ holderName: 'Ana', months: 3, depositAmount: 100_001 })
        .success,
    ).toBe(false);
  });

  it('al terminar, lo devuelto exige el día', () => {
    expect(EndUnitCessionSchema.safeParse({ depositReturnedAmount: 50 }).success).toBe(false);
    expect(
      EndUnitCessionSchema.safeParse({ depositReturnedOn: '2026-12-05', depositReturnedAmount: 50 })
        .success,
    ).toBe(true);
  });

  it('editar la fianza pide al menos un campo y admite vaciar', () => {
    expect(UpdateUnitCessionDepositSchema.safeParse({}).success).toBe(false);
    expect(UpdateUnitCessionDepositSchema.safeParse({ amount: null }).success).toBe(true);
    expect(UpdateUnitCessionDepositSchema.safeParse({ receivedOn: '2026-02-30' }).success).toBe(
      false,
    );
  });
});
