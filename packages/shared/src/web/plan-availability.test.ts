import { describe, expect, it } from 'vitest';

import { inlineLinkTargets, parseInlineLinks, stripInlineLinks } from './inline-links';
import { featureAvailability, featureAvailabilitySentence } from './plan-availability';

// Los planes públicos como los devuelve el catálogo: sin funciones guardadas,
// se usan las del mapa en código (las mismas que el gating).
const PLANS = [
  { slug: 'basic', name: 'Basic' },
  { slug: 'starter', name: 'Starter' },
  { slug: 'pro', name: 'Pro' },
  { slug: 'administrador', name: 'Administrador' },
];

describe('featureAvailability', () => {
  it('dice qué planes la incluyen y en cuáles es complemento', () => {
    const a = featureAvailability('access_control', PLANS)!;
    expect(a.includedIn).toEqual(['Starter', 'Pro', 'Administrador']);
    expect(a.extra).toEqual({ name: 'Control de accesos', priceMonthly: 15, plans: ['Basic'] });
    expect(featureAvailabilitySentence(a, PLANS)).toBe(
      'Incluido en Starter, Pro y Administrador; en Basic, complemento de 15 € al mes.',
    );
  });

  it('una función solo de complemento se contrata en cualquier plan', () => {
    const a = featureAvailability('housing', PLANS)!;
    expect(a.includedIn).toEqual([]);
    expect(featureAvailabilitySentence(a, PLANS)).toBe(
      'Complemento de 15 € al mes, en cualquier plan.',
    );
  });

  it('una función que solo está en un plan y no se vende suelta', () => {
    const a = featureAvailability('multi_owner', PLANS)!;
    expect(a.extra).toBeNull();
    expect(featureAvailabilitySentence(a, PLANS)).toBe('Incluido en Administrador.');
  });

  it('usa las funciones guardadas en el catálogo antes que el mapa en código', () => {
    const plans = [
      { slug: 'basic', name: 'Basic', tenantFeatures: ['sepa'] },
      { slug: 'pro', name: 'Pro', tenantFeatures: ['sepa'] },
    ];
    const a = featureAvailability('sepa', plans)!;
    expect(featureAvailabilitySentence(a, plans)).toBe('Incluido en todos los planes.');
  });

  it('sin planes que la incluyan ni complemento, no hay frase', () => {
    expect(featureAvailability('seo_advanced', PLANS, [])).toBeNull();
  });
});

describe('parseInlineLinks', () => {
  it('separa el texto y los enlaces internos', () => {
    expect(parseInlineLinks('Lo ves en tu [área de clientes](/funcionalidades/portal).')).toEqual([
      { text: 'Lo ves en tu ' },
      { text: 'área de clientes', href: '/funcionalidades/portal' },
      { text: '.' },
    ]);
  });

  it('no convierte en enlace otras webs ni rutas con doble barra', () => {
    const text = 'Ver [esto](https://otra.com) y [aquello](//otra.com).';
    expect(parseInlineLinks(text)).toEqual([{ text }]);
  });

  it('quita las marcas y devuelve las rutas', () => {
    const text = '[Veri*Factu](/a) y [cobros](/b)';
    expect(stripInlineLinks(text)).toBe('Veri*Factu y cobros');
    expect(inlineLinkTargets(text)).toEqual(['/a', '/b']);
  });
});
