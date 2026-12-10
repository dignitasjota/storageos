import { daysInMonth } from '../ai-spend';

describe('daysInMonth', () => {
  it('los días del mes en curso, no los del anterior', () => {
    expect(daysInMonth('2026-12')).toBe(31);
    expect(daysInMonth('2027-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2027-03')).toBe(31);
    expect(daysInMonth('2027-04')).toBe(30);
  });
});
