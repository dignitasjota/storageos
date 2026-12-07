import {
  digestSchedule,
  monthWindow,
  previousMonthWindow,
} from '../product-updates-digest.schedule';

/** Instante a partir de una hora de Madrid en invierno (UTC+1). */
const winter = (day: string, hour: number) =>
  new Date(`${day}T${String(hour - 1).padStart(2, '0')}:00:00.000Z`);

describe('resumen mensual de novedades: calendario', () => {
  it('nombra el mes y su intervalo en hora de Madrid', () => {
    const w = monthWindow('2026-12');
    expect(w.label).toBe('diciembre de 2026');
    expect(w.start.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-12-31T23:00:00.000Z');
    expect(previousMonthWindow(winter('2027-01-02', 10)).key).toBe('2026-12');
  });

  it('antes del día 2 está pendiente para el día 2 a las 9:00', () => {
    const r = digestSchedule(winter('2026-12-01', 12), { done: false, failedThisMonth: false });
    expect(r.state).toBe('pending');
    expect(r.nextAutoRunAt.toISOString()).toBe('2026-12-02T08:00:00.000Z');
  });

  it('entre el 2 y el 5 sin terminar se repite al día siguiente (o ese día antes de las 9)', () => {
    expect(
      digestSchedule(winter('2026-12-03', 8), { done: false, failedThisMonth: true }),
    ).toMatchObject({ state: 'retrying' });
    expect(
      digestSchedule(winter('2026-12-03', 8), {
        done: false,
        failedThisMonth: true,
      }).nextAutoRunAt.toISOString(),
    ).toBe('2026-12-03T08:00:00.000Z');
    expect(
      digestSchedule(winter('2026-12-02', 10), {
        done: false,
        failedThisMonth: false,
      }).nextAutoRunAt.toISOString(),
    ).toBe('2026-12-03T08:00:00.000Z');
  });

  it('pasado el día 5 sin salir ya no se repite; hecho, el próximo es el día 2', () => {
    const missed = digestSchedule(winter('2026-12-05', 10), {
      done: false,
      failedThisMonth: true,
    });
    expect(missed.state).toBe('missed');
    expect(missed.nextAutoRunAt.toISOString()).toBe('2027-01-02T08:00:00.000Z');
    const done = digestSchedule(winter('2026-12-02', 10), { done: true, failedThisMonth: false });
    expect(done.state).toBe('done');
    expect(done.nextAutoRunAt.toISOString()).toBe('2027-01-02T08:00:00.000Z');
  });

  it('en verano las 9:00 de Madrid son las 7:00 UTC', () => {
    const r = digestSchedule(new Date('2026-07-01T10:00:00.000Z'), {
      done: false,
      failedThisMonth: false,
    });
    expect(r.nextAutoRunAt.toISOString()).toBe('2026-07-02T07:00:00.000Z');
  });
});
