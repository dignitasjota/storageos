import { describe, expect, it } from 'vitest';

import { blogCategorySlug } from '../blog/meta';

import {
  CreatePlatformBlogPostSchema,
  DEFAULT_PLATFORM_BLOG_SETTINGS,
  PlatformBlogSettingsSchema,
  blogUpdatedDate,
  parsePlatformBlogSettings,
  filterPlatformBlogByCategory,
  platformBlogCategories,
  platformBlogSitemapUrls,
} from './platform-blog';

describe('blogUpdatedDate', () => {
  it('no enseña la actualización si cae el mismo día (hora de Madrid)', () => {
    // 08:00 UTC del 10 de marzo = 09:00 en Madrid; 10:00 UTC = 11:00 en Madrid.
    expect(blogUpdatedDate('2027-03-10T08:00:00Z', '2027-03-10T10:00:00Z')).toBeNull();
  });

  it('enseña la actualización si es otro día', () => {
    expect(blogUpdatedDate('2027-03-10T08:00:00Z', '2027-03-12T08:00:00Z')).toBe(
      '2027-03-12T08:00:00Z',
    );
  });

  it('cuenta el día de Madrid y no el de UTC', () => {
    // 23:30 UTC del 10 es ya el 11 en Madrid: cambio de día aunque en UTC sea el mismo.
    expect(blogUpdatedDate('2027-03-10T10:00:00Z', '2027-03-10T23:30:00Z')).toBe(
      '2027-03-10T23:30:00Z',
    );
  });
});

describe('platformBlogSitemapUrls', () => {
  it('pone el lastmod de la última modificación de cada entrada', () => {
    const urls = platformBlogSitemapUrls(
      [{ slug: 'guia-uno', updatedAt: '2027-02-01T09:00:00.000Z' }],
      'https://trasteros.pro',
    );
    expect(urls).toEqual([
      {
        loc: 'https://trasteros.pro/blog/guia-uno',
        lastmod: '2027-02-01T09:00:00.000Z',
        changefreq: 'monthly',
        priority: 0.6,
      },
    ]);
  });
});

describe('categorías del blog de TrasterOS', () => {
  const posts = [
    { slug: 'a', categories: ['Impagos', 'Gestión'] },
    { slug: 'b', categories: ['gestion', 'Veri*Factu'] },
    { slug: 'c', categories: [] },
  ];

  it('el slug no distingue mayúsculas ni acentos', () => {
    expect(blogCategorySlug('Gestión')).toBe('gestion');
    expect(blogCategorySlug(' Veri*Factu ')).toBe('veri-factu');
    expect(blogCategorySlug('***')).toBe('');
  });

  it('«C++», «C#» e «I+D» no se funden ni pierden el signo', () => {
    expect(blogCategorySlug('C++')).toBe('c-mas-mas');
    expect(blogCategorySlug('C#')).toBe('c-sharp');
    expect(blogCategorySlug('I+D')).toBe('i-mas-d');
    expect(blogCategorySlug('Ventas & Marketing')).toBe('ventas-y-marketing');
    expect(new Set(['C++', 'C#', 'C'].map(blogCategorySlug)).size).toBe(3);
  });

  it('agrupa por slug y ordena por uso', () => {
    expect(platformBlogCategories(posts)).toEqual([
      { name: 'Gestión', slug: 'gestion', count: 2 },
      { name: 'Impagos', slug: 'impagos', count: 1 },
      { name: 'Veri*Factu', slug: 'veri-factu', count: 1 },
    ]);
  });

  it('filtra por categoría y sin categoría devuelve todas', () => {
    expect(filterPlatformBlogByCategory(posts, 'gestion').map((p) => p.slug)).toEqual(['a', 'b']);
    expect(filterPlatformBlogByCategory(posts, 'nada')).toEqual([]);
    expect(filterPlatformBlogByCategory(posts, null)).toHaveLength(3);
  });

  it('el esquema admite hasta 3 categorías y una fecha programada con zona', () => {
    const base = { title: 'T', contentMarkdown: 'Texto' };
    expect(
      CreatePlatformBlogPostSchema.safeParse({ ...base, categories: ['a', 'b', 'c', 'd'] }).success,
    ).toBe(false);
    expect(
      CreatePlatformBlogPostSchema.safeParse({
        ...base,
        categories: ['a'],
        publishAt: '2030-01-01T09:00:00+01:00',
      }).success,
    ).toBe(true);
    expect(CreatePlatformBlogPostSchema.safeParse({ ...base, publishAt: 'mañana' }).success).toBe(
      false,
    );
  });
});

describe('ajustes del blog de trasteros.pro', () => {
  it('por defecto: tarjeta final al registro y la barra del móvil apagada', () => {
    expect(parsePlatformBlogSettings(null)).toEqual(DEFAULT_PLATFORM_BLOG_SETTINGS);
    expect(DEFAULT_PLATFORM_BLOG_SETTINGS.endCta).toMatchObject({
      enabled: true,
      title: 'Prueba TrasterOS 30 días gratis',
      href: '/register',
    });
    expect(DEFAULT_PLATFORM_BLOG_SETTINGS.mobileBar).toBe(false);
  });

  it('completa lo que falta y descarta lo que no vale', () => {
    expect(parsePlatformBlogSettings({ mobileBar: true }).mobileBar).toBe(true);
    // Un destino del blog del negocio (`web:`) no vale aquí: vuelve el de por defecto.
    expect(parsePlatformBlogSettings({ endCta: { href: 'web:reservar' } }).endCta.href).toBe(
      '/register',
    );
    expect(
      parsePlatformBlogSettings({ endCta: { href: '/precios', title: 'Ver precios' } }).endCta,
    ).toMatchObject({ href: '/precios', title: 'Ver precios' });
  });

  it('el esquema solo admite rutas de la web o https', () => {
    const base = DEFAULT_PLATFORM_BLOG_SETTINGS;
    expect(PlatformBlogSettingsSchema.safeParse(base).success).toBe(true);
    for (const href of ['//otra.web', 'javascript:alert(1)', 'web:reservar']) {
      expect(
        PlatformBlogSettingsSchema.safeParse({ ...base, endCta: { ...base.endCta, href } }).success,
      ).toBe(false);
    }
  });

  it('showToc es opcional al crear', () => {
    expect(
      CreatePlatformBlogPostSchema.safeParse({ title: 'T', contentMarkdown: 'x', showToc: false })
        .success,
    ).toBe(true);
  });
});
