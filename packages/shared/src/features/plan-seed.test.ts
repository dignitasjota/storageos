import { describe, expect, it } from 'vitest';

import { expandIncludedFeatures, isSeededPlanSlug, mergeSeededPlanFeatures } from './index';

describe('mergeSeededPlanFeatures (arranque de cada despliegue)', () => {
  const code = ['sepa', 'cameras'];

  it('plan sin funciones guardadas: se rellena con las del código', () => {
    expect(mergeSeededPlanFeatures({ tenantFeatures: [], seededFeatures: [] }, code)).toEqual({
      tenantFeatures: ['sepa', 'cameras'],
      seededFeatures: ['sepa', 'cameras'],
    });
    expect(mergeSeededPlanFeatures({ tenantFeatures: null, seededFeatures: null }, code)).toEqual({
      tenantFeatures: ['sepa', 'cameras'],
      seededFeatures: ['sepa', 'cameras'],
    });
  });

  it('lo editado en el panel no se toca: una función quitada no vuelve', () => {
    // El dueño quitó «cameras» y añadió «housing».
    expect(
      mergeSeededPlanFeatures({ tenantFeatures: ['sepa', 'housing'], seededFeatures: code }, code),
    ).toBeNull();
  });

  it('una función nueva del código se añade una vez sin quitar lo editado', () => {
    const next = mergeSeededPlanFeatures(
      { tenantFeatures: ['sepa', 'housing'], seededFeatures: code },
      [...code, 'multi_owner'],
    );
    expect(next).toEqual({
      tenantFeatures: ['sepa', 'housing', 'multi_owner'],
      seededFeatures: ['sepa', 'cameras', 'multi_owner'],
    });
    // Si después el dueño la quita, el siguiente despliegue no la vuelve a poner.
    expect(
      mergeSeededPlanFeatures(
        { tenantFeatures: ['sepa', 'housing'], seededFeatures: next!.seededFeatures },
        [...code, 'multi_owner'],
      ),
    ).toBeNull();
  });

  it('sin memoria de lo sembrado no añade nada (lo guardado se da por editado)', () => {
    expect(mergeSeededPlanFeatures({ tenantFeatures: ['sepa'], seededFeatures: [] }, code)).toEqual(
      { tenantFeatures: ['sepa'], seededFeatures: ['sepa', 'cameras'] },
    );
  });

  it('planes sin funciones de serie (Free, Basic) no se tocan', () => {
    expect(mergeSeededPlanFeatures({ tenantFeatures: [], seededFeatures: [] }, [])).toBeNull();
  });

  it('una función que el código quita no se quita del plan', () => {
    expect(
      mergeSeededPlanFeatures({ tenantFeatures: ['sepa', 'cameras'], seededFeatures: code }, [
        'sepa',
      ]),
    ).toEqual({ tenantFeatures: ['sepa', 'cameras'], seededFeatures: ['sepa'] });
  });
});

describe('expandIncludedFeatures', () => {
  it('SEO Avanzado trae SEO local', () => {
    expect(expandIncludedFeatures(['seo_advanced']).sort()).toEqual(['local_seo', 'seo_advanced']);
    expect(expandIncludedFeatures(['sepa'])).toEqual(['sepa']);
  });
});

describe('isSeededPlanSlug', () => {
  it('reconoce los planes de serie', () => {
    expect(isSeededPlanSlug('pro')).toBe(true);
    expect(isSeededPlanSlug('basic')).toBe(true);
    expect(isSeededPlanSlug('plan-a-medida')).toBe(false);
    expect(isSeededPlanSlug('constructor')).toBe(false);
  });
});
