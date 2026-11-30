import { describe, expect, it } from 'vitest';

import { blogUpdatedDate, platformBlogSitemapUrls } from './platform-blog';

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
