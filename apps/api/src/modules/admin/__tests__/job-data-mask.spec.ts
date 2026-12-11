import { HIDDEN, maskJobData, maskReason } from '../job-data-mask';

describe('Datos de los trabajos fallidos', () => {
  it('deja los identificadores y tapa lo personal', () => {
    expect(
      maskJobData({
        tenantId: 'abc',
        communicationId: 'def',
        to: 'persona@dominio.com',
        html: '<a href="https://x/secreto">',
        recipientPhone: '+34600000000',
        scope: { customer: { name: 'Ana' } },
        refresh: true,
        fromName: null,
      }),
    ).toEqual({
      tenantId: 'abc',
      communicationId: 'def',
      to: HIDDEN,
      html: HIDDEN,
      recipientPhone: HIDDEN,
      scope: HIDDEN,
      refresh: true,
      fromName: null,
    });
  });

  it('quita correos y enlaces del motivo', () => {
    expect(maskReason('550 <ana@dominio.com> rechazado, ver https://a.test/x?t=1')).toBe(
      '550 <(email)> rechazado, ver (enlace)',
    );
  });
});
