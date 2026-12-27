import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { RateLimitRedis } from '../src/modules/security-events/rate-limit-redis';
import { RedisThrottlerStorage } from '../src/modules/security-events/redis-throttler-storage';

import { registerVerifiedUser } from './helpers/auth-flow';
import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Freno por cuenta: los intentos llegan cada uno desde una IP distinta (el
 * límite por IP está apagado en las pruebas y de todos modos no los frenaría).
 */
describe('Freno por cuenta (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_ADMIN_URL! });
  let nextIp = 0;
  const run = Date.now().toString(36);

  const freshIp = () => `203.0.${Math.floor(++nextIp / 250)}.${(nextIp % 250) + 1}`;
  const post = (path: string, body: object, ip = freshIp()) =>
    request(app.getHttpServer()).post(path).set('X-Forwarded-For', ip).send(body);

  beforeAll(async () => {
    app = await createTestApp();
    await clearCounters();
  });

  afterAll(async () => {
    await clearCounters();
    await app.close();
    await cleanupTestTenants();
    await db.$disconnect();
  });

  async function clearCounters(): Promise<void> {
    await app.get(RateLimitRedis).run(async (client) => {
      const keys = await client.keys('auth:*');
      if (keys.length > 0) await client.del(...keys);
    });
  }

  async function failTimes(path: string, body: object, times: number): Promise<void> {
    for (let i = 0; i < times; i++) await post(path, body).expect(401);
  }

  it('el límite por IP se cuenta en Redis, lo comparten las réplicas y el corte no se alarga', async () => {
    // La misma conexión de la aplicación pero sin su plazo de 1 s: en una máquina
    // cargada una orden puede tardar más, el almacenamiento pasa a contar en memoria
    // y cada réplica cuenta por su lado. Aquí un fallo de Redis tiene que verse.
    const client = (await app
      .get(RateLimitRedis)
      .run(async (c) => c.duplicate({ commandTimeout: 10_000, enableOfflineQueue: true })))!;
    const redis = { run: <T>(work: (c: typeof client) => Promise<T>) => work(client) };
    const replicas = [0, 1].map(
      () => new RedisThrottlerStorage(redis as unknown as RateLimitRedis),
    );
    const key = `spec-${run}`;
    const hit = (i: number) => replicas[i % 2]!.increment(key, 60_000, 3, 60_000, 'default');
    await hit(0);
    await hit(1);
    await expect(hit(2)).resolves.toMatchObject({ totalHits: 3, isBlocked: false });
    const blocked = await hit(3);
    expect(blocked.isBlocked).toBe(true);
    const later = await hit(4);
    expect(later.isBlocked).toBe(true);
    expect(later.timeToBlockExpire).toBeLessThanOrEqual(blocked.timeToBlockExpire);
    await expect(client.pttl(`thr:block:default:${key}`)).resolves.toBeGreaterThan(0);
    await client.del(`thr:block:default:${key}`);
    client.disconnect();
    replicas.forEach((r) => r.onApplicationShutdown());
  });

  it('equipo: frena la cuenta, avisa al titular y recuperar la contraseña la libera', async () => {
    const owner = await registerVerifiedUser(app, `freno${run}`);
    const good = { tenantSlug: owner.slug, email: owner.email, password: owner.password };
    const bad = { ...good, password: 'no-es-esta-Clave1' };
    const homeIp = freshIp();
    await post('/auth/login', good, homeIp).expect(200);

    // Un acierto antes del tope reinicia la cuenta.
    await failTimes('/auth/login', bad, 9);
    await post('/auth/login', good).expect(200);

    await failTimes('/auth/login', bad, 10);
    const locked = await post('/auth/login', good).expect(429);
    expect(locked.body.code).toBe('account_temporarily_locked');

    await waitForEmail(owner.email, { subjectIncludes: 'Intentos de entrada' });

    // Desde donde ya había entrado, el titular no depende de lo que hagan otros.
    await post('/auth/login', good, homeIp).expect(200);

    // Y la recuperación de contraseña quita el freno.
    await failTimes('/auth/login', bad, 10);
    await post('/auth/login', good).expect(429);
    await post('/auth/password/forgot', { tenantSlug: owner.slug, email: owner.email }).expect(204);
    const mail = await waitForEmail(owner.email, { subjectIncludes: 'Restablece' });
    const token = extractToken(mail.Text, 'reset-password');
    const password = 'OtraClaveNueva9';
    await post('/auth/password/reset', { token, password }).expect(204);
    await post('/auth/login', { ...good, password }).expect(200);
  });

  it('una cuenta que no existe se frena igual (no delata cuáles existen)', async () => {
    const body = {
      tenantSlug: 'no-existe-nadie',
      email: 'nadie@example.com',
      password: 'x1234567',
    };
    await failTimes('/auth/login', body, 10);
    await post('/auth/login', body).expect(429);
  });

  it('área de clientes: frena la cuenta y rechaza contraseñas comunes', async () => {
    const owner = await registerVerifiedUser(app, `frenop${run}`);
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const email = `inquilino-${tenant.id.slice(0, 8)}@example.com`;
    await db.customer.create({
      data: {
        tenantId: tenant.id,
        customerType: 'individual',
        firstName: 'Ana',
        email,
        portalAccessEnabled: true,
        portalPasswordHash: await argonHash('ClaveDeAna77'),
      },
    });
    const good = { tenantSlug: owner.slug, email, password: 'ClaveDeAna77' };
    await post('/portal/login/password', good).expect(200);
    await failTimes('/portal/login/password', { ...good, password: 'otra-mala' }, 10);
    const locked = await post('/portal/login/password', good).expect(429);
    expect(locked.body.code).toBe('account_temporarily_locked');
    await waitForEmail(email, { subjectIncludes: 'Intentos de entrada' });

    await post('/portal/login/forgot', { tenantSlug: owner.slug, email }).expect(204);
    const mail = await waitForEmail(email, { subjectIncludes: 'Restablece' });
    const token = /portal\/reset\?token=([0-9a-f]+\.[A-Za-z0-9_-]+)/.exec(
      mail.Text || mail.HTML,
    )![1]!;
    await post('/portal/login/reset', { token, password: 'password123' }).expect(400);
    await post('/portal/login/reset', { token, password: 'ClaveNuevaDeAna8' }).expect(200);
    await post('/portal/login/password', { ...good, password: 'ClaveNuevaDeAna8' }).expect(200);
  });
});
