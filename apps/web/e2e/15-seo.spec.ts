/**
 * Smoke test 15: el SEO de las webs, comprobado en cada PR (revisión SEO 2,
 * funcionalidad 1). Lo que hasta ahora se comprobaba a mano con los scripts de
 * la revisión, en una prueba que no abre el navegador (peticiones HTTP al
 * servidor web, con la cabecera `Host` de cada web), así que tarda poco.
 *
 * Qué cubre, en trasteros.pro y en la web de un negocio servida por su dominio
 * propio verificado (`Host: <dominio>` contra el mismo servidor):
 *
 * - Páginas clave: 200 sin redirección, un solo `<title>` y una descripción,
 *   `robots` indexable, una canónica absoluta que responde 200 sin saltos, se
 *   apunta a sí misma y es indexable, `og:url` igual a la canónica, `hreflang`
 *   con retorno (la versión en inglés enlaza a la española y al revés), un solo
 *   `<h1>`, JSON-LD que se puede leer y sin `@id` repetidos (uno por local) y
 *   una `og:image` que responde 200 con tipo imagen.
 * - `robots.txt` con su `Sitemap:` y `sitemap.xml` válido: cada URL (una
 *   muestra en el de la plataforma) responde 200 sin redirección y es
 *   indexable, sin rutas privadas, y el `lastmod` no cambia entre dos
 *   peticiones seguidas.
 * - Rastreo corto desde la portada (dos niveles): ningún enlace interno roto
 *   ni que redirija.
 * - 404 de verdad (código 404 y `noindex`) en las dos webs.
 * - `/s/<negocio>` con dominio propio: un solo salto (308) a su dominio.
 * - Despublicar una entrada del blog de la plataforma se nota al momento (la
 *   entrada da 404 con `noindex` en la petición siguiente).
 *
 * Las URL públicas se piden al servidor local: el origen público de la
 * plataforma (el de su canónica, `NEXT_PUBLIC_SITE_URL`) se traduce al del
 * servidor de la prueba; el dominio propio va con su `Host`. Corre en el job
 * «Smoke E2E» con el resto de smoke tests (el último, por orden alfabético).
 */
import http from 'node:http';

import { expect, test } from '@playwright/test';

import { API_URL, WEB_URL, apiLogin, seedTestTenant, uniqueIds } from './helpers';

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@storageos.local';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'Admin69!';
const UA_GOOGLEBOT =
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const LOCAL = new URL(WEB_URL);
/** Rutas que nunca deben estar en un sitemap. */
const PRIVATE =
  /^\/(login|register|portal|book|reservar|sign|pay|dashboard|settings|admin|api|widget|g|review|unsubscribe|invite)(\/|$)/;

// ---------------------------------------------------------------------------
// Peticiones
// ---------------------------------------------------------------------------

interface Res {
  url: string;
  status: number;
  location: string | null;
  headers: http.IncomingHttpHeaders;
  body: string;
  bytes: number;
}

/** Host de la canónica de la plataforma (se descubre en la portada). */
let platformPublicHost = LOCAL.host;

/** Host y ruta con los que se pide al servidor local una URL pública. */
function target(publicUrl: string): { host: string; path: string } {
  const u = new URL(publicUrl, WEB_URL);
  const host = u.host === platformPublicHost ? LOCAL.host : u.host;
  return { host, path: `${u.pathname}${u.search}` };
}

/** Una URL pública, sin seguir redirecciones (como Googlebot). */
function get(publicUrl: string): Promise<Res> {
  const { host, path } = target(publicUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: LOCAL.hostname,
        port: LOCAL.port || 80,
        path,
        method: 'GET',
        headers: {
          Host: host,
          'User-Agent': UA_GOOGLEBOT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            url: new URL(publicUrl, WEB_URL).toString(),
            status: res.statusCode ?? 0,
            location: (res.headers.location as string | undefined) ?? null,
            headers: res.headers,
            body: buf.toString('utf8'),
            bytes: buf.length,
          });
        });
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error(`tiempo agotado: ${publicUrl}`)));
    req.on('error', reject);
    req.end();
  });
}

const cache = new Map<string, Promise<Res>>();
function cached(url: string): Promise<Res> {
  const key = new URL(url, WEB_URL).toString();
  if (!cache.has(key)) cache.set(key, get(key));
  return cache.get(key)!;
}

