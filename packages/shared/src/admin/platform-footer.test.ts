import { describe, expect, it } from 'vitest';

import { FooterHrefSchema, FooterLinkSchema } from './schemas';

describe('enlaces del pie de la web', () => {
  it('admite rutas, anclas, https, correo y teléfono', () => {
    for (const href of [
      '/precios',
      '#faq',
      '/#faq',
      'https://x.es',
      'mailto:a@b.es',
      'tel:+34600',
    ]) {
      expect(FooterHrefSchema.safeParse(href).success).toBe(true);
    }
  });

  it('rechaza lo que el navegador mandaría a otro dominio', () => {
    for (const href of ['//otro.com', '/\\otro.com', '/\t/otro.com', 'javascript:alert(1)']) {
      expect(FooterHrefSchema.safeParse(href).success).toBe(false);
    }
  });

  it('los errores salen en español', () => {
    const parsed = FooterLinkSchema.safeParse({ label: '', href: '/' });
    expect(parsed.error?.issues[0]?.message).toBe('Escribe el texto del enlace');
  });
});
