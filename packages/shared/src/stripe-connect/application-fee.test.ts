import { describe, expect, it } from 'vitest';

import { SetTenantApplicationFeeSchema } from '../admin/catalog';

import { UpdatePlatformPaymentSettingsSchema } from './index';

describe('Porcentaje de comisión por cobro', () => {
  it('admite de 0 a 10 con dos decimales como mucho', () => {
    for (const v of [0, 2, 2.5, 1.25, 10]) {
      expect(UpdatePlatformPaymentSettingsSchema.safeParse({ applicationFeePct: v }).success).toBe(
        true,
      );
    }
  });

  it('rechaza más de dos decimales, fuera de rango y vacío', () => {
    for (const v of [1.239, -1, 10.01, undefined, null, '2']) {
      expect(UpdatePlatformPaymentSettingsSchema.safeParse({ applicationFeePct: v }).success).toBe(
        false,
      );
    }
  });

  it('la de un tenant admite null (vuelve a la general) y la misma regla', () => {
    expect(SetTenantApplicationFeeSchema.safeParse({ applicationFeePct: null }).success).toBe(true);
    expect(SetTenantApplicationFeeSchema.safeParse({ applicationFeePct: 1.5 }).success).toBe(true);
    expect(SetTenantApplicationFeeSchema.safeParse({ applicationFeePct: 1.555 }).success).toBe(
      false,
    );
  });
});
