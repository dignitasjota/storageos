import { describe, expect, it } from 'vitest';

import {
  blogCouponCodes,
  blogFaqItems,
  isBlogCtaHref,
  isSitePathHref,
  signupBlock,
  splitBlogContent,
} from './content';
import { blogReadingMinutes, blogTableOfContents } from './toc';

const PLATFORM = { site: 'platform' } as const;

describe('blog de trasteros.pro (site: platform)', () => {
  it('acepta rutas de la web y enlaces externos, no `web:` ni `//otra-web`', () => {
    expect(isSitePathHref('/register')).toBe(true);
    expect(isSitePathHref('/#contacto')).toBe(true);
    expect(isSitePathHref('/funcionalidades/reserva-online')).toBe(true);
    expect(isSitePathHref('//evil.example')).toBe(false);
    expect(isSitePathHref('/\\evil.example')).toBe(false);
    expect(isSitePathHref('javascript:alert(1)')).toBe(false);
    expect(isBlogCtaHref('web:reservar', 'platform')).toBe(false);
    expect(isBlogCtaHref('https://ejemplo.es', 'platform')).toBe(true);
    // En el blog del negocio, las rutas sueltas no valen.
    expect(isBlogCtaHref('/register', 'tenant')).toBe(false);
  });

  it('lee la tarjeta, el botón, el alta, el cupón, el formulario y los widgets', () => {
    const md = [
      'Intro',
      '[[tarjeta: Prueba gratis | Sin tarjeta | Empezar | /register | todos]]',
      '[[boton: Ver precios | /precios]]',
      '[[alta: Quiero el Pro | pro]]',
      '[[alta: Empezar | todos]]',
      '[[cupon: bienvenida]]',
      '[[formulario: ¿Hablamos?]]',
      '[[planes]]',
      '[[calculadora]]',
    ].join('\n');
    const blocks = splitBlogContent(md, PLATFORM);
    expect(blocks.map((b) => b.type)).toEqual([
      'markdown',
      'cta_card',
      'button',
      'signup',
      'signup',
      'coupon',
      'lead_form',
      'platform_widget',
      'platform_widget',
    ]);
    expect(blocks[1]).toMatchObject({ href: '/register', price: '*' });
    expect(blocks[3]).toEqual({ type: 'signup', label: 'Quiero el Pro', plan: 'pro' });
    expect(blocks[4]).toEqual({ type: 'signup', label: 'Empezar', plan: null });
    expect(blocks[5]).toEqual({ type: 'coupon', code: 'BIENVENIDA' });
    expect(blocks[7]).toEqual({ type: 'platform_widget', widget: 'planes' });
    expect(blocks[8]).toEqual({ type: 'platform_widget', widget: 'calculadora' });
  });

  it('lo del negocio (reservar, contactar, tamaños, locales, `web:`) se queda como texto', () => {
    const md = [
      '[[reservar: Reservar | 0190a4a8-1d2e-7c3b-9f00-000000000001 | todos]]',
      '[[contactar]]',
      '[[tamanos]]',
      '[[locales]]',
      '[[boton: Reservar | web:reservar]]',
    ].join('\n');
    const blocks = splitBlogContent(md, PLATFORM);
    expect(blocks).toEqual([{ type: 'markdown', text: md }]);
  });

  it('el blog del negocio no lee lo de la plataforma (sin cambios para los negocios)', () => {
    const md = '[[alta: Empezar | pro]]\n[[planes]]\n[[tarjeta: T | x | B | /register | no]]';
    expect(splitBlogContent(md)).toEqual([{ type: 'markdown', text: md }]);
    // `[[calculadora]]` sigue siendo la de espacio en el negocio.
    expect(splitBlogContent('[[calculadora]]')).toEqual([
      { type: 'widget', widget: 'calculadora' },
    ]);
  });

  it('escribe el alta y vuelve a leerla', () => {
    expect(signupBlock('Quiero | el Pro]', 'pro')).toBe('[[alta: Quiero el Pro | pro]]');
    expect(signupBlock('Empezar', null)).toBe('[[alta: Empezar | todos]]');
    expect(splitBlogContent(signupBlock('Empezar', 'basic'), PLATFORM)).toEqual([
      { type: 'signup', label: 'Empezar', plan: 'basic' },
    ]);
  });

  it('cupones, preguntas, índice y lectura con la sintaxis de la plataforma', () => {
    const md = [
      '## Uno',
      'Texto con varias palabras para leer.',
      '## Dos',
      '[[cupon: VERANO]]',
      '## Tres',
      '[[alta: Empezar con el plan Pro de TrasterOS | pro]]',
      '[[preguntas]]',
      '? ¿Hay permanencia?',
      'No.',
      '[[/preguntas]]',
    ].join('\n');
    expect(blogCouponCodes(md, PLATFORM)).toEqual(['VERANO']);
    expect(blogFaqItems(md, PLATFORM)).toEqual([{ question: '¿Hay permanencia?', answer: 'No.' }]);
    expect(blogTableOfContents(md, PLATFORM).map((h) => h.id)).toEqual(['uno', 'dos', 'tres']);
    // El texto del botón de alta no cuenta como lectura.
    expect(blogReadingMinutes(md, PLATFORM)).toBe(1);
  });
});
