import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AiToolsService } from '../src/modules/ai/ai-tools.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-mejoras-guias-test@storageos.local';

interface Miss {
  id: string;
  kind: string;
  query: string;
  count: number;
  requestedCount: number;
  resolvedAt: string | null;
}

describe('Guías de ayuda: mejoras (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminAuth: { Authorization: string };
  let tenantAuth: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const misses = async () =>
    (await http().get('/admin/help-topics/misses').set(adminAuth).expect(200)).body as Miss[];

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.platformHelpMiss.deleteMany({});
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: ADMIN_EMAIL,
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
    const owner = await registerVerifiedUser(app, 'mejguias');
    tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await admin.platformHelpMiss.deleteMany({});
    const ids = (
      await admin.superAdmin.findMany({ where: { email: ADMIN_EMAIL }, select: { id: true } })
    ).map((a) => a.id);
    await admin.superAdminAuditLog.deleteMany({ where: { superAdminId: { in: ids } } });
    await admin.superAdminSession.deleteMany({ where: { superAdminId: { in: ids } } });
    await admin.superAdmin.deleteMany({ where: { id: { in: ids } } });
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  it('el asistente tiene search_help y devuelve las guías con su enlace', async () => {
    const tools = app.get(AiToolsService, { strict: false });
    const ctx = {
      tenantId: '00000000-0000-0000-0000-000000000000',
      permissions: [],
      facilityScope: null,
    };
    expect(tools.definitions(ctx).map((d) => d.name)).toContain('search_help');
    const out = JSON.parse(
      await tools.execute(ctx, 'search_help', { query: 'domiciliación SEPA' }),
    );
    expect(out.guides.length).toBeGreaterThan(0);
    expect(out.guides.some((g: { url: string }) => g.url === '/help#domiciliacion')).toBe(true);
    expect(Array.isArray(out.guides[0].steps)).toBe(true);
  });

  it('una pregunta sin guía se apunta como «asistente»', async () => {
    const tools = app.get(AiToolsService, { strict: false });
    const ctx = {
      tenantId: '00000000-0000-0000-0000-000000000000',
      permissions: [],
      facilityScope: null,
    };
    const out = JSON.parse(await tools.execute(ctx, 'search_help', { query: 'zzqxwv dragones' }));
    expect(out.guides).toEqual([]);
    const row = (await misses()).find((m) => m.kind === 'assistant');
    expect(row?.query).toBe('zzqxwv dragones');
  });

  it('las búsquedas sin resultado se agrupan y no guardan datos personales', async () => {
    const send = (body: object) => http().post('/help-topics/misses').set(tenantAuth).send(body);
    await send({ kind: 'search', query: 'Hipoteca de ana@example.com 1234567' }).expect(204);
    await send({ kind: 'search', query: 'hipoteca de' }).expect(204);
    await send({ kind: 'search', query: 'HIPOTECA  de' }).expect(204);
    const rows = (await misses()).filter((m) => m.kind === 'search');
    expect(rows.every((m) => !m.query.includes('@') && !/\d{5}/.test(m.query))).toBe(true);
    const row = rows.find((m) => m.query.toLowerCase() === 'hipoteca de');
    expect(row?.count).toBe(3);
    // Sin sesión no se puede enviar.
    await http().post('/help-topics/misses').send({ kind: 'search', query: 'x y' }).expect(401);
  });

  it('una pantalla sin guía se apunta sin ids y «pedir» se cuenta aparte', async () => {
    const send = (body: object) => http().post('/help-topics/misses').set(tenantAuth).send(body);
    await send({
      kind: 'route',
      query: '/pantalla-nueva/8f14e45f-ceea-467a-9575-1f7ac5a1e1d9',
    }).expect(204);
    await send({
      kind: 'route',
      query: '/pantalla-nueva/8f14e45f-ceea-467a-9575-1f7ac5a1e1d9?x=1',
      requested: true,
    }).expect(204);
    await send({ kind: 'route', query: 'http://malo.example/x' }).expect(204);
    const rows = (await misses()).filter((m) => m.kind === 'route');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ query: '/pantalla-nueva/*', count: 2, requestedCount: 1 });
    await send({ kind: 'otro', query: 'x y' }).expect(400);
  });

  it('el super admin las ve ordenadas, las da por atendidas y vuelven si se repiten', async () => {
    const list = await misses();
    // Las que más piden, primero.
    expect(list[0]!.requestedCount).toBeGreaterThanOrEqual(list[list.length - 1]!.requestedCount);
    const target = list.find((m) => m.query.toLowerCase() === 'hipoteca de')!;
    await http().post(`/admin/help-topics/misses/${target.id}/resolve`).set(adminAuth).expect(204);
    expect((await misses()).find((m) => m.id === target.id)?.resolvedAt).not.toBeNull();
    await http()
      .post('/help-topics/misses')
      .set(tenantAuth)
      .send({ kind: 'search', query: 'hipoteca de' })
      .expect(204);
    expect((await misses()).find((m) => m.id === target.id)?.resolvedAt).toBeNull();
    await http().delete(`/admin/help-topics/misses/${target.id}`).set(adminAuth).expect(204);
    await http().delete(`/admin/help-topics/misses/${target.id}`).set(adminAuth).expect(404);
    // Un tenant no puede leer la lista del panel admin.
    await http().get('/admin/help-topics/misses').set(tenantAuth).expect(401);
  });
});
