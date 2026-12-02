import http from 'node:http';

import { hash as argonHash } from '@node-rs/argon2';
import request from 'supertest';

import { SeoCrawlFetcher } from '../src/modules/seo-advanced/crawler/seo-crawl-fetcher';
import { SeoDeployCheckService } from '../src/modules/seo-advanced/crawler/seo-deploy-check.service';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import {
  cleanupTenantsById,
  setTenantFeatureOverride,
  setVerifiedCustomDomain,
  withAdminDb,
} from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';

/**
 * SEO Avanzado conectado con las webs (funcionalidad 6 de la segunda revisión):
 * el rastreador separa lo intencionado, la comprobación tras cada despliegue y
 * la carga inicial del plan de SEO de las webs como actuaciones propuestas.
 */
const SUPER_EMAIL = 'seo-webs-super@storageos.local';
const PREFIX = 'E2E webs ';
const HOST = 'e2e-webs-plataforma.es';
const P = `https://${HOST}`;

async function login(app: INestApplication, email: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/admin/auth/login')
    .send({ email, password: 'AdminTest!23' });
  if (res.status !== 200 && res.status !== 201) throw new Error(`login ${res.status}`);
  return res.body.accessToken as string;
}

function doc(path: string, o: { robots?: string; links?: string[]; canonical?: string } = {}) {
  return `<!doctype html><html lang="es"><head>
<title>Página ${path} de trasteros en Valencia con acceso</title>
<meta name="description" content="Todo sobre ${path}: trasteros en Valencia con acceso 24 horas y sin permanencia.">
${o.robots ? `<meta name="robots" content="${o.robots}">` : ''}
<link rel="canonical" href="${o.canonical ?? `${P}${path}`}">
</head><body><h1>Trasteros ${path}</h1>
${(o.links ?? []).map((l) => `<a href="${l}">${l}</a>`).join('\n')}
</body></html>`;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 240; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what}: no llegó`);
}

describe('SEO Avanzado conectado con las webs (e2e)', () => {
  let app: INestApplication;
  let server: http.Server;
  let superToken: string;
  let platformProject = '';
  let owner: VerifiedUser;
  let tenantProject = '';
  const tenantIds: string[] = [];
  /** v1: la web bien; v2: /precios con noindex, /blog con 500 y /vieja fuera del mapa. */
  let version = 1;
  const http_ = () => request(app.getHttpServer());
  const asSuper = () => ({ Authorization: `Bearer ${superToken}` });

  function handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = (req.url ?? '/').replace(/\?.*$/, '');
    const html = (status: number, body: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    switch (path) {
      case '/robots.txt':
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`User-agent: *\nSitemap: ${P}/sitemap.xml\n`);
        return;
      case '/sitemap.xml': {
        const urls = [
          '/',
          '/precios',
          '/funcionalidades',
          '/blog',
          ...(version === 1 ? ['/vieja'] : []),
        ];
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<urlset>${urls.map((u) => `<url><loc>${P}${u}</loc></url>`).join('')}</urlset>`);
        return;
      }
      case '/':
        return html(
          200,
          doc('/', {
            links: [
              '/precios',
              '/funcionalidades',
              '/blog',
              '/reservar?unitTypeId=1',
              '/privacidad',
              '/l/en/blog/x',
            ],
          }),
        );
      case '/precios':
        return html(200, doc('/precios', version === 2 ? { robots: 'noindex' } : {}));
      case '/funcionalidades':
      case '/vieja':
        return html(200, doc(path));
      case '/blog':
        return version === 2 ? html(502, 'caído') : html(200, doc('/blog'));
      case '/reservar':
        return html(200, doc('/reservar', { robots: 'noindex, nofollow' }));
      case '/privacidad':
        return html(200, doc('/privacidad', { robots: 'noindex' }));
      case '/l/en/blog/x':
        return html(200, doc('/l/en/blog/x', { canonical: `${P}/blog/x` }));
      case '/blog/x':
        return html(200, doc('/blog/x'));
      default:
        return html(404, 'no existe');
    }
  }

  async function cleanupPlatform(): Promise<void> {
    await withAdminDb(async (db) => {
      const ids = (
        await db.seoProject.findMany({
          where: { tenantId: null, name: { startsWith: PREFIX } },
          select: { id: true },
        })
      ).map((p) => p.id);
      for (const id of ids) {
        await db.superAdminNotification.deleteMany({ where: { link: { contains: id } } });
      }
      await db.seoProject.deleteMany({ where: { id: { in: ids } } });
      await db.seoDeployVersion.deleteMany({ where: { version: { startsWith: 'e2e-webs-' } } });
      await db.superAdmin.deleteMany({ where: { email: SUPER_EMAIL } });
    });
  }

  async function platformProjectWith(name: string, domain: string): Promise<string> {
    const created = await http_()
      .post('/admin/seo/projects')
      .set(asSuper())
      .send({ name: `${PREFIX}${name}`, strategy: 'national' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await withAdminDb((db) =>
      db.seoProjectDomain.create({
        data: { projectId: id, domain, role: 'primary', gscProperty: `sc-domain:${domain}` },
      }),
    );
    return id;
  }

  beforeAll(async () => {
    await cleanupPlatform();
    const passwordHash = await argonHash('AdminTest!23');
    await withAdminDb((db) =>
      db.superAdmin.create({
        data: { email: SUPER_EMAIL, passwordHash, fullName: 'Super Webs', role: 'superadmin' },
      }),
    );
    server = http.createServer(handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    app = await createTestApp();
    // Todas las peticiones van al servidor simulado: nunca a una web real.
    app.get(SeoCrawlFetcher).useTestRouting({
      port,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    superToken = await login(app, SUPER_EMAIL);
    platformProject = await platformProjectWith('plataforma', HOST);

    // Un negocio con SEO Avanzado y dominio propio: también se vigila.
    owner = await registerVerifiedUser(app, 'seowebsa');
    tenantIds.push(owner.tenantId);
    await setTenantFeatureOverride(owner.slug, 'seo_advanced', true);
    const host = `web.${owner.slug}.es`;
    await setVerifiedCustomDomain(owner.slug, host);
    const res = await http_()
      .post('/seo-advanced/project')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({});
    expect(res.status).toBe(201);
    tenantProject = res.body.id as string;
    await withAdminDb(async (db) => {
      const found = await db.seoProjectDomain.findFirst({
        where: { projectId: tenantProject, role: 'primary' },
      });
      if (!found) {
        await db.seoProjectDomain.create({
          data: {
            tenantId: owner.tenantId,
            projectId: tenantProject,
            domain: host,
            role: 'primary',
            gscProperty: `sc-domain:${host}`,
          },
        });
      }
    });
  });

  afterAll(async () => {
    app.get(SeoCrawlFetcher).useTestRouting(null);
    await app.close();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await cleanupPlatform();
    await cleanupTenantsById(tenantIds);
  });

  it('el rastreador separa lo que la web hace a propósito: va aparte y no cuenta', async () => {
    const start = await http_().post(`/admin/seo/projects/${platformProject}/crawl`).set(asSuper());
    expect(start.status).toBe(200);
    const crawlId = start.body.crawl.id as string;
    await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoCrawl.findFirst({ where: { id: crawlId, status: { in: ['done', 'failed'] } } }),
        ),
      'rastreo',
    );
    const ov = await http_().get(`/admin/seo/projects/${platformProject}/crawl`).set(asSuper());
    expect(ov.status).toBe(200);
    expect(ov.body.intended).toBeGreaterThanOrEqual(3);
    const open = await http_()
      .get(`/admin/seo/projects/${platformProject}/crawl/issues?view=open`)
      .set(asSuper());
    const openUrls = (open.body.items as { url: string; type: string }[]).map(
      (i) => `${i.type} ${i.url}`,
    );
    expect(openUrls.some((u) => u.includes('/reservar') || u.includes('/privacidad'))).toBe(false);
    expect(openUrls.some((u) => u.startsWith('canonical_other') && u.includes('/l/en/'))).toBe(
      false,
    );
    const intended = await http_()
      .get(`/admin/seo/projects/${platformProject}/crawl/issues?view=intended`)
      .set(asSuper());
    expect(intended.status).toBe(200);
    const items = intended.body.items as {
      url: string;
      type: string;
      intended: boolean;
      severity: string;
    }[];
    expect(items.every((i) => i.intended && i.severity === 'low')).toBe(true);
    expect(items.map((i) => i.type).sort()).toEqual(
      expect.arrayContaining(['canonical_other', 'noindex', 'nofollow']),
    );
    const crawl = await withAdminDb((db) =>
      db.seoCrawl.findUniqueOrThrow({ where: { id: crawlId } }),
    );
    expect((crawl.summary as { intended?: number }).intended).toBeGreaterThanOrEqual(3);
  });

  it('tras un despliegue comprueba la web una sola vez por versión y avisa de lo que se rompe', async () => {
    const deploy = app.get(SeoDeployCheckService);
    const v1 = `e2e-webs-${Date.now()}-a`;
    const first = await deploy.detect(v1);
    expect(first.isNew).toBe(true);
    expect(first.projects).toBeGreaterThanOrEqual(2);
    // La misma versión (otra réplica, otro arranque) ya no encola nada.
    expect(await deploy.detect(v1)).toEqual({ isNew: false, projects: 0 });
    const c1 = await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoDeployCheck.findFirst({
            where: { projectId: platformProject, version: v1, status: { in: ['done', 'failed'] } },
          }),
        ),
      'comprobación v1',
    );
    expect(c1.status).toBe('done');
    expect(c1.problems).toEqual([]);
    const pages = (c1.results as { pages: { url: string }[] }).pages.map((p) => p.url);
    expect(pages).toEqual(
      expect.arrayContaining([`${P}/`, `${P}/precios`, `${P}/funcionalidades`]),
    );
    expect(pages.length).toBeLessThanOrEqual(20);
    // El negocio con dominio propio también se comprobó.
    await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoDeployCheck.findFirst({
            where: { projectId: tenantProject, version: v1, status: { in: ['done', 'failed'] } },
          }),
        ),
      'comprobación del negocio',
    );

    // Versión nueva que rompe la web.
    version = 2;
    const v2 = `e2e-webs-${Date.now()}-b`;
    await deploy.detect(v2);
    const c2 = await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoDeployCheck.findFirst({
            where: { projectId: platformProject, version: v2, status: { in: ['done', 'failed'] } },
          }),
        ),
      'comprobación v2',
    );
    const kinds = (c2.problems as { kind: string }[]).map((p) => p.kind).sort();
    expect(kinds).toEqual(['became_noindex', 'left_sitemap', 'server_error']);
    // La alerta y su aviso.
    const alert = await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoAlert.findFirst({
            where: { projectId: platformProject, type: 'deploy_check', status: 'open' },
          }),
        ),
      'alerta',
    );
    expect(alert.dedupKey).toBe(`deploy_check|${v2}`);
    expect(alert.severity).toBe('high');
    const notice = await withAdminDb((db) =>
      db.superAdminNotification.findFirst({
        where: { type: 'seo.deploy_check', link: { contains: platformProject } },
      }),
    );
    expect(notice).not.toBeNull();
    const ov = await http_().get(`/admin/seo/projects/${platformProject}/crawl`).set(asSuper());
    expect(ov.body.deployCheck.version).toBe(v2);
    expect(ov.body.deployCheck.problems).toHaveLength(3);

    // Se arregla: «Comprobar ahora» sale limpio y la alerta se resuelve sola.
    version = 1;
    const now = await http_()
      .post(`/admin/seo/projects/${platformProject}/crawl/deploy-checks`)
      .set(asSuper());
    expect(now.status).toBe(200);
    await waitFor(
      () =>
        withAdminDb((db) =>
          db.seoDeployCheck.findFirst({
            where: { id: now.body.id, status: { in: ['done', 'failed'] } },
          }),
        ),
      'comprobación manual',
    );
    // La alerta se resuelve sola al revisar las alertas tras la comprobación limpia.
    const after = await waitFor(
      () =>
        withAdminDb((db) => db.seoAlert.findFirst({ where: { id: alert.id, status: 'resolved' } })),
      'alerta resuelta',
    );
    expect(after.status).toBe('resolved');
    // El negocio ve las comprobaciones de su proyecto.
    const tenantTry = await http_()
      .get('/seo-advanced/crawl/deploy-checks')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    expect(tenantTry.status).toBe(200);
    expect((tenantTry.body as { version: string }[]).every((c) => c.version.length > 0)).toBe(true);
  });

  it('carga inicial: las PR del plan se proponen en trasteros.pro y en GUÁRDALO y se apuntan de una vez', async () => {
    const saas = await platformProjectWith('saas', 'trasteros.pro');
    const guardalo = await platformProjectWith('guardalo', 'guardalobox.es');
    const list = await http_()
      .get(`/admin/seo/projects/${saas}/annotations/proposals`)
      .set(asSuper());
    expect(list.status).toBe(200);
    const refs = (list.body.items as { sourceRef: string }[]).map((i) => i.sourceRef);
    expect(refs).toContain('pr:1040:saas');
    expect(refs.some((r) => r.endsWith(':tenant'))).toBe(false);
    const g = await http_()
      .get(`/admin/seo/projects/${guardalo}/annotations/proposals`)
      .set(asSuper());
    expect((g.body.items as { sourceRef: string }[]).map((i) => i.sourceRef)).toContain(
      'pr:1042:tenant',
    );
    // Otro proyecto cualquiera no recibe la carga.
    const other = await http_()
      .get(`/admin/seo/projects/${platformProject}/annotations/proposals`)
      .set(asSuper());
    expect(other.body.items).toEqual([]);

    const done = await http_()
      .post(`/admin/seo/projects/${saas}/annotations/proposals/confirm-many`)
      .set(asSuper())
      .send({ sourceRefs: refs });
    expect(done.status).toBe(200);
    expect(done.body.confirmed).toBe(refs.length);
    const changes = await withAdminDb((db) =>
      db.seoSiteChange.findMany({ where: { projectId: saas, source: 'auto' } }),
    );
    expect(changes).toHaveLength(refs.length);
    const pr1040 = changes.find((c) => c.sourceRef === 'pr:1040:saas');
    expect(pr1040?.changeDate.toISOString().slice(0, 10)).toBe('2026-11-30');
    // Idempotente: lo apuntado no vuelve a proponerse ni se duplica.
    const again = await http_()
      .get(`/admin/seo/projects/${saas}/annotations/proposals`)
      .set(asSuper());
    expect(again.body.items).toEqual([]);
    const twice = await http_()
      .post(`/admin/seo/projects/${saas}/annotations/proposals/confirm-many`)
      .set(asSuper())
      .send({ sourceRefs: refs });
    expect(twice.body).toEqual({ confirmed: 0, skipped: refs.length });
  });
});
