import { sanitizeControllerError } from '../controller-error';

describe('sanitizeControllerError', () => {
  it('quita direcciones IP, URL y nombres de la red local', () => {
    expect(sanitizeControllerError('dial tcp 192.168.1.50:80: connect: connection refused')).toBe(
      'dial tcp la controladora: connect: connection refused',
    );
    expect(sanitizeControllerError('GET https://10.0.0.7/cgi-bin/x falló')).toBe(
      'GET la controladora falló',
    );
    expect(sanitizeControllerError('sin respuesta de [fe80::1]:443')).toBe(
      'sin respuesta de la controladora',
    );
    expect(sanitizeControllerError('dahua.local no contesta')).toBe('la controladora no contesta');
  });

  it('deja lo demás como está', () => {
    expect(sanitizeControllerError('memoria llena')).toBe('memoria llena');
    expect(sanitizeControllerError('a las 10:00:00 no respondió')).toBe(
      'a las 10:00:00 no respondió',
    );
    expect(sanitizeControllerError(null)).toBeNull();
  });
});
