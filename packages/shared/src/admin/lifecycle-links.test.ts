import { describe, expect, it } from 'vitest';

import { LIFECYCLE_MAP, lifecycleBrokenLinks } from './comms';

describe('lifecycleBrokenLinks', () => {
  it('acepta https, mailto y una variable como enlace', () => {
    expect(
      lifecycleBrokenLinks(
        '[Pagar]({enlace_pago}) [Web](https://trasteros.pro/x?a=1) [Escríbenos](mailto:hola@trasteros.pro)\n[[boton: Empezar | {enlace_panel}]]',
      ),
    ).toEqual([]);
  });

  it('avisa de enlaces vacíos, sin https, con espacios o de otro tipo', () => {
    const bad = lifecycleBrokenLinks(
      '[a]() [b](http://x.es) [c](trasteros.pro) [d](https://x y.es) [e](javascript:alert(1)) [[boton: F | pagar]]',
    );
    expect(bad).toEqual(
      expect.arrayContaining(['', 'http://x.es', 'trasteros.pro', 'https://x y.es', 'pagar']),
    );
  });
});

describe('LIFECYCLE_MAP', () => {
  it('tiene claves únicas y cada entrada editable aquí lleva su plantilla', () => {
    const keys = LIFECYCLE_MAP.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const e of LIFECYCLE_MAP) {
      if (e.editor === 'here') expect(e.templateCode).toBeTruthy();
      expect(Boolean(e.switchKey) || Boolean(e.switchNote)).toBe(true);
      expect(Boolean(e.lifecycleTypes) || Boolean(e.kinds)).toBe(true);
    }
  });
});
