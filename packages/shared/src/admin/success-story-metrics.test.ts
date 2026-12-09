import { describe, expect, it } from 'vitest';

import { platformEventParams } from '../web/platform-events';

import { SuccessStoryMetricSchema, type SuccessStoryComputedKey } from './success-stories';
import {
  ApplySuccessStoryMetricsSchema,
  SuccessStoryPlacementError,
  formatSuccessStoryComputed,
  hasComputedSuccessStoryMetric,
  parseSuccessStorySnapshot,
  parseSuccessStoryStatsPeriod,
  placeSuccessStoryMetrics,
  refreshSuccessStoryMetrics,
  successStoryDataLabel,
  successStoryExcerpt,
  successStorySnapshotDto,
} from './success-story-metrics';

const values = (entries: [SuccessStoryComputedKey, number | null][]) => new Map(entries);

const story = () => ({
  highlights: [
    { value: '[cifra]', label: 'de las altas, por la reserva online' },
    { value: '120', label: 'trasteros' },
  ],
  blocks: [
    { key: 'reservas' as const, metric: { value: '[cifra]', label: 'de las altas entran online' } },
    { key: 'facturas' as const, metric: null },
  ],
});

describe('formatSuccessStoryComputed', () => {
  it('pone porcentajes enteros y punto de millar', () => {
    expect(formatSuccessStoryComputed('occupancy_now', 87.4)).toBe('87 %');
    expect(formatSuccessStoryComputed('occupancy_now', 87.5)).toBe('88 %');
    expect(formatSuccessStoryComputed('units', 1240)).toBe('1.240');
    expect(formatSuccessStoryComputed('auto_invoices_month', 45.2)).toBe('45');
    expect(formatSuccessStoryComputed('on_time_pct', null)).toBeNull();
  });
});

describe('successStoryDataLabel', () => {
  it('dice el mes y el año de los datos', () => {
    expect(successStoryDataLabel('2026-12-08')).toBe('datos de diciembre de 2026');
    expect(successStoryDataLabel('2027-01-31T10:00:00.000Z')).toBe('datos de enero de 2027');
    expect(successStoryDataLabel(null)).toBeNull();
  });
});

describe('placeSuccessStoryMetrics', () => {
  it('rellena el hueco conservando el texto del dueño y marca la cifra como calculada', () => {
    const out = placeSuccessStoryMetrics(
      story(),
      [
        { key: 'online_bookings_pct', target: { kind: 'highlight', index: 0 } },
        { key: 'online_bookings_pct', target: { kind: 'block', blockKey: 'reservas' } },
        { key: 'auto_invoices_month', target: { kind: 'block', blockKey: 'facturas' } },
      ],
      values([
        ['online_bookings_pct', 62.4],
        ['auto_invoices_month', 118],
      ]),
    );
    expect(out.highlights[0]).toEqual({
      value: '62 %',
      label: 'de las altas, por la reserva online',
      source: 'online_bookings_pct',
    });
    expect(out.highlights[1]).toEqual({ value: '120', label: 'trasteros' });
    expect(out.blocks[0]!.metric).toEqual({
      value: '62 %',
      label: 'de las altas entran online',
      source: 'online_bookings_pct',
    });
    // Sin hueco: la etiqueta pasa a ser la de la cifra calculada.
    expect(out.blocks[1]!.metric).toEqual({
      value: '118',
      label: 'facturas al mes emitidas sin intervención',
      source: 'auto_invoices_month',
    });
  });

  it('sustituir una cifra escrita a mano cambia también su etiqueta', () => {
    const out = placeSuccessStoryMetrics(
      story(),
      [{ key: 'occupancy_now', target: { kind: 'highlight', index: 1 } }],
      values([['occupancy_now', 91]]),
    );
    expect(out.highlights[1]).toEqual({
      value: '91 %',
      label: 'de ocupación',
      source: 'occupancy_now',
    });
  });

  it('añade una cifra destacada nueva y no pasa del máximo', () => {
    const add = placeSuccessStoryMetrics(
      story(),
      [{ key: 'facilities', target: { kind: 'highlight', index: null } }],
      values([['facilities', 2]]),
    );
    expect(add.highlights).toHaveLength(3);
    expect(add.highlights[2]).toEqual({ value: '2', label: 'locales', source: 'facilities' });
    expect(() =>
      placeSuccessStoryMetrics(
        story(),
        [
          { key: 'facilities', target: { kind: 'highlight', index: null } },
          { key: 'units', target: { kind: 'highlight', index: null } },
          { key: 'occupancy_now', target: { kind: 'highlight', index: null } },
        ],
        values([
          ['facilities', 2],
          ['units', 3],
          ['occupancy_now', 4],
        ]),
      ),
    ).toThrow(SuccessStoryPlacementError);
  });

  it('rechaza una cifra sin dato, un bloque que no está y dos cifras en el mismo sitio', () => {
    const run = (placements: Parameters<typeof placeSuccessStoryMetrics>[1]) => {
      try {
        placeSuccessStoryMetrics(story(), placements, values([['units', 120]]));
        return null;
      } catch (err) {
        return (err as SuccessStoryPlacementError).code;
      }
    };
    expect(run([{ key: 'on_time_pct', target: { kind: 'highlight', index: null } }])).toBe(
      'no_value',
    );
    expect(run([{ key: 'units', target: { kind: 'block', blockKey: 'impagos' } }])).toBe(
      'no_such_block',
    );
    expect(run([{ key: 'units', target: { kind: 'highlight', index: 3 } }])).toBe(
      'no_such_highlight',
    );
    expect(
      run([
        { key: 'units', target: { kind: 'block', blockKey: 'reservas' } },
        { key: 'units', target: { kind: 'block', blockKey: 'reservas' } },
      ]),
    ).toBe('duplicate_target');
  });
});

