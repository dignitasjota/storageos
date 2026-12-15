import { describe, expect, it } from 'vitest';

import { parseWebSeo, webProfileUrls } from './index';

describe('webProfileUrls', () => {
  it('se queda con las direcciones https, una por línea o separadas', () => {
    expect(
      webProfileUrls('https://g.page/guardalo\nhttps://instagram.com/guardalo, https://x.com/a'),
    ).toEqual(['https://g.page/guardalo', 'https://instagram.com/guardalo', 'https://x.com/a']);
  });
  it('descarta lo que no es https, con usuario o repetido', () => {
    expect(
      webProfileUrls('http://a.com\nftp://b.com\nhttps://user@c.com\nhttps://d.com\nhttps://d.com'),
    ).toEqual(['https://d.com']);
    expect(webProfileUrls('javascript:alert(1)')).toEqual([]);
    expect(webProfileUrls(null)).toEqual([]);
  });
  it('admite como mucho 8', () => {
    const raw = Array.from({ length: 12 }, (_, i) => `https://e${i}.com`).join('\n');
    expect(webProfileUrls(raw)).toHaveLength(8);
  });
});

describe('parseWebSeo con perfiles', () => {
  it('limpia los perfiles y los quita si no queda ninguno válido', () => {
    expect(parseWebSeo({ profileUrls: 'http://a.com\nhttps://b.com' }).profileUrls).toBe(
      'https://b.com',
    );
    expect(parseWebSeo({ profileUrls: 'nada' }).profileUrls).toBeUndefined();
  });
});
