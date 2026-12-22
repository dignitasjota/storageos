import { inRollout, rolloutBucket, shouldPauseRollout } from '../gateway-releases.service';

describe('despliegue de versiones por tandas', () => {
  it('el reparto es estable y va de 0 a 99', () => {
    const id = '0190d8a0-0000-7000-8000-000000000001';
    expect(rolloutBucket(id, '1.2.3')).toBe(rolloutBucket(id, '1.2.3'));
    for (let i = 0; i < 200; i++) {
      const n = rolloutBucket(`gw-${i}`, '1.2.3');
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(100);
    }
  });

  it('con el 100 % le toca a todos y con el 1 % a casi nadie', () => {
    const ids = Array.from({ length: 500 }, (_, i) => `gateway-${i}`);
    expect(ids.every((id) => inRollout(id, '2.0.0', 100))).toBe(true);
    const one = ids.filter((id) => inRollout(id, '2.0.0', 1)).length;
    expect(one).toBeLessThan(25);
    // Subir el porcentaje solo suma: quien ya la tenía la sigue teniendo.
    const ten = ids.filter((id) => inRollout(id, '2.0.0', 10));
    const fifty = ids.filter((id) => inRollout(id, '2.0.0', 50));
    expect(ten.every((id) => fifty.includes(id))).toBe(true);
    // Cada versión reparte distinto: no son siempre los mismos los primeros.
    const other = ids.filter((id) => inRollout(id, '2.0.1', 10));
    expect(other).not.toEqual(ten);
  });

  it('se para con dos fallos o con la quinta parte de los que la recibieron', () => {
    expect(shouldPauseRollout(10, 0)).toBe(false);
    expect(shouldPauseRollout(50, 1)).toBe(false);
    expect(shouldPauseRollout(50, 2)).toBe(true);
    expect(shouldPauseRollout(5, 1)).toBe(true);
    expect(shouldPauseRollout(0, 1)).toBe(true);
  });
});
