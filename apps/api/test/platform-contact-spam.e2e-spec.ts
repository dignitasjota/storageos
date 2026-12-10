import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/** Antispam de los formularios de trasteros.pro. */
describe('Antispam de los formularios de la web (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let adminAuth: { Authorization: string };
  const stamp = Date.now();
  const mail = (who: string) => `spam-${who}-${stamp}@example.com`;

  const http = () => request(app.getHttpServer());
  const demo = (who: string, extra: Record<string, unknown> = {}) => ({
    kind: 'demo',
    name: 'Persona de prueba',
    email: mail(who),
    acceptPrivacy: true,
    ...extra,
  });
  const stored = (who: string) =>
    prisma.platformContactMessage.findMany({
      where: { email: mail(who) },
      orderBy: { createdAt: 'asc' },
    });
  const leads = (who: string) => prisma.platformLead.count({ where: { email: mail(who) } });
  const listed = async (spam: boolean) =>
    (
      await http()
        .get(`/admin/platform/contact/messages?search=${stamp}${spam ? '&spam=true' : ''}`)
        .set(adminAuth)
        .expect(200)
    ).body.items as { id: string; email: string; spamReason: string | null }[];

  beforeAll(async () => {
    await cleanupSuperAdmins();
    prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await prisma.platformContactMessage.deleteMany();
    app = await createTestApp();
    const admin = await seedSuperAdmin('contact-spam');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await prisma.platformContactMessage.deleteMany();
    await prisma.platformLead.deleteMany({ where: { email: { contains: String(stamp) } } });
    await prisma.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  it('una persona pasa, con sello o desde una web que aún no lo manda', async () => {
    const { token } = (await http().get('/platform-contact/token').expect(200)).body;
    expect(typeof token).toBe('string');
    await http()
      .post('/platform-contact')
      .send(demo('sello', { formToken: token }))
      .expect(204);
    await http().post('/platform-contact').send(demo('antigua')).expect(204);
    expect((await stored('sello'))[0]?.spamReason).toBeNull();
    expect((await stored('antigua'))[0]?.spamReason).toBeNull();
    expect(await leads('sello')).toBe(1);
    expect(await leads('antigua')).toBe(1);
  });

  it('lo que es spam se aparta sin avisar y se puede recuperar', async () => {
    await http()
      .post('/platform-contact')
      .send(demo('bot', { name: 'Compra ya http://spam.test' }))
      .expect(204);
    await http()
      .post('/platform-contact')
      .send(demo('directo', { message: 'Visita https://spam.test ahora' }))
      .expect(204);

    expect((await stored('bot'))[0]?.spamReason).toBe('Un enlace en el nombre');
    expect((await stored('directo'))[0]?.spamReason).toContain('enlaces');
    expect(await leads('bot')).toBe(0);
    expect((await listed(false)).map((m) => m.email)).not.toContain(mail('bot'));
    const spam = await listed(true);
    expect(spam.map((m) => m.email).sort()).toEqual([mail('bot'), mail('directo')].sort());

    const target = spam.find((m) => m.email === mail('directo'))!;
    const restored = await http()
      .post(`/admin/platform/contact/messages/${target.id}/not-spam`)
      .set(adminAuth)
      .expect(200);
    expect(restored.body.spamReason).toBeNull();
    expect(await leads('directo')).toBe(1);
    // Repetirlo no lo vuelve a meter.
    await http()
      .post(`/admin/platform/contact/messages/${target.id}/not-spam`)
      .set(adminAuth)
      .expect(200);
    expect((await listed(true)).map((m) => m.email)).toEqual([mail('bot')]);
  });

  it('muchos envíos con el mismo email se apartan a partir del sexto', async () => {
    for (let i = 0; i < 6; i += 1) {
      await http().post('/platform-contact').send(demo('repetido')).expect(204);
    }
    const reasons = (await stored('repetido')).map((m) => m.spamReason);
    expect(reasons.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect(reasons[5]).toContain('mismo email');
  });

  it('muchos envíos desde la misma conexión pública se apartan', async () => {
    const ip = '81.2.69.142';
    await prisma.platformContactMessage.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        name: 'Relleno',
        email: `relleno-${i}-${stamp}@example.org`,
        message: 'x',
        ipAddress: ip,
      })),
    });
    await http().post('/platform-contact').set('X-Forwarded-For', ip).send(demo('ip')).expect(204);
    expect((await stored('ip'))[0]?.spamReason).toContain('misma conexión');
    await http()
      .post('/platform-contact')
      .set('X-Forwarded-For', '81.2.69.143')
      .send(demo('otra-ip'))
      .expect(204);
    expect((await stored('otra-ip'))[0]?.spamReason).toBeNull();
  });
});
