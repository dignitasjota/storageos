import { describe, expect, it } from 'vitest';

import { helpTopicHash, mergeHelpTopics, visibleHelpTopics, type HelpTopicOverride } from './merge';
import { CreateHelpTopicSchema, UpdateHelpTopicSchema, cleanHelpMissQuery } from './schemas';
import { helpHighlightParts, helpSearchWords, relatedHelpTopics, searchHelpTopics } from './search';
import { HELP_TOPICS, HELP_TOPIC_GROUPS } from './topics';

const override = (o: Partial<HelpTopicOverride> & { topicId: string }): HelpTopicOverride => ({
  content: null,
  imageUrl: null,
  imageKey: null,
  videoUrl: null,
  position: null,
  published: true,
  hidden: false,
  updatedAt: null,
  ...o,
});

describe('buscador de guías', () => {
  it('sin búsqueda devuelve todas', () => {
    expect(searchHelpTopics(HELP_TOPICS, '  ')).toHaveLength(HELP_TOPICS.length);
  });

  it('busca sin tildes, por singular y con todas las palabras', () => {
    const ids = searchHelpTopics(HELP_TOPICS, 'Remesas').map((t) => t.id);
    expect(ids).toContain('domiciliacion');
    expect(searchHelpTopics(HELP_TOPICS, 'fianza devolver').map((t) => t.id)).toContain('bajas');
    expect(searchHelpTopics(HELP_TOPICS, 'fianza zzzz')).toHaveLength(0);
  });

  it('resalta lo encontrado sin distinguir tildes ni mayúsculas', () => {
    const parts = helpHighlightParts('Facturación y cobros', helpSearchWords('facturacion'));
    expect(parts).toEqual([
      { text: 'Facturación', match: true },
      { text: ' y cobros', match: false },
    ]);
    expect(helpHighlightParts('Las remesas', helpSearchWords('remesas'))).toEqual([
      { text: 'Las ', match: false },
      { text: 'remesas', match: true },
    ]);
    expect(helpHighlightParts('Sin nada', [])).toEqual([{ text: 'Sin nada', match: false }]);
  });

  it('busca por principio de palabra, con plurales y sin ruido', () => {
    const ids = (q: string) => searchHelpTopics(HELP_TOPICS, q).map((t) => t.id);
    // «iva» ya no se encuentra dentro de «activa» ni «desactivarlo».
    const iva = searchHelpTopics(HELP_TOPICS, 'iva');
    for (const t of iva) {
      const text = `${t.title} ${t.summary} ${t.keywords ?? ''} ${t.steps.join(' ')}`.toLowerCase();
      expect(/(^|[^a-záéíóúñ])iva/.test(text)).toBe(true);
    }
    expect(ids('meses').length).toBeGreaterThan(0);
    expect(ids('verifactu')).toContain('verifactu');
    expect(ids('veri*factu')).toEqual(ids('verifactu'));
    expect(ids('Veri*Factu')).toContain('fiscal');
    expect(ids('¿cómo doy de alta un inquilino?')).toContain('alquilar');
    expect(ids('datos de otro programa')).toContain('importar');
    expect(ids('datos')).not.toContain('domiciliacion');
  });

  it('las relacionadas con un texto libre van por número de palabras', () => {
    const related = relatedHelpTopics(HELP_TOPICS, 'No me sale la remesa del banco', 3);
    expect(related[0]?.id).toBe('domiciliacion');
    expect(
      relatedHelpTopics(HELP_TOPICS, 'Quiero importar mis datos de SpaceManager', 3)[0]?.id,
    ).toBe('importar');
    expect(relatedHelpTopics(HELP_TOPICS, 'hola para', 3)).toEqual([]);
    expect(relatedHelpTopics(HELP_TOPICS, 'fianza', 1)).toHaveLength(1);
  });
});

describe('combinación de guías', () => {
  it('sin cambios son las del código, en su orden', () => {
    const merged = mergeHelpTopics(HELP_TOPICS, []);
    const groups = HELP_TOPIC_GROUPS as readonly string[];
    const byGroup = [...HELP_TOPICS].sort(
      (a, b) => groups.indexOf(a.group) - groups.indexOf(b.group),
    );
    expect(merged.map((t) => t.id)).toEqual(byGroup.map((t) => t.id));
    expect(visibleHelpTopics(merged)).toHaveLength(HELP_TOPICS.length);
  });

  it('aplica el texto cambiado, oculta y añade las nuevas', () => {
    const merged = mergeHelpTopics(HELP_TOPICS, [
      override({
        topicId: 'alquilar',
        content: {
          group: 'Día a día',
          title: 'Alquilar, paso a paso',
          summary: 'Otro resumen.',
          steps: ['Uno'],
          links: [],
          keywords: null,
          feature: null,
        },
        videoUrl: 'https://youtu.be/abc123',
      }),
      override({ topicId: 'bajas', hidden: true }),
      override({
        topicId: 'nueva-guia',
        content: {
          group: 'Tu negocio',
          title: 'Guía nueva',
          summary: 'Resumen.',
          steps: ['Paso'],
          links: [{ label: 'Hoy', href: '/today' }],
          keywords: null,
          feature: null,
        },
        position: 0,
      }),
      override({ topicId: 'borrador', published: false, content: null }),
    ]);
    const alquilar = merged.find((t) => t.id === 'alquilar')!;
    expect(alquilar).toMatchObject({
      title: 'Alquilar, paso a paso',
      edited: true,
      source: 'code',
      videoEmbedUrl: 'https://www.youtube-nocookie.com/embed/abc123',
    });
    const visible = visibleHelpTopics(merged);
    expect(visible.find((t) => t.id === 'bajas')).toBeUndefined();
    // La nueva va primera de su grupo (orden 0) y la fila sin texto se ignora.
    const negocio = visible.filter((t) => t.group === 'Tu negocio');
    expect(negocio[0]?.id).toBe('nueva-guia');
    expect(visible.find((t) => t.id === 'borrador')).toBeUndefined();
  });
});

