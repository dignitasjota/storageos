import { resolvePayVia } from '../pay-via';

const card = { type: 'card', isDefault: true, last4: '4242', brand: 'visa' };
const mandate = { ibanLast4: '1332' };

describe('resolvePayVia', () => {
  it('solo con un mandato SEPA firmado: domiciliación, automática', () => {
    expect(resolvePayVia({ autoChargeOnIssue: false, methods: [], mandate })).toEqual({
      via: 'sepa_mandate',
      method: null,
      last4: '1332',
      automatic: true,
    });
  });

  it('con tarjeta y cobro automático: la tarjeta', () => {
    const r = resolvePayVia({ autoChargeOnIssue: true, methods: [card], mandate });
    expect(r.via).toBe('card');
    expect(r.automatic).toBe(true);
  });

  it('con tarjeta sin cobro automático y mandato: manda la remesa', () => {
    const r = resolvePayVia({ autoChargeOnIssue: false, methods: [card], mandate });
    expect(r.via).toBe('sepa_mandate');
    expect(r.automatic).toBe(true);
  });

  it('con tarjeta sin cobro automático ni mandato: guardada, a mano', () => {
    const r = resolvePayVia({ autoChargeOnIssue: false, methods: [card], mandate: null });
    expect(r.via).toBe('card');
    expect(r.automatic).toBe(false);
  });

  it('sin nada: a mano', () => {
    expect(resolvePayVia({ autoChargeOnIssue: true, methods: [], mandate: null }).via).toBeNull();
  });
});
