import { describe, expect, it } from 'vitest';

import { SubmitPlatformContactSchema } from './schemas';
import {
  SuccessStoryBlocksSchema,
  UpdateSuccessStorySchema,
  defaultSuccessStoryBlocks,
  formatSuccessStoryMinutes,
  hasSuccessStoryPlaceholder,
  successStoryPublishIssues,
  successStorySitemapUrls,
  successStoryTimeSaved,
  type SuccessStoryForCheck,
} from './success-stories';

function block(over: Partial<SuccessStoryForCheck['blocks'][number]> = {}) {
  return {
    key: 'reservas' as const,
    enabled: true,
    title: 'Reservas online',
    challenge: 'El reto',
    solution: 'La solución',
    result: 'El resultado',
    images: [],
    metric: null,
    timeRows: [],
    ...over,
  };
}

function story(over: Partial<SuccessStoryForCheck> = {}): SuccessStoryForCheck {
  return {
    summary: 'Un centro de trasteros.',
    location: 'Valencia',
    unitsCount: 120,
    hasLogo: true,
    logoAlt: 'Logo',
    hasCover: true,
    coverImageAlt: 'Fachada',
    seoDescription: 'Descripción',
    highlights: [{ value: '24 h', label: 'acceso' }],
    blocks: [block()],
    ...over,
  };
}

describe('casos de éxito: huecos de cifras', () => {
  it('reconoce [cifra] y [cifra: algo] sin distinguir mayúsculas', () => {
    expect(hasSuccessStoryPlaceholder('Un [cifra] % de altas')).toBe(true);
    expect(hasSuccessStoryPlaceholder('[Cifra: % de reservas online]')).toBe(true);
    expect(hasSuccessStoryPlaceholder('[ cifra ]')).toBe(true);
    expect(hasSuccessStoryPlaceholder('Un 40 % de altas')).toBe(false);
    expect(hasSuccessStoryPlaceholder('[otra cosa]')).toBe(false);
    expect(hasSuccessStoryPlaceholder(null)).toBe(false);
  });
});

describe('casos de éxito: tabla de tiempos', () => {
  it('suma antes y ahora y da las horas ahorradas con un decimal', () => {
    const r = successStoryTimeSaved([
      { task: 'Facturas', beforeMinutes: 240, nowMinutes: 30 },
      { task: 'Cobros', beforeMinutes: 180, nowMinutes: 15 },
    ]);
    expect(r).toEqual({ beforeMinutes: 420, nowMinutes: 45, savedMinutes: 375, savedHours: 6.3 });
  });

  it('nunca da ahorro negativo y sin filas es cero', () => {
    expect(
      successStoryTimeSaved([{ task: 'X', beforeMinutes: 10, nowMinutes: 30 }]).savedHours,
    ).toBe(0);
    expect(successStoryTimeSaved([]).savedMinutes).toBe(0);
  });

  it('formatea minutos y horas', () => {
    expect(formatSuccessStoryMinutes(45)).toBe('45 min');
    expect(formatSuccessStoryMinutes(90)).toBe('1,5 h');
    expect(formatSuccessStoryMinutes(120)).toBe('2 h');
  });
});

describe('casos de éxito: validación de bloques', () => {
  it('los bloques por defecto son los siete y válidos', () => {
    const blocks = defaultSuccessStoryBlocks();
    expect(blocks.map((b) => b.key)).toEqual([
      'centro',
      'reservas',
      'accesos',
      'facturas',
      'impagos',
      'ocupacion',
      'tiempo',
    ]);
    expect(SuccessStoryBlocksSchema.safeParse(blocks).success).toBe(true);
  });

  it('no admite un bloque repetido ni la tabla de tiempos fuera del bloque de tiempo', () => {
    const [a] = defaultSuccessStoryBlocks();
    expect(SuccessStoryBlocksSchema.safeParse([a, a]).success).toBe(false);
    const withRows = { ...a!, timeRows: [{ task: 'X', beforeMinutes: 1, nowMinutes: 0 }] };
    expect(SuccessStoryBlocksSchema.safeParse([withRows]).success).toBe(false);
  });

  it('limita las imágenes a cuatro y la web del cliente a https', () => {
    const [a] = defaultSuccessStoryBlocks();
    const images = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, alt: 'a', caption: '' }));
    expect(SuccessStoryBlocksSchema.safeParse([{ ...a!, images }]).success).toBe(false);
    expect(UpdateSuccessStorySchema.safeParse({ websiteUrl: 'http://x.es' }).success).toBe(false);
    expect(UpdateSuccessStorySchema.safeParse({ websiteUrl: 'https://x.es' }).success).toBe(true);
    expect(UpdateSuccessStorySchema.safeParse({ websiteUrl: '' }).success).toBe(true);
    expect(UpdateSuccessStorySchema.safeParse({ slug: 'Con Espacios' }).success).toBe(false);
  });
});

