import {
  AUTO_CHARGE_CRON_HOUR,
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from '../platform-redsys/platform-redsys.service';

/**
 * Hora de España (la de la tarea diaria, `timeZone: 'Europe/Madrid'`), sea
 * cual sea la zona del proceso. `offset`: horas sobre UTC ese día (1 en
 * invierno, 2 en verano).
 */
const madrid = (y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0, offset = 1) =>
  new Date(Date.UTC(y, m - 1, d, h - offset, min, s, ms));

describe('calendario del cobro automático con tarjeta', () => {
  it('la tarea pasa a las 06:00 de España del mismo día o del siguiente', () => {
    expect(nextAutoChargeRun(madrid(2026, 12, 3, 5, 0))).toEqual(
      madrid(2026, 12, 3, AUTO_CHARGE_CRON_HOUR),
    );
    expect(nextAutoChargeRun(madrid(2026, 12, 3, AUTO_CHARGE_CRON_HOUR))).toEqual(
      madrid(2026, 12, 3, AUTO_CHARGE_CRON_HOUR),
    );
    expect(nextAutoChargeRun(madrid(2026, 12, 3, 10, 30))).toEqual(
      madrid(2026, 12, 4, AUTO_CHARGE_CRON_HOUR),
    );
    // Fin de mes y de año.
    expect(nextAutoChargeRun(madrid(2026, 12, 31, 23, 0))).toEqual(
      madrid(2027, 1, 1, AUTO_CHARGE_CRON_HOUR),
    );
  });

  it('en verano también es a las 06:00 de España (antes, las 08:00 en un servidor en UTC)', () => {
    expect(nextAutoChargeRun(madrid(2027, 7, 10, 3, 0, 0, 0, 2))).toEqual(
      madrid(2027, 7, 10, AUTO_CHARGE_CRON_HOUR, 0, 0, 0, 2),
    );
    // El día del cambio de hora (28-03-2027, a las 02:00 pasa a las 03:00).
    expect(nextAutoChargeRun(madrid(2027, 3, 27, 22, 0))).toEqual(
      madrid(2027, 3, 28, AUTO_CHARGE_CRON_HOUR, 0, 0, 0, 2),
    );
  });

  it('un intento hecho por la tarea se repite a los dos días, no a los tres', () => {
    // El intento se crea unos milisegundos después de arrancar la tarea.
    const attempt = madrid(2026, 12, 3, AUTO_CHARGE_CRON_HOUR, 0, 0, 30);
    expect(nextAutoChargeRun(autoChargeRetryFrom(attempt))).toEqual(
      madrid(2026, 12, 5, AUTO_CHARGE_CRON_HOUR),
    );
  });

  it('un intento hecho a media mañana espera a la pasada del tercer día', () => {
    const attempt = madrid(2026, 12, 3, 15, 0);
    expect(nextAutoChargeRun(autoChargeRetryFrom(attempt))).toEqual(
      madrid(2026, 12, 6, AUTO_CHARGE_CRON_HOUR),
    );
  });
});
