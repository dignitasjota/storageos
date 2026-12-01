import { contractEndingSoonPush } from '../push.service';

describe('contractEndingSoonPush', () => {
  it('en español, con el trastero y la fecha larga', () => {
    expect(
      contractEndingSoonPush({ locale: 'es', unitCode: 'A12', endDate: '2026-12-15' }),
    ).toEqual({
      title: 'Tu contrato vence pronto',
      body: 'El alquiler del trastero A12 termina el 15 de diciembre de 2026. Si quieres seguir, escríbenos desde tu área de clientes.',
      url: '/portal/consume?tab=contratos',
    });
  });

  it('en inglés para quien tiene el área de clientes en inglés', () => {
    const p = contractEndingSoonPush({ locale: 'en', unitCode: 'A12', endDate: '2026-12-15' });
    expect(p.title).toBe('Your contract ends soon');
    expect(p.body).toBe(
      'Your rental of unit A12 ends on 15 December 2026. If you want to stay, contact us from your customer area.',
    );
  });

  it('sin trastero ni fecha, texto genérico; idioma desconocido = español', () => {
    const p = contractEndingSoonPush({ locale: null, unitCode: null, endDate: null });
    expect(p.body).toBe(
      'Tu alquiler termina en breve. Si quieres seguir, escríbenos desde tu área de clientes.',
    );
  });
});