describe('casos de éxito: avisos antes de publicar', () => {
  it('un caso completo no tiene errores ni avisos', () => {
    const r = successStoryPublishIssues(story());
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('sin bloques activos o con un bloque activo vacío no se publica', () => {
    expect(successStoryPublishIssues(story({ blocks: [] })).errors[0]?.code).toBe('no_blocks');
    const r = successStoryPublishIssues(story({ blocks: [block({ result: ' ' })] }));
    expect(r.errors.map((e) => e.code)).toEqual(['block_empty']);
    expect(r.errors[0]?.message).toContain('«Resultado»');
  });

  it('una imagen sin texto alternativo en un bloque activo lo impide', () => {
    const r = successStoryPublishIssues(
      story({
        blocks: [
          block({
            images: [
              { alt: '', caption: '' },
              { alt: 'ok', caption: '' },
            ],
          }),
        ],
      }),
    );
    expect(r.errors).toEqual([
      expect.objectContaining({ code: 'image_without_alt', blockKey: 'reservas' }),
    ]);
  });

  it('un hueco de cifra en un bloque activo lo impide; en uno apagado no cuenta', () => {
    const withHole = block({ metric: { value: '[cifra]', label: 'de las altas' } });
    expect(successStoryPublishIssues(story({ blocks: [withHole] })).errors[0]?.code).toBe(
      'placeholder',
    );
    const off = { ...withHole, key: 'impagos' as const, enabled: false };
    expect(successStoryPublishIssues(story({ blocks: [block(), off] })).errors).toEqual([]);
  });

  it('huecos en el resumen o las cifras destacadas, portada sin texto alternativo', () => {
    const r = successStoryPublishIssues(
      story({
        highlights: [{ value: '[cifra]', label: 'de ocupación' }],
        coverImageAlt: '',
      }),
    );
    expect(r.errors.map((e) => e.code).sort()).toEqual(['cover_without_alt', 'placeholder']);
  });

  it('avisa (sin impedir) de lo que falta', () => {
    const r = successStoryPublishIssues(
      story({
        hasCover: false,
        hasLogo: false,
        location: null,
        unitsCount: null,
        highlights: [],
        seoDescription: null,
        blocks: [block({ key: 'tiempo' })],
      }),
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.code).sort()).toEqual(
      [
        'no_cover',
        'no_logo',
        'no_location',
        'no_units',
        'no_highlights',
        'no_seo_description',
        'time_no_rows',
      ].sort(),
    );
  });
});

describe('casos de éxito: sitemap y formulario', () => {
  it('sin casos no hay entradas; con casos, el listado y cada caso', () => {
    expect(successStorySitemapUrls([], 'https://x')).toEqual([]);
    const urls = successStorySitemapUrls(
      [
        { slug: 'a', updatedAt: '2026-12-01T00:00:00.000Z' },
        { slug: 'b', updatedAt: '2026-12-05T00:00:00.000Z' },
      ],
      'https://x',
    );
    expect(urls.map((u) => u.loc)).toEqual([
      'https://x/casos-de-exito',
      'https://x/casos-de-exito/a',
      'https://x/casos-de-exito/b',
    ]);
    expect(urls[0]?.lastmod).toBe('2026-12-05T00:00:00.000Z');
  });

  it('el formulario de un caso exige el caso y la privacidad', () => {
    const base = { name: 'Ana', email: 'ana@example.com', acceptPrivacy: true };
    expect(SubmitPlatformContactSchema.safeParse({ ...base, kind: 'success_story' }).success).toBe(
      false,
    );
    expect(
      SubmitPlatformContactSchema.safeParse({
        ...base,
        kind: 'success_story',
        storySlug: 'guardalobox',
      }).success,
    ).toBe(true);
    expect(
      SubmitPlatformContactSchema.safeParse({
        ...base,
        acceptPrivacy: false,
        kind: 'success_story',
        storySlug: 'guardalobox',
      }).success,
    ).toBe(false);
  });
});
