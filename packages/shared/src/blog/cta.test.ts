import { describe, expect, it } from 'vitest';

import { blogCampaign, blogCouponCodes, ctaBlock, splitBlogContent } from './content';
import { BlogLeadSchema, DEFAULT_BLOG_SETTINGS, parseBlogSettings } from './cta';
import { blogReadableText } from './toc';

const UT = '01a23782-c418-702f-8eef-cd2e58fe5abf';

describe('llamadas a la acción', () => {
  it('lee cada bloque', () => {
    const md = [
      '[[tarjeta: ¿Te mudas? | Guarda tus cosas | Reservar | web:reservar | todos]]',
      '[[tarjeta: Sin precio | | Ver | https://x.com]]',
      `[[reservar: Reservar el mediano | ${UT} | centro-norte]]`,
      `[[reservar: Mediano | ${UT}]]`,
      '[[cupon: verano25]]',
      '[[contactar]]',
      '[[contactar: centro-norte]]',
      '[[formulario: Te llamamos]]',
      '[[formulario]]',
    ].join('\n');
    expect(splitBlogContent(md)).toEqual([
      {
        type: 'cta_card',
        title: '¿Te mudas?',
        text: 'Guarda tus cosas',
        label: 'Reservar',
        href: 'web:reservar',
        price: '*',
      },
      {
        type: 'cta_card',
        title: 'Sin precio',
        text: null,
        label: 'Ver',
        href: 'https://x.com',
        price: null,
      },
      {
        type: 'book_size',
        label: 'Reservar el mediano',
        unitTypeId: UT,
        facilitySlug: 'centro-norte',
      },
      { type: 'book_size', label: 'Mediano', unitTypeId: UT, facilitySlug: null },
      { type: 'coupon', code: 'VERANO25' },
      { type: 'contact', facilitySlug: null },
      { type: 'contact', facilitySlug: 'centro-norte' },
      { type: 'lead_form', title: 'Te llamamos' },
      { type: 'lead_form', title: null },
    ]);
  });
  it('mal escritas se quedan como texto', () => {
    for (const line of [
      '[[tarjeta: Sin botón | x | | web:reservar]]',
      '[[tarjeta: T | x | B | javascript:alert(1)]]',
      '[[tarjeta: T | x | B | web:reservar | ../admin]]',
      '[[reservar: B | no-es-un-id]]',
      '[[cupon: con espacios]]',
      '[[contactar: ../x]]',
    ]) {
      expect(splitBlogContent(line)[0]!.type).toBe('markdown');
    }
  });
  it('se genera y se vuelve a leer igual', () => {
    const blocks = [
      {
        type: 'cta_card' as const,
        title: 'A | b',
        text: 'Texto\ncon salto',
        label: 'Ir]',
        href: 'web:precios',
        price: 'centro',
      },
      { type: 'book_size' as const, label: 'X', unitTypeId: UT, facilitySlug: null },
      { type: 'contact' as const, facilitySlug: 'centro' },
      { type: 'lead_form' as const, title: null },
    ];
    expect(splitBlogContent(blocks.map(ctaBlock).join('\n'))).toEqual([
      { ...blocks[0], title: 'A b', text: 'Texto con salto', label: 'Ir' },
      blocks[1],
      blocks[2],
      blocks[3],
    ]);
  });
  it('no cuentan como texto', () => {
    expect(
      blogReadableText(
        'Hola\n[[tarjeta: Mucho texto aquí | Más texto | Botón | web:reservar]]',
      ).trim(),
    ).toBe('Hola');
  });
  it('códigos y campaña', () => {
    expect(blogCouponCodes('[[cupon: a1]]\n[[cupon: A1]]\n[[cupon: B2]]')).toEqual(['A1', 'B2']);
    expect(blogCampaign('mi-entrada')).toBe('blog-mi-entrada');
  });
});

describe('ajustes del blog', () => {
  it('completa lo que falta y descarta lo que no vale', () => {
    expect(parseBlogSettings(null)).toEqual(DEFAULT_BLOG_SETTINGS);
    expect(parseBlogSettings({ mobileBar: false, endCta: { enabled: false } })).toEqual({
      endCta: { ...DEFAULT_BLOG_SETTINGS.endCta, enabled: false },
      mobileBar: false,
    });
    expect(parseBlogSettings({ endCta: { href: 'javascript:x' } }).endCta).toEqual(
      DEFAULT_BLOG_SETTINGS.endCta,
    );
  });
});

describe('formulario de una entrada', () => {
  const base = { name: 'Ana', acceptPrivacy: true as const };
  it('pide teléfono o email', () => {
    expect(BlogLeadSchema.safeParse(base).success).toBe(false);
    expect(BlogLeadSchema.safeParse({ ...base, email: 'a@b.es' }).success).toBe(true);
    expect(BlogLeadSchema.safeParse({ ...base, phone: '600 111 222' }).success).toBe(true);
    expect(BlogLeadSchema.safeParse({ ...base, phone: '12' }).success).toBe(false);
  });
});
