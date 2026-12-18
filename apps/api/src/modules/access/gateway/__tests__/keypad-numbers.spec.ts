import {
  keypadKind,
  keypadSequence,
  pickNumber,
  preferredNumbers,
  unitNumber,
} from '../keypad-numbers';

describe('keypad-numbers', () => {
  it('lee el número del trastero solo si es un número del 1 al 999', () => {
    expect(unitNumber('12')).toBe(12);
    expect(unitNumber(' 012 ')).toBe(12);
    expect(unitNumber('999')).toBe(999);
    expect(unitNumber('1000')).toBeNull();
    expect(unitNumber('0')).toBeNull();
    expect(unitNumber('A-12')).toBeNull();
    expect(unitNumber('P1')).toBeNull();
  });

  it('elige la casilla por el origen del código', () => {
    expect(keypadKind('contract_signed', true)).toBe('main');
    expect(keypadKind('invoice_paid', true)).toBe('main');
    expect(keypadKind(null, true)).toBe('main');
    expect(keypadKind(null, false)).toBe('other');
    expect(keypadKind('portal_self_service', true)).toBe('extra');
    expect(keypadKind('portal_visitor', true)).toBe('visit');
    expect(keypadKind('visitor', true)).toBe('visit');
    expect(keypadKind('night_pass', true)).toBe('night');
    expect(keypadKind('unit_cession', false)).toBe('main');
    expect(keypadKind('temporary', false)).toBe('other');
  });

  it('las series derivadas siempre tienen 4 cifras', () => {
    expect(preferredNumbers('main', 5)).toEqual([5]);
    expect(preferredNumbers('extra', 5)).toEqual([5005, 6005, 7005]);
    expect(preferredNumbers('visit', 112)).toEqual([8112]);
    expect(preferredNumbers('night', 12)).toEqual([9012]);
    expect(preferredNumbers('other', 12)).toEqual([]);
    expect(preferredNumbers('main', null)).toEqual([]);
  });

  it('usa su casilla y, si está ocupada, la serie 4', () => {
    expect(pickNumber('main', 12, new Set())).toBe(12);
    expect(pickNumber('extra', 12, new Set([5012]))).toBe(6012);
    expect(pickNumber('extra', 12, new Set([5012, 6012, 7012]))).toBe(4001);
    expect(pickNumber('night', 12, new Set([9012, 4001]))).toBe(4002);
    expect(pickNumber('main', null, new Set())).toBe(4001);
    expect(pickNumber('main', 12, new Set([12]))).toBe(4001);
  });

  it('sigue en 40000 si la serie 4 se llena', () => {
    const full = new Set(Array.from({ length: 999 }, (_, i) => 4001 + i));
    expect(pickNumber('other', null, full)).toBe(40_000);
  });

  it('dice lo que hay que teclear', () => {
    expect(keypadSequence(12, '4567')).toBe('12#4567#');
  });
});
