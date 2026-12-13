import { describe, expect, it } from 'vitest';

import {
  MaintenanceSchema,
  maintenanceBanners,
  maintenancePhase,
  maintenanceWindowText,
} from './maintenance';
import { staleIncidentHours } from './service-status';
import { createLastGoodCache, pendingMaintenances } from './service-status-public';
import { UpdateServiceStatusSchema } from './support';

const dates = {
  announceFrom: '2026-01-10T01:00:00.000Z',
  startsAt: '2026-01-12T01:00:00.000Z',
  endsAt: '2026-01-12T03:00:00.000Z',
};

describe('mantenimientos programados', () => {
  it('la fase sale de las fechas', () => {
    const at = (iso: string) => maintenancePhase(dates, new Date(iso));
    expect(at('2026-01-09T00:00:00Z')).toBe('scheduled');
    expect(at('2026-01-11T00:00:00Z')).toBe('announced');
    expect(at('2026-01-12T01:00:00Z')).toBe('in_progress');
    expect(at('2026-01-12T03:00:00Z')).toBe('done');
    expect(maintenancePhase({ ...dates, cancelledAt: dates.announceFrom })).toBe('cancelled');
  });

  it('dice la ventana en hora de España', () => {
    expect(maintenanceWindowText(dates.startsAt, dates.endsAt)).toBe('el 12/01 de 02:00 a 04:00');
    expect(maintenanceWindowText('2026-01-12T22:00:00Z', '2026-01-13T00:00:00Z')).toBe(
      'del 12/01 a las 23:00 al 13/01 a las 01:00',
    );
  });

  it('un banner antes y otro durante; sin antelación, solo el de durante', () => {
    const m = {
      message: 'Actualizamos la base de datos',
      announceFrom: new Date(dates.announceFrom),
      startsAt: new Date(dates.startsAt),
      endsAt: new Date(dates.endsAt),
    };
    const banners = maintenanceBanners(m);
    expect(banners.map((b) => [b.phase, b.level])).toEqual([
      ['before', 'info'],
      ['during', 'warning'],
    ]);
    expect(banners[0]!.endsAt).toEqual(m.startsAt);
    expect(maintenanceBanners({ ...m, announceFrom: m.startsAt }).map((b) => b.phase)).toEqual([
      'during',
    ]);
  });

  it('valida la ventana', () => {
    const base = { message: 'Actualización', startsAt: dates.startsAt, endsAt: dates.endsAt };
    expect(MaintenanceSchema.parse(base).announceHours).toBe(48);
    expect(MaintenanceSchema.safeParse({ ...base, endsAt: dates.startsAt }).success).toBe(false);
    expect(
      MaintenanceSchema.safeParse({ ...base, endsAt: '2026-02-12T03:00:00.000Z' }).success,
    ).toBe(false);
  });

  it('no enseña los ya terminados', () => {
    const list = [{ message: 'x', startsAt: dates.startsAt, endsAt: dates.endsAt }];
    expect(pendingMaintenances(list, new Date('2026-01-12T02:00:00Z'))[0]?.inProgress).toBe(true);
    expect(pendingMaintenances(list, new Date('2026-01-13T00:00:00Z'))).toEqual([]);
  });
});

describe('incidencias', () => {
  it('el correo a los propietarios va desmarcado si no se pide', () => {
    expect(UpdateServiceStatusSchema.parse({ status: 'ok' }).emailOwners).toBe(false);
  });

  it('recuerda la que lleva horas sin actualizarse', () => {
    const now = new Date('2026-01-12T12:00:00Z');
    expect(staleIncidentHours('2026-01-12T09:00:00Z', now)).toBeNull();
    expect(staleIncidentHours('2026-01-12T07:00:00Z', now)).toBe(5);
  });
});

describe('copia de la página de estado', () => {
  it('si la fuente falla, conserva lo último bueno y lo dice', async () => {
    let time = 0;
    let fail = false;
    let calls = 0;
    const read = createLastGoodCache(
      async () => {
        calls += 1;
        if (fail) throw new Error('caído');
        return calls;
      },
      { ttlMs: 30, retryMs: 10, now: () => time },
    );
    expect(await read()).toMatchObject({ data: 1, reachable: true });
    expect(await read()).toMatchObject({ data: 1 });
    expect(calls).toBe(1);
    fail = true;
    time = 31;
    expect(await read()).toMatchObject({ data: 1, reachable: false });
    fail = false;
    time = 35;
    expect(await read()).toMatchObject({ data: 1, reachable: false });
    time = 42;
    expect(await read()).toMatchObject({ data: 3, reachable: true });
  });

  it('sin ninguna lectura buena, no inventa nada', async () => {
    const read = createLastGoodCache(async () => Promise.reject(new Error('caído')), {
      ttlMs: 30,
      retryMs: 10,
    });
    expect(await read()).toEqual({ data: null, reachable: false, fetchedAt: null });
  });
});
