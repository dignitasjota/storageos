import {
  buildContactFormToken,
  contactFormKey,
  contactFormTokenState,
} from '../contact-form-token';

describe('sello de los formularios de la web', () => {
  const key = contactFormKey('clave-de-prueba');
  const now = 1_800_000_000_000;
  const token = buildContactFormToken(key, now);

  it('distingue a quien tarda lo normal de quien envía al instante', () => {
    expect(contactFormTokenState(key, token, now + 500)).toBe('too_fast');
    expect(contactFormTokenState(key, token, now + 30_000)).toBe('ok');
  });

  it('no admite sellos manipulados, de otra clave o muy viejos', () => {
    expect(contactFormTokenState(key, `${now - 60_000}.${token.split('.')[1]}`, now)).toBe(
      'invalid',
    );
    expect(contactFormTokenState(contactFormKey('otra'), token, now + 30_000)).toBe('invalid');
    expect(contactFormTokenState(key, 'basura', now)).toBe('invalid');
    expect(contactFormTokenState(key, token, now + 4 * 24 * 60 * 60 * 1000)).toBe('invalid');
    expect(contactFormTokenState(key, undefined, now)).toBe('missing');
  });
});
