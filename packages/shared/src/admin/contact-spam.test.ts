import { describe, expect, it } from 'vitest';

import { contactSpamReason, type ContactSpamSignals } from './contact-spam';

const clean: ContactSpamSignals = {
  name: 'Ana García',
  message: 'Quiero información para mis 80 trasteros.',
  company: 'Trasteros García S.L.',
  token: 'ok',
  previousFromEmail: 0,
  previousFromIp: 0,
};
const reason = (patch: Partial<ContactSpamSignals>) => contactSpamReason({ ...clean, ...patch });

describe('contactSpamReason', () => {
  it('deja pasar un envío normal', () => {
    expect(reason({})).toBeNull();
  });

  it('un solo indicio no aparta a nadie', () => {
    expect(reason({ token: 'missing' })).toBeNull();
    expect(reason({ token: 'too_fast' })).toBeNull();
    expect(reason({ token: 'invalid' })).toBeNull();
    expect(reason({ message: 'Mi web es https://ejemplo.es, ¿se puede migrar?' })).toBeNull();
    expect(reason({ company: 'www.ejemplo.es' })).toBeNull();
  });

  it('dos indicios juntos sí', () => {
    expect(reason({ token: 'missing', message: 'Mira https://x.test' })).toContain('enlaces');
    expect(reason({ token: 'too_fast', company: 'www.x.test' })).not.toBeNull();
  });

  it('aparta lo claro', () => {
    expect(reason({ name: 'Gana dinero http://x.test' })).not.toBeNull();
    expect(reason({ message: '[url=http://x.test]aquí[/url]' })).not.toBeNull();
    expect(reason({ message: '<a href="http://x.test">aquí</a>' })).not.toBeNull();
    expect(reason({ message: 'http://a.test http://b.test www.c.test' })).not.toBeNull();
  });

  it('aplica los topes por email y por conexión', () => {
    expect(reason({ previousFromEmail: 4 })).toBeNull();
    expect(reason({ previousFromEmail: 5 })).not.toBeNull();
    expect(reason({ previousFromIp: 19 })).toBeNull();
    expect(reason({ previousFromIp: 20 })).not.toBeNull();
  });
});
