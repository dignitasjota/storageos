import { describe, expect, it } from 'vitest';

import {
  seoDeployCheckAlert,
  seoDeployCheckPlan,
  seoDeployCheckProblems,
  seoDeployVersionLabel,
  type SeoDeployCheckPage,
  type SeoDeployCheckResult,
} from './deploy-check';
import { seoWebsPlanProposals, seoWebsPlanSourceRef } from './webs-plan-changes';

const H = 'https://guardalobox.es';
const page = (path: string, o: Partial<SeoDeployCheckPage> = {}): SeoDeployCheckPage => ({
  url: `${H}${path}`,
  role: path === '/' ? 'home' : 'sitemap',
  status: 200,
  finalUrl: null,
  error: null,
  noindex: false,
  canonical: `${H}${path}`,
  inSitemap: path !== '/reservar',
  intended: false,
  ...o,
});
const result = (pages: SeoDeployCheckPage[], keys: string[] = []): SeoDeployCheckResult => ({
  pages,
  sitemap: { found: true, complete: true, keys, total: keys.length, error: null },
});
const run = (current: SeoDeployCheckResult, previous: SeoDeployCheckResult | null = null) =>
  seoDeployCheckProblems({ current, previous, siteIndexable: true, siteHosts: ['guardalobox.es'] });

describe('comprobación tras un despliegue', () => {
  it('pide la portada, las páginas fijas, un local y lo primero del mapa, sin repetir y con tope', () => {
    const plan = seoDeployCheckPlan({
      startUrl: `${H}/`,
      scope: 'tenant',
      facilityPaths: ['/mislata'],
      sitemapUrls: [`${H}/`, `${H}/precios`, `${H}/blog/a`, 'https://otro.es/x', `${H}/blog/b`],
      max: 6,
    });
    expect(plan.map((p) => p.url)).toEqual([
      `${H}/`,
      `${H}/precios`,
      `${H}/contacto`,
      `${H}/mislata`,
      `${H}/blog/a`,
      `${H}/blog/b`,
    ]);
    expect(plan[0]?.role).toBe('home');
    const saas = seoDeployCheckPlan({ startUrl: 'https://trasteros.pro/', scope: 'platform' });
    expect(saas.map((p) => p.url)).toContain('https://trasteros.pro/funcionalidades');
  });

  it('una web que sigue igual no da problemas', () => {
    const a = result([page('/'), page('/precios')], ['k1', 'k2']);
    expect(run(a, a)).toEqual([]);
  });

  it('avisa de lo que deja de ser indexable, de los 5xx y de lo que sale del mapa del sitio', () => {
    const before = result([page('/'), page('/precios'), page('/blog/a')], ['a', 'b', 'c']);
    const now = result(
      [page('/'), page('/precios', { noindex: true }), page('/blog/a', { status: 502 })],
      ['a', 'b'],
    );
    const kinds = run(now, before).map((p) => p.kind);
    expect(kinds).toEqual(['became_noindex', 'server_error', 'left_sitemap']);
  });

  it('lo intencionado y las webs que no deben indexarse no avisan del «noindex»', () => {
    const before = result([page('/'), page('/reservar')]);
    const now = result([page('/'), page('/reservar', { noindex: true, intended: true })]);
    expect(run(now, before)).toEqual([]);
    const off = seoDeployCheckProblems({
      current: result([page('/', { noindex: true })]),
      previous: null,
      siteIndexable: false,
      siteHosts: ['guardalobox.es'],
    });
    expect(off).toEqual([]);
  });

  it('la portada con «noindex», que redirige fuera o que no responde es alta desde la primera vez', () => {
    expect(run(result([page('/', { noindex: true })]))[0]?.kind).toBe('home_noindex');
    expect(
      run(result([page('/', { status: 308, finalUrl: 'https://guardalo.trasteros.pro/' })]))[0]
        ?.kind,
    ).toBe('home_redirect_out');
    expect(run(result([page('/', { status: null, error: 'timeout' })]))[0]).toMatchObject({
      kind: 'no_response',
      severity: 'high',
    });
  });

  it('el mapa que desaparece es alto; uno leído a medias no se compara', () => {
    const before = result([page('/')], ['a', 'b']);
    const lost: SeoDeployCheckResult = {
      pages: [page('/')],
      sitemap: { found: false, complete: false, keys: [], total: 0, error: '404' },
    };
    expect(run(lost, before).map((p) => p.kind)).toEqual(['sitemap_lost']);
    const partial: SeoDeployCheckResult = {
      pages: [page('/')],
      sitemap: { found: true, complete: false, keys: ['a'], total: 1, error: null },
    };
    expect(run(partial, before)).toEqual([]);
  });

  it('la alerta es una por versión y con la gravedad más alta', () => {
    const problems = run(result([page('/', { noindex: true })]));
    const alert = seoDeployCheckAlert({
      id: 'c1',
      version: 'abcdef1234567890',
      finishedAt: '2026-12-02T10:00:00Z',
      problems,
    });
    expect(alert).toMatchObject({
      type: 'deploy_check',
      key: 'deploy_check|abcdef1234567890',
      severity: 'high',
    });
    expect(alert?.title).toContain('abcdef1');
    expect(seoDeployCheckAlert({ id: 'c', version: 'v', finishedAt: '', problems: [] })).toBeNull();
    expect(seoDeployVersionLabel('abcdef1234567890')).toBe('abcdef1');
  });
});

describe('carga inicial del plan de SEO de las webs', () => {
  it('propone las PR con su fecha de fusión en hora de España y sin las ya tratadas', () => {
    const saas = seoWebsPlanProposals('saas');
    const tenant = seoWebsPlanProposals('tenant');
    expect(saas.some((p) => p.sourceRef === 'pr:1040:saas')).toBe(true);
    expect(tenant.some((p) => p.sourceRef === 'pr:1040:tenant')).toBe(false);
    const d1 = tenant.find((p) => p.sourceRef === seoWebsPlanSourceRef(1042, 'tenant'));
    // Fusionada el 2026-11-29T14:19:41Z → 15:19 en Madrid.
    expect(d1).toMatchObject({ changeDate: '2026-11-29', changeTime: '15:19', type: 'redirect' });
    expect(d1?.urls).toContain('/trasteros-en-mislata');
    // La última del plan (fusionada el 2026-12-02T15:48:54Z → 16:48 en Madrid).
    expect(tenant.find((p) => p.sourceRef === seoWebsPlanSourceRef(1067, 'tenant'))).toMatchObject({
      changeDate: '2026-12-02',
      changeTime: '16:48',
    });
    const skipped = seoWebsPlanProposals('tenant', new Set(['pr:1042:tenant']));
    expect(skipped.some((p) => p.sourceRef === 'pr:1042:tenant')).toBe(false);
    // Más recientes primero.
    expect(tenant[0]!.changeDate >= tenant[tenant.length - 1]!.changeDate).toBe(true);
  });
});
