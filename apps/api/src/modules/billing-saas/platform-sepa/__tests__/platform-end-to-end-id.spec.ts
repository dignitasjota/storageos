import { platformEndToEndId } from '../platform-sepa-remittance.service';

describe('platformEndToEndId', () => {
  const period = new Date('2026-10-31T00:00:00Z');
  const tenantId = '0190a2b3-c4d5-7e6f-8a9b-0c1d2e3fab12';

  it('primer adeudo: prefijo, slug, final del id del tenant y fecha', () => {
    expect(platformEndToEndId('garcia', tenantId, period, 0)).toBe('E2E-garcia-3FAB12-20261031');
  });

  it('un slug largo se recorta sin perder el tenant ni la fecha', () => {
    const id = platformEndToEndId('trasteros-garcia-y-asociados', tenantId, period, 0);
    expect(id.length).toBe(35);
    expect(id.endsWith('-3FAB12-20261031')).toBe(true);
  });

  it('dos tenants con el mismo principio de slug no coinciden', () => {
    const a = platformEndToEndId('trasteros-madrid-norte', tenantId, period, 0);
    const b = platformEndToEndId(
      'trasteros-madrid-sur',
      '0190a2b3-c4d5-7e6f-8a9b-0c1d2e3f9999',
      period,
      0,
    );
    expect(a).not.toBe(b);
  });

  it('reintento tras una devolución: sufijo -R<n> sin pasar de 35 caracteres', () => {
    const id = platformEndToEndId('una-empresa-con-un-slug-muy-largo', tenantId, period, 12);
    expect(id.length).toBeLessThanOrEqual(35);
    expect(id.endsWith('-20261031-R12')).toBe(true);
    expect(id).not.toBe(
      platformEndToEndId('una-empresa-con-un-slug-muy-largo', tenantId, period, 1),
    );
  });

  it('quita los caracteres que SEPA no admite', () => {
    expect(platformEndToEndId('garcía_y_hijos', tenantId, period, 0)).toBe(
      'E2E-garcayhijos-3FAB12-20261031',
    );
  });
});
