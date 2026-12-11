import { isPublicIp } from '../is-public-ip';

describe('isPublicIp', () => {
  it('las redes internas no son públicas: bloquearlas dejaría fuera a todos', () => {
    for (const ip of [
      '127.0.0.1',
      '::1',
      '10.0.0.4',
      '172.18.0.2',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.1.1',
      '::ffff:172.18.0.2',
      'fd00::1',
      'fe80::1',
    ]) {
      expect([ip, isPublicIp(ip)]).toEqual([ip, false]);
    }
  });

  it('una de fuera sí, y lo que no es una IP no', () => {
    expect(isPublicIp('203.0.113.7')).toBe(true);
    expect(isPublicIp('172.32.0.1')).toBe(true);
    expect(isPublicIp('2a00:1450:4003::1')).toBe(true);
    expect(isPublicIp('unknown')).toBe(false);
  });
});
