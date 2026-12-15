import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const DAY = 86_400_000;
const MAIL = 'today-faults-e2e@e2e.local';

describe('Fallos de «Hoy» del panel admin (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  let adminId: string;
  let repId: string;
  const api = () => request(app.getHttpServer());
  const today = async () => (await api().get('/admin/today?fresh=1').set(auth).expect(200)).body;
  const ids = (list: { id: string }[]) => list.map((i) => i.id);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.adminTodaySnooze.deleteMany({});
    app = await createTestApp();
    const admin = await seedSuperAdmin('todayfaults');
    adminId = admin.id;
    const rep = await seedSuperAdmin('todayfaultsrep');
    repId = rep.id;
    await db.superAdmin.update({ where: { id: repId }, data: { role: 'sales' } });
    const login = await api()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await db.adminTodaySnooze.deleteMany({});
    await db.platformLead.deleteMany({ where: { email: MAIL } });
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  it('un prospecto de comercial no está «sin atender»; uno que llega solo sí', async () => {
    const make = (contactName: string, extra: Record<string, unknown>) =>
      db.platformLead.create({
        data: { contactName, email: MAIL, source: 'web_contact', ...extra },
      });
    const prospect = await make('Prospecto', {
      salesRepId: repId,
      assignedToId: repId,
      createdById: adminId,
      createdAt: new Date(Date.now() - 3 * DAY),
    });
    const inbound = await make('Entrante', {});
    const body = await today();
    expect(ids(body.newLeads)).toContain(inbound.id);
    expect([...ids(body.newLeads), ...ids(body.assignedLeads)]).not.toContain(prospect.id);
  });

  it('un ticket en curso sin contestar sigue saliendo, y apartarlo lo pospone en Soporte', async () => {
    const owner = await registerVerifiedUser(app, 'todayfaults-t');
    const tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const id = (
      await api()
        .post('/support/tickets')
        .set(tenantAuth)
        .send({ subject: 'En curso', body: 'Hola', priority: 'normal' })
        .expect(201)
    ).body.id as string;
    await db.supportTicket.update({ where: { id }, data: { status: 'in_progress' } });
    expect(ids((await today()).openTickets)).toContain(id);

    await api()
      .post('/admin/today/snoozes')
      .set(auth)
      .send({ kind: 'ticket', ref: id, days: 7 })
      .expect(204);
    let row = await db.supportTicket.findUniqueOrThrow({ where: { id } });
    expect(row.snoozedUntil).not.toBeNull();
    let body = await today();
    expect(ids(body.openTickets)).not.toContain(id);
    expect(body.snoozes.some((s: { ref: string }) => s.ref === id)).toBe(true);

    await api()
      .post('/admin/today/snoozes/undo')
      .set(auth)
      .send({ kind: 'ticket', ref: id })
      .expect(204);
    row = await db.supportTicket.findUniqueOrThrow({ where: { id } });
    expect(row.snoozedUntil).toBeNull();
    body = await today();
    expect(ids(body.openTickets)).toContain(id);
  });

  it('lo apartado que se resuelve se quita solo y vuelve a salir si se repite', async () => {
    const lead = await db.platformLead.create({
      data: { contactName: 'Resuelto', email: MAIL, source: 'web_contact' },
    });
    await api()
      .post('/admin/today/snoozes')
      .set(auth)
      .send({ kind: 'contact', ref: lead.id, days: 30 })
      .expect(204);
    await db.platformLead.update({ where: { id: lead.id }, data: { status: 'contacted' } });
    const solved = await today();
    expect(solved.snoozes.some((s: { ref: string }) => s.ref === lead.id)).toBe(false);
    await db.platformLead.update({ where: { id: lead.id }, data: { status: 'new' } });
    expect(ids((await today()).newLeads)).toContain(lead.id);
  });

  it('una prueba terminada sin pagar sale con los días que le quedan', async () => {
    const owner = await registerVerifiedUser(app, 'todayfaults-exp');
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'expired', currentPeriodEnd: new Date(Date.now() - 28 * DAY) },
    });
    const body = await today();
    const row = body.trialsExpired.find((t: { tenantId: string }) => t.tenantId === owner.tenantId);
    expect(row.daysLeft).toBeLessThanOrEqual(3);
    expect(row.ownerEmail).toBe(owner.email);
  });

  it('entrar dos veces seguidas no borra lo nuevo de ese rato', async () => {
    await db.adminTodayVisit.deleteMany({ where: { superAdminId: adminId } });
    await api().post('/admin/today/visit').set(auth).expect(200);
    const before = await db.adminTodayVisit.findUniqueOrThrow({ where: { superAdminId: adminId } });
    await api().post('/admin/today/visit').set(auth).expect(200);
    const after = await db.adminTodayVisit.findUniqueOrThrow({ where: { superAdminId: adminId } });
    expect(after.seenAt).toEqual(before.seenAt);
  });
});