// ---------------------------------------------------------------------------
// Lectura del HTML (sin dependencias: etiquetas y atributos)
// ---------------------------------------------------------------------------

function decode(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function tags(html: string, name: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const re = new RegExp(`<${name}\\b([^>]*)>`, 'gi');
  for (const m of html.matchAll(re)) {
    const attrs: Record<string, string> = {};
    for (const a of (m[1] ?? '').matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[a[1]!.toLowerCase()] = decode(a[2] ?? a[3] ?? '');
    }
    out.push(attrs);
  }
  return out;
}

interface Page {
  titles: string[];
  descriptions: string[];
  robots: string[];
  canonicals: string[];
  hreflang: { lang: string; href: string }[];
  og: Record<string, string>;
  h1: number;
  ld: unknown[];
  ldErrors: string[];
  links: string[];
}

function analyze(html: string): Page {
  const meta = tags(html, 'meta');
  const link = tags(html, 'link');
  const og: Record<string, string> = {};
  for (const m of meta) if (m.property?.startsWith('og:')) og[m.property] ??= m.content ?? '';
  const ld: unknown[] = [];
  const ldErrors: string[] = [];
  for (const m of html.matchAll(
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      ld.push(JSON.parse(m[1] ?? ''));
    } catch (e) {
      ldErrors.push(String(e));
    }
  }
  return {
    titles: [...html.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)].map((m) => decode(m[1] ?? '')),
    descriptions: meta.filter((m) => m.name === 'description').map((m) => m.content ?? ''),
    robots: meta.filter((m) => m.name === 'robots').map((m) => m.content ?? ''),
    canonicals: link.filter((l) => l.rel === 'canonical').map((l) => l.href ?? ''),
    hreflang: link
      .filter((l) => l.rel === 'alternate' && l.hreflang)
      .map((l) => ({ lang: l.hreflang!, href: l.href ?? '' })),
    og,
    h1: [...html.matchAll(/<h1\b/gi)].length,
    ld,
    ldErrors,
    links: tags(html, 'a')
      .map((a) => a.href ?? '')
      .filter(Boolean),
  };
}

function indexable(res: Res, page: Page): boolean {
  const header = String(res.headers['x-robots-tag'] ?? '');
  return ![header, ...page.robots].some((v) => /noindex|none/i.test(v));
}

/** Todos los `@id` del JSON-LD (también dentro de `@graph`), con repeticiones. */
function ldIds(ld: unknown[]): string[] {
  const ids: string[] = [];
  const visit = (node: unknown, top: boolean) => {
    if (Array.isArray(node)) return node.forEach((n) => visit(n, top));
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    // Un nodo con solo `@id` es una referencia a otro, no una definición.
    const keys = Object.keys(obj).filter((k) => k !== '@context');
    if (typeof obj['@id'] === 'string' && keys.length > 1 && top) ids.push(obj['@id']);
    if (Array.isArray(obj['@graph'])) obj['@graph'].forEach((n) => visit(n, true));
  };
  ld.forEach((n) => visit(n, true));
  return ids;
}

// ---------------------------------------------------------------------------
// Comprobaciones
// ---------------------------------------------------------------------------

