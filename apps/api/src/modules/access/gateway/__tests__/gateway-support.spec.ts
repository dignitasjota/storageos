import { redactLogs } from '../gateway-support.service';

describe('redactLogs', () => {
  it('quita PIN, contraseñas y tokens y deja el resto', () => {
    const out = redactLogs(
      'ok {"password":"x1y2","pin": "4821"} token=abc Authorization: Bearer abcdefghij1234 12#4821# fin\u0007',
    );
    expect(out).toContain('ok');
    expect(out).toContain('fin');
    expect(out).not.toMatch(/x1y2|4821|abcdefghij1234/);
    expect(out).not.toContain('\u0007');
  });

  it('conserva los saltos de línea y no toca texto normal', () => {
    const text = 'controladora ASC4202C-D online\nfichas: 31\nhora: 2026-12-21T10:00:00Z';
    expect(redactLogs(text)).toBe(text);
  });
});
