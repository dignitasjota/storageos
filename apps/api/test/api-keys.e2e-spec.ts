/**
 * E2E tests del sub-bloque 14A.3: API keys (tokens Bearer alternativos al
 * JWT del usuario). Cubre creacion, listado, verify via /integrations/whoami,
 * revoke, aislamiento cross-tenant y enforcement de rol `owner`.
 */
import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { ApiKeysService } from '../src/modules/integrations/api-keys.service';
import { ConfigHealthService } from '../src/modules/users/config-health.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('API keys (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('owner crea API key, recibe plaintext UNA vez y luego la ve sin plaintext', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-create');

    const create = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: 'Integration test', scopes: ['invoices:read', 'invoices:write'] });

    expect(create.status).toBe(201);
    expect(create.body.id).toBeDefined();
    expect(create.body.keyPlaintext).toMatch(/^sk_live_[0-9a-f-]{36}\./);
    expect(create.body.keyPrefix).toBe(
      `sk_live_${owner.tenantId}.${create.body.id.replace(/-/g, '')}`,
    );
    expect(create.body.scopes).toEqual(['invoices:read', 'invoices:write']);
    expect(create.body.revokedAt).toBeNull();

    const list = await request(app.getHttpServer())
      .get('/settings/api-keys')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect(list.body.length).toBeGreaterThanOrEqual(1);
    const row = list.body.find((r: { id: string }) => r.id === create.body.id);
    expect(row).toBeDefined();
    expect(row.keyPlaintext).toBeUndefined();
    expect(row.keyPrefix).toBe(create.body.keyPrefix);
  });

  it('verifica API key autenticando una request via /integrations/whoami', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-verify');

    const create = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: 'Verify test', scopes: ['invoices:read'] });
    expect(create.status).toBe(201);
    const apiKey = create.body.keyPlaintext as string;

    const whoami = await request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', `Bearer ${apiKey}`);
    expect(whoami.status).toBe(200);
    expect(whoami.body.tenantId).toBe(owner.tenantId);
    expect(whoami.body.apiKeyId).toBe(create.body.id);
  });

  it('revoca una API key y deja de funcionar', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-revoke');
    const create = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: 'To revoke', scopes: ['invoices:read'] });
    expect(create.status).toBe(201);
    const apiKey = create.body.keyPlaintext as string;
    const apiKeyId = create.body.id as string;

    const before = await request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', `Bearer ${apiKey}`);
    expect(before.status).toBe(200);

    const revoke = await request(app.getHttpServer())
      .delete(`/settings/api-keys/${apiKeyId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(revoke.status).toBe(200);
    expect(revoke.body.revokedAt).toBeTruthy();

    const after = await request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', `Bearer ${apiKey}`);
    expect(after.status).toBe(401);
    expect(after.body.code).toBe('api_key_invalid');
  });

  it('aislamiento cross-tenant: tenant_b no ve api keys de tenant_a', async () => {
    const ownerA = await registerVerifiedUser(app, 'apikey-iso-a');
    const ownerB = await registerVerifiedUser(app, 'apikey-iso-b');

    const createA = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .set('Authorization', `Bearer ${ownerA.accessToken}`)
      .send({ name: 'A only', scopes: ['invoices:read'] });
    expect(createA.status).toBe(201);
    const idA = createA.body.id as string;

    const listB = await request(app.getHttpServer())
      .get('/settings/api-keys')
      .set('Authorization', `Bearer ${ownerB.accessToken}`);
    expect(listB.status).toBe(200);
    expect(listB.body.find((r: { id: string }) => r.id === idA)).toBeUndefined();

    // Revocar la key de A desde B debe devolver 404 (RLS la oculta).
    const revokeB = await request(app.getHttpServer())
      .delete(`/settings/api-keys/${idA}`)
      .set('Authorization', `Bearer ${ownerB.accessToken}`);
    expect(revokeB.status).toBe(404);
  });

  it('sin JWT, los endpoints de panel responden 401', async () => {
    const noAuth = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .send({ name: 'no auth', scopes: ['invoices:read'] });
    expect(noAuth.status).toBe(401);

    const listNoAuth = await request(app.getHttpServer()).get('/settings/api-keys');
    expect(listNoAuth.status).toBe(401);
  });

  it('rechaza tokens con formato invalido', async () => {
    const res1 = await request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', 'Bearer not_a_valid_token');
    expect(res1.status).toBe(401);

    const res2 = await request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', 'Bearer sk_live_invalid.format');
    expect(res2.status).toBe(401);

    const res3 = await request(app.getHttpServer()).get('/integrations/whoami');
    expect(res3.status).toBe(401);
  });

  // ============================================================================
  // Sub-bloque 15A.3 — Enforcement de scopes en `ApiKeyGuard`.
  // ============================================================================

  describe('scopes enforcement (15A.3)', () => {
    it('crea API key sin scopes => 400 scope_required', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-default');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'No scopes' });
      expect(create.status).toBe(400);
      expect(create.body.code).toBe('scope_required');
    });

    it('crea API key con scopes=[] => 400 scope_required', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-empty');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Empty scopes', scopes: [] });
      expect(create.status).toBe(400);
      expect(create.body.code).toBe('scope_required');
    });

    it('crea API key con scope incluyendo invoices:read => /whoami devuelve 200', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-ok');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Read invoices', scopes: ['invoices:read'] });
      expect(create.status).toBe(201);
      expect(create.body.scopes).toEqual(['invoices:read']);

      const whoami = await request(app.getHttpServer())
        .get('/integrations/whoami')
        .set('Authorization', `Bearer ${create.body.keyPlaintext}`);
      expect(whoami.status).toBe(200);
    });

    it('crea API key sin invoices:read => /whoami responde 403 insufficient_scope', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-denied');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Customers only', scopes: ['customers:read'] });
      expect(create.status).toBe(201);
      expect(create.body.scopes).toEqual(['customers:read']);

      const whoami = await request(app.getHttpServer())
        .get('/integrations/whoami')
        .set('Authorization', `Bearer ${create.body.keyPlaintext}`);
      expect(whoami.status).toBe(403);
      expect(whoami.body.code).toBe('insufficient_scope');
      expect(whoami.body.details?.requiredScope).toBe('invoices:read');
    });

    it('rechaza con 400 invalid_scope si el body trae un scope desconocido', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-invalid');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Bad scope', scopes: ['nope:read'] });
      // El Zod schema ya rechaza valores fuera del enum publico => 400.
      expect(create.status).toBe(400);
    });

    it('crear con los 5 scopes publicos => backend comprime a [*]', async () => {
      const owner = await registerVerifiedUser(app, 'apikey-scopes-all5');

      const create = await request(app.getHttpServer())
        .post('/settings/api-keys')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          name: 'All five',
          scopes: [
            'invoices:read',
            'invoices:write',
            'contracts:read',
            'customers:read',
            'webhooks:trigger',
          ],
        });
      expect(create.status).toBe(201);
      expect(create.body.scopes).toEqual(['*']);

      const whoami = await request(app.getHttpServer())
        .get('/integrations/whoami')
        .set('Authorization', `Bearer ${create.body.keyPlaintext}`);
      expect(whoami.status).toBe(200);
    });
  });

  async function newKey(token: string, extra: Record<string, unknown> = {}) {
    const res = await request(app.getHttpServer())
      .post('/settings/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Caducidad', scopes: ['invoices:read'], ...extra });
    expect(res.status).toBe(201);
    return res.body as { id: string; keyPlaintext: string; expiresAt: string | null };
  }

  function whoami(key: string) {
    return request(app.getHttpServer())
      .get('/integrations/whoami')
      .set('Authorization', `Bearer ${key}`);
  }

  async function db() {
    return app.get(PrismaAdminService);
  }

  it('la clave de un negocio borrado o dado de baja no vale; la del suspendido sí', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-tenant');
    const key = await newKey(owner.accessToken);
    const admin = await db();
    const setTenant = (data: { status?: 'active' | 'suspended' | 'cancelled'; deletedAt?: Date }) =>
      admin.tenant.update({ where: { id: owner.tenantId }, data });

    await setTenant({ status: 'suspended' });
    expect((await whoami(key.keyPlaintext)).status).toBe(200);
    await setTenant({ status: 'cancelled' });
    expect((await whoami(key.keyPlaintext)).status).toBe(401);
    await setTenant({ status: 'active', deletedAt: new Date() });
    expect((await whoami(key.keyPlaintext)).status).toBe(401);
  });

  it('una clave caducada no vale y sin caducidad no cambia nada', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-expiry');
    const forever = await newKey(owner.accessToken);
    expect(forever.expiresAt).toBeNull();
    const short = await newKey(owner.accessToken, { expiresInDays: 30 });
    expect(new Date(short.expiresAt!).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect((await whoami(short.keyPlaintext)).status).toBe(200);

    await (
      await db()
    ).apiKey.update({
      where: { id: short.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await whoami(short.keyPlaintext)).status).toBe(401);
    expect((await whoami(forever.keyPlaintext)).status).toBe(200);
  });

  it('rotar da una clave nueva y la anterior vale 24 h, una sola vez', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-rotate');
    const old = await newKey(owner.accessToken, { expiresInDays: 90 });
    const rotate = (id: string) =>
      request(app.getHttpServer())
        .post(`/settings/api-keys/${id}/rotate`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

    const rotated = await rotate(old.id);
    expect(rotated.status).toBe(201);
    expect(rotated.body.id).not.toBe(old.id);
    expect(rotated.body.scopes).toEqual(['invoices:read']);
    const lifetime = new Date(rotated.body.expiresAt).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(89 * 86_400_000);
    expect((await whoami(old.keyPlaintext)).status).toBe(200);
    expect((await whoami(rotated.body.keyPlaintext)).status).toBe(200);

    const row = await (await db()).apiKey.findUniqueOrThrow({ where: { id: old.id } });
    const overlap = row.expiresAt!.getTime() - Date.now();
    expect(overlap).toBeGreaterThan(23 * 3_600_000);
    expect(overlap).toBeLessThanOrEqual(24 * 3_600_000);

    const again = await rotate(old.id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('api_key_rotated');
  });

  it('avisa una vez antes de caducar y sale en «Conviene revisar»', async () => {
    const owner = await registerVerifiedUser(app, 'apikey-notice');
    await newKey(owner.accessToken);
    await newKey(owner.accessToken, { expiresInDays: 5 });
    const service = app.get(ApiKeysService);
    await service.notifyExpiring();
    await service.notifyExpiring();
    const notices = await (
      await db()
    ).notification.findMany({
      where: { tenantId: owner.tenantId, type: 'api_key.expiring' },
    });
    expect(notices).toHaveLength(1);

    const health = await request(app.getHttpServer())
      .get('/settings/tenant/health')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(health.status).toBe(200);
    const items = JSON.stringify(health.body);
    expect(items).toContain('api_keys_expiring');
    expect(items).not.toContain('api_keys_inactive_creator');

    await (
      await db()
    ).user.updateMany({
      where: { tenantId: owner.tenantId },
      data: { isActive: false },
    });
    const found = await app.get(ConfigHealthService).check(owner.tenantId);
    expect(found.map((i) => i.key)).toContain('api_keys_inactive_creator');
  });
});
