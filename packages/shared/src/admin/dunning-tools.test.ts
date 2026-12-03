import { describe, expect, it } from 'vitest';

import {
  DUNNING_TEMPLATE_STARTERS,
  DunningTemplateSchema,
  dunningTemplateUnknownVariables,
  fillDunningTemplate,
} from './dunning-tools';

describe('textos del escalado', () => {
  it('rellena las variables y quita el párrafo de la suspensión si no hay fecha', () => {
    const vars = {
      empresa: 'Trasteros Ribera',
      importe: '79,00 €',
      cuotas: 'una cuota',
      como_pagar: 'Por transferencia: IBAN ES12.',
      enlace: 'https://trasteros.pro/settings/saas-billing',
    };
    const withDate = fillDunningTemplate(DUNNING_TEMPLATE_STARTERS.reminder_1.body, {
      ...vars,
      fecha_suspension: '24 de diciembre de 2026',
    });
    expect(withDate).toContain('Trasteros Ribera');
    expect(withDate).toContain('se suspenderá el 24 de diciembre de 2026');
    expect(withDate).not.toMatch(/\{[a-z_]+\}/);
    const noDate = fillDunningTemplate(DUNNING_TEMPLATE_STARTERS.reminder_1.body, {
      ...vars,
      fecha_suspension: '',
    });
    expect(noDate).not.toContain('se suspenderá');
    expect(noDate).toContain('Si ya lo has pagado');
  });

  it('avisa de las variables que no existen', () => {
    expect(dunningTemplateUnknownVariables('Hola {empresa}, debes {deuda} {importe}')).toEqual([
      'deuda',
    ]);
    const bad = DunningTemplateSchema.safeParse({
      subject: 'Aviso {nombre}',
      body: 'Texto largo {importe}',
    });
    expect(bad.success).toBe(false);
    expect(DunningTemplateSchema.safeParse(DUNNING_TEMPLATE_STARTERS.manual).success).toBe(true);
  });
});
