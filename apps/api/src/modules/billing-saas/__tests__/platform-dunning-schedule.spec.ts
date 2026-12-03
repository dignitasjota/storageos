import { madridDayIndex, planDunning } from '../platform-dunning-schedule';

const T = { reminder1Days: 3, reminder2Days: 10, suspendDays: 21 };
/** 08:00 de Madrid del día dado (invierno, UTC+1). */
const at = (day: string) => new Date(`${day}T07:00:00Z`);

describe('planDunning', () => {
  it('nunca da dos pasos el mismo día aunque los umbrales estén superados', () => {
    // Debe desde hace 25 días y no se ha hecho nada: solo el primer recordatorio.
    const since = at('2026-11-01');
    const now = at('2026-11-26');
    const p1 = planDunning({ thresholds: T, since, done: {} }, now);
    expect(p1.next).toBe('reminder_1');
    // Hecho hoy: mañana todavía no toca el segundo (7 días de separación).
    const p2 = planDunning({ thresholds: T, since, done: { reminder_1: now } }, at('2026-11-27'));
    expect(p2.next).toBeNull();
    const r2day = p2.steps.find((s) => s.step === 'reminder_2')!.date;
    expect(madridDayIndex(r2day)).toBe(madridDayIndex(at('2026-12-03')));
    // Segundo a los 7 días; la suspensión, 11 días después.
    const p3 = planDunning({ thresholds: T, since, done: { reminder_1: now } }, at('2026-12-03'));
    expect(p3.next).toBe('reminder_2');
    const p4 = planDunning(
      { thresholds: T, since, done: { reminder_1: now, reminder_2: at('2026-12-03') } },
      at('2026-12-13'),
    );
    expect(p4.next).toBeNull();
    expect(madridDayIndex(p4.suspendOn!)).toBe(madridDayIndex(at('2026-12-14')));
    expect(
      planDunning(
        { thresholds: T, since, done: { reminder_1: now, reminder_2: at('2026-12-03') } },
        at('2026-12-14'),
      ).next,
    ).toBe('suspend');
  });

  it('con una promesa de pago no da pasos hasta el día siguiente y sigue desde donde iba', () => {
    const since = at('2026-11-01');
    // Columna DATE: medianoche UTC del último día sin reclamar.
    const pausedUntil = new Date('2026-12-05T00:00:00Z');
    const done = { reminder_1: at('2026-11-04') };
    // Le tocaba el segundo recordatorio y la promesa lo para.
    const during = planDunning({ thresholds: T, since, done, pausedUntil }, at('2026-12-05'));
    expect(during.next).toBeNull();
    const r2 = during.steps.find((s) => s.step === 'reminder_2')!.date;
    expect(madridDayIndex(r2)).toBe(madridDayIndex(at('2026-12-06')));
    // Al día siguiente, el paso que tocaba (solo uno).
    expect(planDunning({ thresholds: T, since, done, pausedUntil }, at('2026-12-06')).next).toBe(
      'reminder_2',
    );
  });

  it('al activarlo cuenta desde ese día', () => {
    const since = at('2026-10-01');
    const enabledAt = at('2026-11-20');
    expect(
      planDunning({ thresholds: T, since, enabledAt, done: {} }, at('2026-11-21')).next,
    ).toBeNull();
    expect(planDunning({ thresholds: T, since, enabledAt, done: {} }, at('2026-11-23')).next).toBe(
      'reminder_1',
    );
  });

  it('una devolución del adeudo o un rearme vuelven a contar desde ese día', () => {
    const since = at('2026-10-01');
    const bouncedAt = at('2026-11-20');
    expect(
      planDunning({ thresholds: T, since, bouncedAt, done: {} }, at('2026-11-22')).next,
    ).toBeNull();
    const rearmedAt = at('2026-11-25');
    const p = planDunning({ thresholds: T, since, rearmedAt, done: {} }, at('2026-11-28'));
    expect(p.next).toBe('reminder_1');
  });

  it('con un día entre pasos y el primero a 0 días: un paso por día', () => {
    const t = { reminder1Days: 0, reminder2Days: 1, suspendDays: 2 };
    const since = at('2026-11-01');
    expect(planDunning({ thresholds: t, since, done: {} }, at('2026-11-01')).next).toBe(
      'reminder_1',
    );
    // Mismo día, ya hecho el primero: nada más hoy.
    expect(
      planDunning(
        { thresholds: t, since, done: { reminder_1: at('2026-11-01') } },
        new Date('2026-11-01T22:00:00Z'),
      ).next,
    ).toBeNull();
  });

  it('la fecha prevista nunca queda en el pasado', () => {
    const p = planDunning({ thresholds: T, since: at('2026-01-01'), done: {} }, at('2026-11-26'));
    for (const s of p.steps) {
      expect(madridDayIndex(s.date)).toBeGreaterThanOrEqual(madridDayIndex(at('2026-11-26')));
    }
  });
});
