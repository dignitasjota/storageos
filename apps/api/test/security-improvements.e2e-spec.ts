import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { SecurityAlertsService } from '../src/modules/admin/security-alerts.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** IP públicas propias de esta pasada: no chocan con restos de otras suites. */
const NET = `45.${10 + Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 250)}`;
const ip = (n: number) => `${NET}.${n}`;
const PRIVATE_IP = '10.77.3.9';
const RUN = Date.now().toString(36);

describe('Mejoras de alertas, bloqueos y eventos de seguridad (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: Record<string, string>;
  let adminId: string;

  const http = () => request(app.getHttpServer());
  const scan = () => app.get(SecurityAlertsService).scanAndAlert();
  const blockOf = (value: string) => db.securityBlock.findFirst({ where: { value } });

  async function fail(
    address: string,
    times: number,
    extra: { email?: string; slug?: string; userAgent?: string } = {},
  ) {
    await db.securityEvent.createMany({
      data: Array.from({ length: times }, () => ({
        eventType: 'login_failed_wrong_password' as const,
        ipAddress: address,
        emailAttempted: extra.email ?? null,
        tenantSlugAttempted: extra.slug ?? null,
        userAgent: extra.userAgent ?? null,
      })),
    });
  }

  async function cleanup() {
    await db.securityBlock.deleteMany({});
    await db.securityBlockHistory.deleteMany({});
    await db.platformSecuritySettings.deleteMany({});
    await db.securityEvent.deleteMany({
      where: {
        OR: [{ emailAttempted: { contains: RUN } }, { userAgent: `agente-${RUN}` }],
      },
    });
    await db.$executeRawUnsafe(
      `DELETE FROM security_events WHERE host(ip_address) LIKE '${NET}.%' OR host(ip_address) = '${PRIVATE_IP}'`,
    );
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await cleanup();
    app = await createTestApp();
    const admin = await seedSuperAdmin('mejoras-sec');
    adminId = admin.id;
    const session = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${session.body.accessToken}` };
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.$disconnect();
  });

  it('el bloqueo automático viene encendido y apagado no bloquea', async () => {
    const settings = await http().get('/admin/security-settings').set(auth).expect(200);
    expect(settings.body).toMatchObject({
      autoBlockEnabled: true,
      autoBlockThreshold: 30,
      autoBlockHours: 24,
    });
    await http()
      .put('/admin/security-settings')
      .set(auth)
      .send({ autoBlockEnabled: false })
      .expect(200);
    await fail(ip(1), 40);
    await scan();
    expect(await blockOf(ip(1))).toBeNull();
  });

  it('encendido, bloquea la IP reincidente y no las protegidas', async () => {
    await http()
      .put('/admin/security-settings')
      .set(auth)
      .send({ autoBlockEnabled: true, autoBlockThreshold: 5 })
      .expect(400);
    await http()
      .put('/admin/security-settings')
      .set(auth)
      .send({ autoBlockEnabled: true, autoBlockThreshold: 10, autoBlockHours: 2 })
      .expect(200);

    // Desde esta entró un super admin.
    await db.superAdminSession.create({
      data: {
        superAdminId: adminId,
        refreshTokenHash: 'x',
        ipAddress: ip(2),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    // Esta la comparten tres personas de un negocio.
    const owner = await registerVerifiedUser(app, 'secshared');
    const user = await db.user.findFirstOrThrow({ where: { email: owner.email } });
    const others = await Promise.all(
      [1, 2].map((n) =>
        db.user.create({
          data: {
            tenantId: user.tenantId,
            email: `compa${n}-${RUN}@example.com`,
            passwordHash: user.passwordHash,
            fullName: `Compañía ${n}`,
            role: 'staff',
          },
        }),
      ),
    );
    await db.session.createMany({
      data: [user, ...others].map((u) => ({
        tenantId: u.tenantId,
        userId: u.id,
        refreshTokenHash: 'x',
        ipAddress: ip(3),
        expiresAt: new Date(Date.now() + 3_600_000),
      })),
    });
    for (const address of [ip(2), ip(3), PRIVATE_IP]) await fail(address, 15);
    await fail(ip(4), 9);

    await scan();

    const block = await blockOf(ip(1));
    expect(block).toMatchObject({ source: 'auto', createdById: null });
    const hours = (block!.expiresAt!.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(1.9);
    expect(hours).toBeLessThanOrEqual(2);
    for (const address of [ip(2), ip(3), ip(4), PRIVATE_IP]) {
      expect(await blockOf(address)).toBeNull();
    }
    const notice = await db.superAdminNotification.findFirst({
      where: { body: { contains: ip(1) }, link: '/admin/security-dashboard#bloqueos' },
    });
    expect(notice).not.toBeNull();
    const logged = await db.superAdminAuditLog.findMany({
      where: { action: 'admin.security_block.auto_created' },
    });
    expect(JSON.stringify(logged.map((l) => l.changes))).toContain(ip(1));
  });

  it('deshacer lo quita, queda quién lo hizo y no se vuelve a bloquear sola', async () => {
    const block = await blockOf(ip(1));
    await http().delete(`/admin/security-blocks/${block!.id}`).set(auth).expect(204);
    await fail(ip(1), 20);
    await scan();
    expect(await blockOf(ip(1))).toBeNull();

    const history = await http()
      .get(`/admin/security-blocks/history?value=${ip(1)}`)
      .set(auth)
      .expect(200);
    expect(history.body).toHaveLength(1);
    expect(history.body[0]).toMatchObject({
      source: 'auto',
      endedHow: 'removed',
      endedByName: 'Test mejoras-sec',
    });
  });

  it('el historial guarda motivo y autor de cada bloqueo, también al cambiarlo o caducar', async () => {
    const email = `historial-${RUN}@example.com`;
    const create = (body: Record<string, unknown>) =>
      http()
        .post('/admin/security-blocks')
        .set(auth)
        .send({ kind: 'email', value: email, ...body })
        .expect(204);
    await create({ reason: 'primero', expiresInHours: 1 });
    await create({ reason: 'segundo', expiresInHours: 5 });
    await db.$executeRaw`
      UPDATE security_blocks SET expires_at = now() - interval '1 minute' WHERE value = ${email}`;
    await db.$executeRaw`
      UPDATE security_block_history SET expires_at = now() - interval '1 minute'
      WHERE value = ${email} AND ended_at IS NULL`;

    const history = await http()
      .get(`/admin/security-blocks/history?value=${email}`)
      .set(auth)
      .expect(200);
    expect(history.body).toEqual([
      expect.objectContaining({
        reason: 'segundo',
        createdByName: 'Test mejoras-sec',
        endedHow: 'expired',
      }),
      expect.objectContaining({ reason: 'primero', endedHow: 'replaced' }),
    ]);
  });

  it('agrupa por IP y por email y enseña lo que hay detrás', async () => {
    const owner = await registerVerifiedUser(app, 'secgroups');
    const stranger = `nadie-${RUN}@example.com`;
    const agent = `agente-${RUN}`;
    await fail(ip(20), 3, { email: owner.email, slug: owner.slug, userAgent: agent });
    await fail(ip(20), 2, { email: stranger, userAgent: agent });
    await fail(ip(21), 1, { email: owner.email, slug: owner.slug });

    const byIp = await http()
      .get(`/admin/security-events/groups?by=ip&ipAddress=${ip(20)}`)
      .set(auth)
      .expect(200);
    expect(byIp.body.items).toEqual([
      expect.objectContaining({
        key: ip(20),
        count: 5,
        distinctEmails: 2,
        distinctTenants: 1,
        types: [{ eventType: 'login_failed_wrong_password', count: 5 }],
      }),
    ]);

    const byEmail = await http()
      .get(
        `/admin/security-events/groups?by=email&emailAttempted=${encodeURIComponent(owner.email)}`,
      )
      .set(auth)
      .expect(200);
    expect(byEmail.body.items).toEqual([
      expect.objectContaining({ key: owner.email.toLowerCase(), count: 4, distinctIps: 2 }),
    ]);
    // Un guion bajo o un % se buscan tal cual: no son comodines.
    const wildcard = await http()
      .get('/admin/security-events/groups?by=email&emailAttempted=%25')
      .set(auth)
      .expect(200);
    expect(wildcard.body.items).toEqual([]);

    const detail = await http()
      .get(`/admin/security-events/groups/detail?by=ip&key=${ip(20)}`)
      .set(auth)
      .expect(200);
    expect(detail.body.total).toBe(5);
    expect(detail.body.browsers).toEqual([{ userAgent: agent, count: 5 }]);
    expect(detail.body.tenants).toHaveLength(1);
    expect(detail.body.related.map((r: { value: string }) => r.value)).toEqual([
      owner.email.toLowerCase(),
      stranger,
    ]);
    expect(detail.body.people).toEqual([
      expect.objectContaining({ kind: 'team', email: owner.email }),
    ]);

    const one = await db.securityEvent.findFirstOrThrow({
      where: { emailAttempted: owner.email, ipAddress: ip(20) },
    });
    const event = await http().get(`/admin/security-events/${one.id}`).set(auth).expect(200);
    expect(event.body.event.userAgent).toBe(agent);
    expect(event.body.sameIp.total).toBe(4);
    expect(event.body.people[0]).toMatchObject({ email: owner.email });
  });

  it('el email atacado desde una IP que se bloquea sola no se avisa aparte', async () => {
    const email = `cubierto-${RUN}@example.com`;
    await fail(ip(30), 15, { email });
    await scan();
    expect(await blockOf(ip(30))).not.toBeNull();
    // Tampoco en la pasada siguiente.
    await scan();
    expect(await db.superAdminNotification.count({ where: { body: { contains: email } } })).toBe(0);
  });

  it('sin sesión del panel no se ve nada', async () => {
    await http().get('/admin/security-events/groups?by=ip').expect(401);
    await http().get('/admin/security-blocks/history').expect(401);
  });
});
