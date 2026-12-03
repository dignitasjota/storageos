import {
  AUTO_CHARGE_CRON_HOUR,
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from '../platform-redsys/platform-redsys.service';

/** Fecha en la hora local del proceso (la de la tarea diaria). */
const local = (y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0) =>
  new Date(y, m - 1, d, h, min, s, ms);

describe('calendario del cobro automático con tarjeta', () => {
  it('la tarea pasa a las 06:00 del mismo día o del siguiente', () => {
    expect(nextAutoChargeRun(local(2026, 12, 3, 5, 0))).toEqual(
      local(2026, 12, 3, AUTO_CHARGE_CRON_HOUR),
    );
    expect(nextAutoChargeRun(local(2026, 12, 3, AUTO_CHARGE_CRON_HOUR))).toEqual(
      local(2026, 12, 3, AUTO_CHARGE_CRON_HOUR),
    );
    expect(nextAutoChargeRun(local(2026, 12, 3, 10, 30))).toEqual(
      local(2026, 12, 4, AUTO_CHARGE_CRON_HOUR),
    );
    // Fin de mes.
    expect(nextAutoChargeRun(local(2026, 12, 31, 23, 0))).toEqual(
      local(2027, 1, 1, AUTO_CHARGE_CRON_HOUR),
    );
  });

  it('un intento hecho por la tarea se repite a los dos días, no a los tres', () => {
    // El intento se crea unos milisegundos después de arrancar la tarea.
    const attempt = local(2026, 12, 3, AUTO_CHARGE_CRON_HOUR, 0, 0, 30);
    expect(nextAutoChargeRun(autoChargeRetryFrom(attempt))).toEqual(
      local(2026, 12, 5, AUTO_CHARGE_CRON_HOUR),
    );
  });

  it('un intento hecho a media mañana espera a la pasada del tercer día', () => {
    const attempt = local(2026, 12, 3, 15, 0);
    expect(nextAutoChargeRun(autoChargeRetryFrom(attempt))).toEqual(
      local(2026, 12, 6, AUTO_CHARGE_CRON_HOUR),
    );
  });
});