describe('refreshSuccessStoryMetrics', () => {
  it('actualiza solo las calculadas y deja las escritas a mano', () => {
    const placed = placeSuccessStoryMetrics(
      story(),
      [{ key: 'online_bookings_pct', target: { kind: 'block', blockKey: 'reservas' } }],
      values([['online_bookings_pct', 50]]),
    );
    const out = refreshSuccessStoryMetrics(placed, values([['online_bookings_pct', 64]]));
    expect(out.updated).toBe(1);
    expect(out.blocks[0]!.metric!.value).toBe('64 %');
    expect(out.highlights).toEqual(placed.highlights);
    // Sin dato nuevo, se queda como estaba.
    const kept = refreshSuccessStoryMetrics(placed, values([['online_bookings_pct', null]]));
    expect(kept.updated).toBe(0);
    expect(kept.blocks[0]!.metric!.value).toBe('50 %');
  });
});

describe('hasComputedSuccessStoryMetric', () => {
  it('cuenta las destacadas y las de bloques activos', () => {
    expect(
      hasComputedSuccessStoryMetric({ highlights: [{ value: '1', label: 'x' }], blocks: [] }),
    ).toBe(false);
    expect(
      hasComputedSuccessStoryMetric({
        highlights: [],
        blocks: [{ enabled: false, metric: { value: '1', label: 'x', source: 'units' } }],
      }),
    ).toBe(false);
    expect(
      hasComputedSuccessStoryMetric({
        highlights: [{ value: '1', label: 'x', source: 'units' }],
        blocks: [],
      }),
    ).toBe(true);
  });
});

describe('snapshot', () => {
  it('se lee, se describe y descarta lo que no entiende', () => {
    const snap = parseSuccessStorySnapshot({
      tenantId: '0190c0de-0000-7000-8000-000000000001',
      calculatedAt: '2026-12-08T10:00:00.000Z',
      values: [{ key: 'occupancy_now', value: 87.2, base: '120 trasteros' }],
    });
    expect(snap).not.toBeNull();
    const dto = successStorySnapshotDto(snap!);
    expect(dto.metrics[0]).toMatchObject({
      key: 'occupancy_now',
      display: '87 %',
      title: 'Ocupación hoy',
      base: '120 trasteros',
    });
    expect(dto.metrics[0]!.definition.length).toBeGreaterThan(20);
    expect(parseSuccessStorySnapshot({ values: 'x' })).toBeNull();
  });

  it('una cifra con `source` desconocido no se admite', () => {
    expect(
      SuccessStoryMetricSchema.safeParse({ value: '1', label: 'x', source: 'otra' }).success,
    ).toBe(false);
    expect(
      ApplySuccessStoryMetricsSchema.safeParse({
        placements: [{ key: 'units', target: { kind: 'highlight', index: 7 } }],
      }).success,
    ).toBe(false);
  });
});

describe('successStoryExcerpt', () => {
  it('saca la primera frase del resultado sin Markdown', () => {
    expect(
      successStoryExcerpt({
        result: 'El **80 %** de las reservas llegan [online](https://x.y). Además, ahorra tiempo.',
        solution: 'x',
      }),
    ).toBe('El 80 % de las reservas llegan online.');
    expect(successStoryExcerpt({ result: '', solution: 'Todo con el plano. Y más.' })).toBe(
      'Todo con el plano.',
    );
    const long = successStoryExcerpt({ result: 'palabra '.repeat(80), solution: '' }, 60);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('medición', () => {
  it('periodo de resultados por defecto 30 días', () => {
    expect(parseSuccessStoryStatsPeriod('90')).toBe('90');
    expect(parseSuccessStoryStatsPeriod('all')).toBe('all');
    expect(parseSuccessStoryStatsPeriod('7')).toBe('30');
    expect(parseSuccessStoryStatsPeriod(undefined)).toBe('30');
  });

  it('el evento de GA4 solo lleva identificadores', () => {
    expect(
      platformEventParams({
        name: 'success_story_click',
        storySlug: 'guardalobox',
        ctaType: 'demo',
      }),
    ).toEqual({ story_slug: 'guardalobox', cta_type: 'demo' });
  });
});
