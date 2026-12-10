import { describe, expect, it } from 'vitest';

import { legalCoherenceIssues } from './acceptances';

const none = { analytics: false, whatsapp: false, telegram: false, ai: false };

describe('legalCoherenceIssues', () => {
  it('no avisa de lo que no está activo', () => {
    expect(legalCoherenceIssues(none, { privacy: '', cookies: '' })).toEqual([]);
  });

  it('dice en qué documento falta cada servicio', () => {
    const issues = legalCoherenceIssues(
      { ...none, analytics: true, telegram: true },
      { privacy: 'Usamos **Google Analytics** con tu permiso.', cookies: 'Solo cookies técnicas.' },
    );
    expect(issues.map((i) => [i.service, i.missingIn])).toEqual([
      ['analytics', ['cookies']],
      ['telegram', ['privacy']],
    ]);
  });

  it('con nombrar el proveedor o la inteligencia artificial basta', () => {
    const active = { ...none, ai: true, whatsapp: true };
    expect(
      legalCoherenceIssues(active, { privacy: 'Anthropic procesa… y WhatsApp Business.' }),
    ).toEqual([]);
    expect(legalCoherenceIssues(active, { privacy: 'Inteligencia Artificial. WHATSAPP.' })).toEqual(
      [],
    );
  });
});