describe('avisos de la combinación', () => {
  it('avisa si el código corrige una guía editada y marca el orden fijado', () => {
    const original = HELP_TOPICS.find((x) => x.id === 'bajas')!;
    const content = {
      group: original.group,
      title: 'Mis bajas',
      summary: original.summary,
      steps: original.steps,
      links: original.links,
      keywords: null,
      feature: null,
    };
    const same = mergeHelpTopics(HELP_TOPICS, [
      override({ topicId: 'bajas', content, originalHash: helpTopicHash(original), position: 5 }),
    ]).find((x) => x.id === 'bajas')!;
    expect(same.originalChanged).toBe(false);
    expect(same.positionChanged).toBe(true);
    const old = mergeHelpTopics(HELP_TOPICS, [
      override({ topicId: 'bajas', content, originalHash: 'deadbeef' }),
    ]).find((x) => x.id === 'bajas')!;
    expect(old.originalChanged).toBe(true);
    expect(old.positionChanged).toBe(false);
  });
});

describe('esquemas', () => {
  const content = {
    group: 'Día a día' as const,
    title: 'Título',
    summary: 'Resumen',
    steps: ['Paso'],
    links: [{ label: 'Hoy', href: '/today' }],
  };

  it('solo admite enlaces del panel', () => {
    expect(CreateHelpTopicSchema.safeParse({ id: 'nueva', content }).success).toBe(true);
    for (const href of ['https://ejemplo.com', '//ejemplo.com', 'javascript:alert(1)', '/\\x']) {
      const bad = { id: 'nueva', content: { ...content, links: [{ label: 'X', href }] } };
      expect(CreateHelpTopicSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rechaza enlaces a pantallas que no existen y pasos con enlaces malos', () => {
    const bad = {
      id: 'nueva',
      content: { ...content, links: [{ label: 'X', href: '/no-existe' }] },
    };
    expect(CreateHelpTopicSchema.safeParse(bad).success).toBe(false);
    const ok = {
      id: 'nueva',
      content: { ...content, links: [{ label: 'X', href: '/contracts/abc?tab=firma' }] },
    };
    expect(CreateHelpTopicSchema.safeParse(ok).success).toBe(true);
    const step = (s: string) => ({ id: 'nueva', content: { ...content, steps: [s] } });
    expect(CreateHelpTopicSchema.safeParse(step('Ve a [Hoy](/today) y **mira**')).success).toBe(
      true,
    );
    expect(CreateHelpTopicSchema.safeParse(step('Ve a [esto](/nada)')).success).toBe(false);
  });

  it('los mensajes de validación salen en español', () => {
    const r = CreateHelpTopicSchema.safeParse({
      id: 'x',
      content: { ...content, title: 'ab', steps: [] },
    });
    expect(r.success).toBe(false);
    const messages = r.success ? [] : r.error.issues.map((i) => i.message);
    expect(messages).toContain('El título necesita al menos 3 caracteres');
    expect(messages).toContain('Añade al menos un paso');
    expect(messages.some((m) => /String must|Required/.test(m))).toBe(false);
  });

  it('entiende los vídeos no listados de Vimeo y los directos de YouTube', () => {
    const embed = (u: string) => UpdateHelpTopicSchema.safeParse({ videoUrl: u }).success;
    expect(embed('https://vimeo.com/123456789/abcdef1234')).toBe(true);
    expect(embed('https://www.youtube.com/live/abc123')).toBe(true);
    expect(embed('https://vimeo.com/channels/staffpicks/123456')).toBe(true);
  });

  it('solo admite vídeos de YouTube o Vimeo', () => {
    expect(UpdateHelpTopicSchema.safeParse({ videoUrl: 'https://vimeo.com/123' }).success).toBe(
      true,
    );
    expect(UpdateHelpTopicSchema.safeParse({ videoUrl: 'https://ejemplo.com/v' }).success).toBe(
      false,
    );
    expect(UpdateHelpTopicSchema.safeParse({ videoUrl: '' }).success).toBe(true);
  });
});

describe('cleanHelpMissQuery', () => {
  it('quita correos y números largos y recorta espacios', () => {
    expect(cleanHelpMissQuery('  hipoteca de ana@example.com 1234567 ')).toBe('hipoteca de');
  });
  it('descarta lo vacío o demasiado corto', () => {
    expect(cleanHelpMissQuery('a')).toBeNull();
    expect(cleanHelpMissQuery('ana@example.com')).toBeNull();
  });
  it('limita a 80 caracteres', () => {
    expect(cleanHelpMissQuery('x'.repeat(200))).toHaveLength(80);
  });
});
