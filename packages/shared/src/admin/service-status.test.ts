import { describe, expect, it } from 'vitest';

import { PLATFORM_BANNER_AUDIENCE_STATES } from './banners';
import {
  isOldServiceStatusBanner,
  loadServiceStatusForm,
  serviceBannerShadow,
  syncServiceStatusForm,
} from './service-status';
import { responseMedianHours } from './support';

const server = (over: Partial<Parameters<typeof loadServiceStatusForm>[0]> = {}) => ({
  status: 'incident' as const,
  message: 'Los cobros fallan',
  showBanner: true,
  updatedAt: '2026-12-11T10:00:00.000Z',
  ...over,
});

describe('formulario de Estado del servicio', () => {
  it('un refresco no pisa lo que se está escribiendo', () => {
    const loaded = loadServiceStatusForm(server());
    const typing = { ...loaded, form: { ...loaded.form, message: 'Seguimos con el banco' } };
    // Mismas cifras nuevas del banner, misma publicación.
    expect(syncServiceStatusForm(typing, server())).toBe(typing);
    // Aunque otra persona publique, tampoco se pierde lo escrito.
    expect(syncServiceStatusForm(typing, server({ updatedAt: '2026-12-11T10:05:00.000Z' }))).toBe(
      typing,
    );
  });

  it('sin haber tocado nada, se pone al día con lo que se publique', () => {
    const loaded = loadServiceStatusForm(server());
    const next = syncServiceStatusForm(
      loaded,
      server({ status: 'ok', message: null, updatedAt: '2026-12-11T10:05:00.000Z' }),
    );
    expect(next.form.status).toBe('ok');
    expect(next.version).toBe('2026-12-11T10:05:00.000Z');
  });

  it('la casilla del banner empieza marcada en la siguiente incidencia', () => {
    expect(loadServiceStatusForm(server({ status: 'ok', showBanner: false })).form.showBanner).toBe(
      true,
    );
    expect(loadServiceStatusForm(server({ showBanner: false })).form.showBanner).toBe(false);
  });
});

describe('qué tapa al banner de la incidencia', () => {
  const target = { plans: [], statuses: [...PLATFORM_BANNER_AUDIENCE_STATES] };
  const tenants = [
    { plan: 'pro', state: 'active' as const },
    { plan: 'basic', state: 'active' as const },
    { plan: 'pro', state: 'cancelled' as const },
  ];

  it('cuenta aunque no cubra todo su público', () => {
    // Un crítico con el público por defecto no llega a los dados de baja.
    expect(
      serviceBannerShadow(
        target,
        [{ message: 'Mantenimiento', dismissible: false, plans: [], statuses: [] }],
        tenants,
      ),
    ).toEqual({ message: 'Mantenimiento', dismissible: false, tenants: 2 });
  });

  it('manda el que no se puede cerrar, y sin público común no hay nada', () => {
    expect(
      serviceBannerShadow(
        target,
        [
          { message: 'Se cierra', dismissible: true, plans: [], statuses: [] },
          { message: 'Fijo', dismissible: false, plans: ['pro'], statuses: [] },
        ],
        tenants,
      )?.message,
    ).toBe('Fijo');
    expect(
      serviceBannerShadow(
        target,
        [{ message: 'Nadie', dismissible: false, plans: ['otro'], statuses: [] }],
        tenants,
      ),
    ).toBeNull();
  });
});

describe('banners automáticos antiguos', () => {
  const now = new Date('2026-12-20T00:00:00Z');
  const ended = { source: 'service_status', state: 'ended', endsAt: '2026-12-01T00:00:00Z' };

  it('solo los automáticos terminados hace más de una semana', () => {
    expect(isOldServiceStatusBanner(ended, now)).toBe(true);
    expect(isOldServiceStatusBanner({ ...ended, endsAt: '2026-12-18T00:00:00Z' }, now)).toBe(false);
    expect(isOldServiceStatusBanner({ ...ended, source: 'manual' }, now)).toBe(false);
  });
});

describe('plazo de respuesta con tickets sin responder', () => {
  const answered = [60, 120, 120, 120, 180];

  it('una cola de varios días sube el plazo', () => {
    expect(responseMedianHours(answered, [])).toBe(2);
    expect(responseMedianHours(answered, Array(10).fill(3 * 24 * 60))).toBe(72);
  });

  it('los recién abiertos no lo bajan', () => {
    expect(responseMedianHours(answered, [1, 5, 10, 15, 20, 25])).toBe(2);
  });
});
