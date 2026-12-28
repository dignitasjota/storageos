import { ConfigService } from '@nestjs/config';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const PANEL = new URL(process.env.WEB_BASE_URL ?? 'http://localhost:3000').origin;
const SUBDOMAIN = 'https://otro-negocio.trasteros.pro';
const CUSTOM_DOMAIN = 'https://www.trasteros-garcia.com';
const TENANT_HOSTS = [SUBDOMAIN, CUSTOM_DOMAIN].map((o) => new URL(o).hostname);

describe('Origen de las rutas con cookie y CORS por grupo de rutas (e2e)', () => {
  let app: INestApplication;
  let user: VerifiedUser;

  beforeAll(async () => {
    app = await createTestApp({
      corsTenantHost: (host) => Promise.resolve(TENANT_HOSTS.includes(host)),
    });
    user = await registerVerifiedUser(app, 'origin-guard');
  });
  afterAll(async () => {
    await app.close();
  }, 180_000);

  const http = () => request(app.getHttpServer());
  const post = (path: string, origin: string) => http().post(path).set('Origin', origin);
  const preflight = (path: string, origin: string) =>
    http()
      .options(path)
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');

  it.each([SUBDOMAIN, CUSTOM_DOMAIN, 'https://ajeno.example', 'null'])(
    'no renueva la sesión desde %s, y la cookie sigue valiendo después',
    async (origin) => {
      const res = await post('/auth/refresh', origin).set('Cookie', user.refreshCookie);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('origin_not_allowed');
      expect(res.headers['set-cookie']).toBeUndefined();
    },
  );

  it.each([
    '/auth/login',
    '/auth/verify-email',
    '/auth/2fa/challenge',
    '/auth/2fa/enrol-required/verify',
    '/invitations/token/x.y/accept',
    '/admin/auth/login',
    '/admin/auth/2fa/challenge',
    '/admin/auth/refresh',
  ])('rechaza %s desde la web de un negocio antes de leer el cuerpo', async (path) => {
    const res = await post(path, SUBDOMAIN).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('origin_not_allowed');
  });

  it('entra, renueva y sale desde el panel', async () => {
    const login = await post('/auth/login', PANEL)
      .send({ tenantSlug: user.slug, email: user.email, password: user.password })
      .expect(200);
    const cookie = ([] as string[])
      .concat(login.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('refresh_token='))!;
    const refreshed = await post('/auth/refresh', PANEL).set('Cookie', cookie).expect(200);
    const next = ([] as string[])
      .concat(refreshed.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('refresh_token='))!;
    await post('/auth/logout', PANEL)
      .set('Authorization', `Bearer ${refreshed.body.accessToken}`)
      .set('Cookie', next)
      .expect(204);
  });

  it('sin cabecera Origin (no es un navegador) sigue funcionando', async () => {
    await http()
      .post('/auth/login')
      .send({ tenantSlug: user.slug, email: user.email, password: user.password })
      .expect(200);
  });

  it.each([
    '/v1/auth/refresh',
    '/v1/auth/me',
    '/v1/settings/api-keys',
    '/v1/admin/tenants',
    '/v1/customers/x/portal-link',
    '/auth/refresh',
  ])('CORS: %s no admite las webs de los negocios', async (path) => {
    for (const origin of [SUBDOMAIN, CUSTOM_DOMAIN]) {
      const res = await preflight(path, origin);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    const panel = await preflight(path, PANEL);
    expect(panel.headers['access-control-allow-origin']).toBe(PANEL);
    expect(panel.headers['access-control-allow-credentials']).toBe('true');
  });

  it.each([
    '/v1/portal/me/invoices',
    '/v1/portal/login/request',
    '/v1/public/move-in/book/negocio',
    '/v1/public/waitlist/negocio/options?x=1',
    '/public/landing/negocio/contact',
    '/public/widget/negocio/leads',
    '/public/marketing/go/abc',
  ])('CORS: %s admite las webs de los negocios, con credenciales', async (path) => {
    for (const origin of [SUBDOMAIN, CUSTOM_DOMAIN, PANEL]) {
      const res = await preflight(path, origin);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    }
    const other = await preflight(path, 'https://ajeno.example');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('con ORIGIN_PROTECTION=off vuelve a lo anterior', async () => {
    // La configuración se lee al importar el módulo: se sustituye al leerla.
    const original = ConfigService.prototype.get;
    const spy = jest.spyOn(ConfigService.prototype, 'get').mockImplementation(function (
      this: ConfigService,
      ...args: unknown[]
    ) {
      if (args[0] === 'ORIGIN_PROTECTION') return 'off';
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    const off = await createTestApp({ corsTenantHost: () => Promise.resolve(true) });
    try {
      const server = off.getHttpServer();
      const login = await request(server)
        .post('/auth/login')
        .set('Origin', SUBDOMAIN)
        .send({ tenantSlug: user.slug, email: user.email, password: user.password })
        .expect(200);
      expect(login.headers['access-control-allow-origin']).toBe(SUBDOMAIN);
    } finally {
      spy.mockRestore();
      await off.close();
    }
  }, 180_000);
});
