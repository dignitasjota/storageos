import { describe, expect, it } from 'vitest';

import {
  consentCategories,
  consentFromCategories,
  consentModeState,
  isAdCookieName,
  migrateLegacyConsent,
  NO_CONSENT,
  parseTenantConsent,
} from './tenant-consent';

describe('permiso de cookies por categorías', () => {
  it('ida y vuelta de las cuatro combinaciones', () => {
    for (const analytics of [true, false])
      for (const ads of [true, false])
        expect(consentCategories(consentFromCategories({ analytics, ads }))).toEqual({
          analytics,
          ads,
        });
  });

  it('sin elección, nada', () => {
    expect(consentCategories(null)).toEqual(NO_CONSENT);
    expect(parseTenantConsent('otra cosa')).toBeNull();
  });

  it('lo aceptado con el aviso antiguo no vale para publicidad: se pregunta otra vez', () => {
    expect(migrateLegacyConsent('all')).toBeNull();
    expect(migrateLegacyConsent('necessary')).toBe('necessary');
  });

  it('Consent Mode v2: cuatro estados, cada categoría por su lado', () => {
    expect(consentModeState({ analytics: true, ads: false })).toEqual({
      analytics_storage: 'granted',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    });
    expect(Object.values(consentModeState({ analytics: true, ads: true }))).toEqual(
      Array(4).fill('granted'),
    );
  });

  it('cookies de publicidad de Google', () => {
    expect(['_gcl_au', '_gcl_aw', '_gac_UA-1'].every(isAdCookieName)).toBe(true);
    expect(isAdCookieName('_ga')).toBe(false);
  });
});