/** Una página clave: todo lo de arriba. Devuelve su canónica. */
async function checkKeyPage(url: string): Promise<string> {
  const res = await cached(url);
  expect(res.status, `${url} responde 200 sin redirección`).toBe(200);
  const p = analyze(res.body);
  expect(p.titles, `${url}: un solo <title>`).toHaveLength(1);
  expect(p.titles[0]!.trim().length, `${url}: título no vacío`).toBeGreaterThan(0);
  expect(p.descriptions, `${url}: una sola descripción`).toHaveLength(1);
  expect(indexable(res, p), `${url} es indexable`).toBe(true);
  expect(p.h1, `${url}: un solo <h1>`).toBe(1);
  expect(p.ldErrors, `${url}: JSON-LD válido`).toEqual([]);
  const ids = ldIds(p.ld);
  expect(
    ids.filter((id, i) => ids.indexOf(id) !== i),
    `${url}: sin @id repetidos`,
  ).toEqual([]);

  expect(p.canonicals, `${url}: una canónica`).toHaveLength(1);
  const canonical = p.canonicals[0]!;
  expect(canonical, `${url}: canónica absoluta`).toMatch(/^https?:\/\//);
  const c = await cached(canonical);
  expect(c.status, `${url}: la canónica ${canonical} responde 200 sin saltos`).toBe(200);
  const cp = analyze(c.body);
  expect(cp.canonicals[0], `${url}: la canónica ${canonical} se apunta a sí misma`).toBe(canonical);
  expect(indexable(c, cp), `${url}: la canónica ${canonical} es indexable`).toBe(true);
  if (p.og['og:url']) expect(p.og['og:url'], `${url}: og:url = canónica`).toBe(canonical);

  for (const alt of p.hreflang) {
    expect(alt.href, `${url}: hreflang ${alt.lang} absoluto`).toMatch(/^https?:\/\//);
    const a = await cached(alt.href);
    expect(a.status, `${url}: hreflang ${alt.lang} → ${alt.href} responde 200`).toBe(200);
    const back = analyze(a.body).hreflang.map((h) => h.href);
    expect(back, `${url}: hreflang ${alt.lang} → ${alt.href} devuelve el enlace`).toContain(
      canonical,
    );
  }

  const ogImage = p.og['og:image'];
  expect(ogImage, `${url}: og:image`).toBeTruthy();
  const img = await cached(ogImage!);
  expect(img.status, `${url}: og:image ${ogImage} responde 200`).toBe(200);
  expect(String(img.headers['content-type']), `${url}: og:image es una imagen`).toMatch(/^image\//);
  return canonical;
}

/** robots.txt + sitemap.xml del origen (todas sus URL, o una muestra). */
async function checkSitemap(origin: string, sample?: (locs: string[]) => string[]) {
  const robots = await get(`${origin}/robots.txt`);
  expect(robots.status, `${origin}/robots.txt`).toBe(200);
  expect(robots.body, `${origin}: robots.txt declara su sitemap`).toMatch(
    /^Sitemap:\s*\S+\/sitemap\.xml\s*$/im,
  );
  const first = await get(`${origin}/sitemap.xml`);
  expect(first.status, `${origin}/sitemap.xml`).toBe(200);
  expect(first.body).toMatch(/^<\?xml[^>]*\?>\s*<urlset\b/);
  expect(first.body.trim().endsWith('</urlset>'), `${origin}: sitemap completo`).toBe(true);
  const second = await get(`${origin}/sitemap.xml`);
  expect(second.body, `${origin}: el sitemap (y su lastmod) no cambia entre dos peticiones`).toBe(
    first.body,
  );

  const entries = [...first.body.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => ({
    loc: decode(/<loc>([^<]*)<\/loc>/.exec(m[1] ?? '')?.[1] ?? ''),
    lastmod: /<lastmod>([^<]*)<\/lastmod>/.exec(m[1] ?? '')?.[1] ?? null,
  }));
  expect(entries.length, `${origin}: el sitemap tiene URL`).toBeGreaterThan(0);
  const locs = entries.map((e) => e.loc);
  expect(new Set(locs).size, `${origin}: sin URL repetidas`).toBe(locs.length);
  for (const e of entries) {
    expect(PRIVATE.test(new URL(e.loc).pathname), `${e.loc} no es privada`).toBe(false);
    if (e.lastmod) {
      const t = Date.parse(e.lastmod);
      expect(Number.isNaN(t), `${e.loc}: lastmod válido`).toBe(false);
      expect(t, `${e.loc}: lastmod no futuro`).toBeLessThanOrEqual(Date.now() + 60_000);
    }
  }
  for (const loc of sample ? sample(locs) : locs) {
    const r = await cached(loc);
    expect(r.status, `${loc} (del sitemap) responde 200 sin redirección`).toBe(200);
    expect(indexable(r, analyze(r.body)), `${loc} (del sitemap) es indexable`).toBe(true);
  }
  return locs;
}

/** Rastreo corto desde la portada: enlaces internos rotos o que redirigen. */
async function crawl(home: string, { depth = 2, max = 70 } = {}) {
  const host = new URL(home).host;
  const seen = new Set<string>();
  const queue: { url: string; depth: number; from: string }[] = [{ url: home, depth: 0, from: '' }];
  const problems: string[] = [];
  while (queue.length && seen.size < max) {
    const { url, depth: d, from } = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    const res = await cached(url);
    if (res.status >= 300 && res.status < 400) {
      problems.push(`${url} redirige (${res.status} → ${res.location}) ← ${from}`);
      continue;
    }
    if (res.status !== 200) {
      problems.push(`${url} responde ${res.status} ← ${from}`);
      continue;
    }
    if (!/text\/html/.test(String(res.headers['content-type'] ?? '')) || d >= depth) continue;
    for (const href of analyze(res.body).links) {
      let next: URL;
      try {
        next = new URL(href, url);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(next.protocol) || next.host !== host) continue;
      next.hash = '';
      const n = next.toString();
      if (!seen.has(n)) queue.push({ url: n, depth: d + 1, from: url });
    }
  }
  expect(problems, `enlaces internos de ${home}`).toEqual([]);
  return seen.size;
}

async function checkNotFound(url: string) {
  const res = await get(url);
  expect(res.status, `${url} responde 404`).toBe(404);
  expect(indexable(res, analyze(res.body)), `${url} lleva noindex`).toBe(false);
}

// ---------------------------------------------------------------------------
// Datos
// ---------------------------------------------------------------------------

async function api<T>(
  path: string,
  token: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path} → ${res.status}: ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function superAdminToken(): Promise<string> {
  const res = await fetch(`${API_URL}/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (!res.ok) throw new Error(`/admin/auth/login → ${res.status}`);
  const body = (await res.json()) as { accessToken?: string };
  if (!body.accessToken) throw new Error('El super admin del smoke no debe tener 2FA');
  return body.accessToken;
}

interface Business {
  slug: string;
  domain: string;
  origin: string;
  facilitySlugs: string[];
  postSlug: string;
}

/**
 * Negocio con Web Premium y dominio propio verificado: dos locales en la misma
 * ciudad (para que haya fichas y página de ciudad), tamaños con precio y una
 * entrada del blog publicada.
 */
async function seedBusiness(adminToken: string): Promise<Business> {
  const tenant = await seedTestTenant('seo');
  const { accessToken: token } = await apiLogin(tenant.slug, tenant.email, tenant.password);
  await api(`/admin/tenants/${tenant.tenantId}/features`, adminToken, {
    method: 'PUT',
    body: {
      overrides: ['web_premium', 'custom_domain'].map((feature) => ({ feature, enabled: true })),
    },
  });
  const type = await api<{ id: string }>('/unit-types', token, {
    method: 'POST',
    body: { name: 'Mediano', defaultPriceMonthly: 50, color: '#3366ff' },
  });
  const facilitySlugs: string[] = [];
  for (const [i, name] of ['Local Centro', 'Local Norte'].entries()) {
    const facility = await api<{ id: string; publicSlug: string }>('/facilities', token, {
      method: 'POST',
      body: {
        name,
        city: 'Valencia',
        address: `Calle Mayor ${i + 1}`,
        country: 'ES',
        timezone: 'Europe/Madrid',
      },
    });
    facilitySlugs.push(facility.publicSlug);
    await api('/units', token, {
      method: 'POST',
      body: {
        facilityId: facility.id,
        unitTypeId: type.id,
        code: `A${i + 1}`,
        widthM: 2,
        depthM: 3,
        heightM: 2.5,
        basePriceMonthly: 50,
      },
    });
  }
  const post = await api<{ id: string; slug: string }>('/blog-posts', token, {
    method: 'POST',
    body: { title: 'Cómo organizar tu trastero', contentMarkdown: '## Por zonas\n\nTexto.' },
  });
  await api(`/blog-posts/${post.id}`, token, { method: 'PATCH', body: { isPublished: true } });

  const domain = `${tenant.slug}.seo-ci.example`;
  await api('/settings/tenant/branding', token, {
    method: 'PATCH',
    body: { customDomain: domain },
  });
  // El dominio no existe en el DNS: el superadmin lo activa igualmente.
  await api(`/admin/tenants/${tenant.tenantId}/custom-domain/verify`, adminToken, {
    method: 'POST',
    body: { force: true },
  });
  return {
    slug: tenant.slug,
    domain,
    origin: `https://${domain}`,
    facilitySlugs,
    postSlug: post.slug,
  };
}

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

test.describe('SEO de las webs', () => {
  test.describe.configure({ mode: 'serial' });

  let adminToken: string;
  let platform: string;
  let business: Business;

  test.beforeAll(async () => {
    adminToken = await superAdminToken();
    business = await seedBusiness(adminToken);
    // La canónica de la portada dice cuál es el origen público de la plataforma.
    const home = analyze((await get('/')).body);
    platform = new URL(home.canonicals[0]!).origin;
    platformPublicHost = new URL(platform).host;
  });

  test('trasteros.pro: páginas clave, robots.txt y sitemap', async () => {
    for (const path of ['/', '/precios', '/funcionalidades', '/blog']) {
      await checkKeyPage(`${platform}${path}`);
    }
    // El sitemap de la plataforma también lista webs de negocios de otras
    // pruebas: se comprueban sus páginas propias y cinco de los negocios.
    await checkSitemap(platform, (locs) => [
      ...locs.filter((l) => !new URL(l).pathname.startsWith('/s/')),
      ...locs.filter((l) => new URL(l).pathname.startsWith('/s/')).slice(0, 5),
    ]);
    // Un negocio con dominio propio no sale en el sitemap de la plataforma.
    const sitemap = (await get(`${platform}/sitemap.xml`)).body;
    expect(sitemap).not.toContain(`/s/${business.slug}`);
  });

  test('web del negocio en su dominio propio: páginas clave, robots.txt y sitemap', async () => {
    const { origin } = business;
    const home = await checkKeyPage(`${origin}/`);
    expect([origin, `${origin}/`]).toContain(home);
    await checkKeyPage(`${origin}/precios`);
    await checkKeyPage(`${origin}/contacto`);
    await checkKeyPage(`${origin}/l/en`);
    await checkKeyPage(`${origin}/blog/${business.postSlug}`);
    for (const slug of business.facilitySlugs) await checkKeyPage(`${origin}/${slug}`);

    // Cada local tiene su propio @id en los datos de la portada.
    const ids = ldIds(analyze((await cached(`${origin}/`)).body).ld);
    expect(ids.filter((id) => id.startsWith(origin)).length).toBeGreaterThanOrEqual(3);

    const locs = await checkSitemap(origin);
    expect(locs.some((l) => l === origin || l === `${origin}/`)).toBe(true);
    expect(locs.every((l) => l === origin || l.startsWith(`${origin}/`))).toBe(true);
  });

  test('rastreo corto: ningún enlace interno roto ni que redirija', async () => {
    expect(await crawl(`${business.origin}/`)).toBeGreaterThan(5);
    expect(await crawl(`${platform}/`)).toBeGreaterThan(5);
  });

  test('404 de verdad, con noindex, en las dos webs', async () => {
    await checkNotFound(`${business.origin}/no-existe-seo-ci`);
    await checkNotFound(`${business.origin}/blog/no-existe-seo-ci`);
    await checkNotFound(`${platform}/no-existe-seo-ci`);
    await checkNotFound(`${platform}/funcionalidades/no-existe-seo-ci`);
  });

  test('/s/<negocio> con dominio propio: un solo salto a su dominio', async () => {
    const res = await get(`${platform}/s/${business.slug}`);
    expect(res.status).toBe(308);
    expect(res.location).toMatch(new RegExp(`^${business.origin.replace(/\./g, '\\.')}/?$`));
    const facility = await get(`${platform}/s/${business.slug}/${business.facilitySlugs[0]}`);
    expect(facility.status).toBe(308);
    const landed = await get(facility.location!);
    expect(landed.status, `${facility.location} sin otro salto`).toBe(200);
  });

  test('despublicar una entrada del blog de la plataforma se nota al momento', async () => {
    const { slug: tag } = uniqueIds('seoblog');
    const post = await api<{ id: string; slug: string }>('/admin/platform/blog', adminToken, {
      method: 'POST',
      body: {
        title: `Guía de prueba ${tag}`,
        contentMarkdown: '## Para la prueba de SEO\n\nTexto de la guía.',
        isPublished: true,
      },
    });
    const url = `${platform}/blog/${post.slug}`;
    // Se abre (no del sitemap: ese se regenera cada cierto tiempo, a propósito).
    expect((await get(url)).status).toBe(200);

    await api(`/admin/platform/blog/${post.id}`, adminToken, {
      method: 'PATCH',
      body: { isPublished: false },
    });
    const gone = await get(url);
    expect(gone.status, 'la entrada despublicada ya no se sirve').toBe(404);
    expect(indexable(gone, analyze(gone.body))).toBe(false);
    await api(`/admin/platform/blog/${post.id}`, adminToken, { method: 'DELETE' });
  });
});
