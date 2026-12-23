import { currentDoorState } from '../door-state';

const now = Date.parse('2027-01-10T10:00:00Z');
const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000);
const device = {
  doorContact: true,
  doorState: 'open',
  doorStateAt: at(20),
  controller: { isOnline: true, gateway: { lastSeenAt: at(5) } },
};

describe('estado en directo de la puerta', () => {
  it('se muestra con contacto y noticias recientes', () => {
    expect(currentDoorState(device, now)).toBe('open');
  });

  it.each([
    ['sin contacto', { doorContact: false }],
    ['con un estado viejo', { doorStateAt: at(600) }],
    ['con la controladora sin conexión', { controller: { ...device.controller, isOnline: false } }],
    [
      'con el gateway sin conexión',
      { controller: { isOnline: true, gateway: { lastSeenAt: at(3600) } } },
    ],
    ['si no es de un gateway', { controller: null }],
  ])('no se muestra %s', (_name, change) => {
    expect(currentDoorState({ ...device, ...change }, now)).toBeNull();
  });
});
