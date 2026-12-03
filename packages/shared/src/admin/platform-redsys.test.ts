import { describe, expect, it } from 'vitest';

import { PlatformRedsysOrdersQuerySchema, redsysCardExpiry } from './platform-redsys';

describe('redsysCardExpiry', () => {
  it('vale hasta el último día del mes de la tarjeta', () => {
    expect(redsysCardExpiry(2, 2028, '2027-12-01')).toMatchObject({
      expiresOn: '2028-02-29',
      state: 'ok',
    });
    expect(redsysCardExpiry(12, 2026, '2026-12-31')).toEqual({
      expiresOn: '2026-12-31',
      daysLeft: 0,
      state: 'soon',
    });
  });

  it('avisa 30 días antes y la da por caducada al día siguiente', () => {
    expect(redsysCardExpiry(3, 2027, '2027-03-01')?.state).toBe('soon');
    expect(redsysCardExpiry(3, 2027, '2027-03-01')?.daysLeft).toBe(30);
    expect(redsysCardExpiry(3, 2027, '2027-02-28')?.state).toBe('ok');
    expect(redsysCardExpiry(3, 2027, '2027-04-01')).toMatchObject({
      daysLeft: -1,
      state: 'expired',
    });
  });

  it('sin caducidad válida no dice nada', () => {
    expect(redsysCardExpiry(null, 2027, '2027-01-01')).toBeNull();
    expect(redsysCardExpiry(13, 2027, '2027-01-01')).toBeNull();
    expect(redsysCardExpiry(5, 27, '2027-01-01')).toBeNull();
    expect(redsysCardExpiry(5, 2027, 'hoy')).toBeNull();
  });
});

describe('PlatformRedsysOrdersQuerySchema', () => {
  it('acepta los filtros y pone 25 por página', () => {
    expect(PlatformRedsysOrdersQuerySchema.parse({ status: 'unanswered', kind: 'auto' })).toEqual({
      status: 'unanswered',
      kind: 'auto',
      limit: 25,
    });
    expect(PlatformRedsysOrdersQuerySchema.safeParse({ status: 'otro' }).success).toBe(false);
    expect(PlatformRedsysOrdersQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });
});
