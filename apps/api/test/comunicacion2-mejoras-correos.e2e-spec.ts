import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'mej2-correos@storageos.local';
const SUPPORT_EMAIL = 'mej2-correos-support@storageos.local';

interface Job {
  data: { to: string; subject: string; text: string; html: string; kind?: string };
}
interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
}

describe('Correos automáticos: mejoras de la segunda revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let queue: TestQueue;
  let auth: { Authorization: string };
  let supportAuth: { Authorization: string };
  const http = () => request(app.getHttpServer());

  async function login(email: string): Promise<{ Authorization: string }> {
    const res = await http().post('/admin/auth/login').send({ email, password: 'AdminTest!23' });
    return { Authorization: `Bearer ${res.body.accessToken}` };
  }
  const put = (code: string, subject: string, body: string) =>
    http().put(`/admin/email-templates/${code}`).set(auth).send({ subject, body });

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await db.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin Mejoras', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte Mejoras', role: 'support' },
    });
    app = await createTestApp();
    queue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    await queue.pause();
    auth = await login(ADMIN_EMAIL);
    supportAuth = await login(SUPPORT_EMAIL);
  });

  afterAll(async () => {
    try {
      await queue.obliterate({ force: true });
    } catch {
      // best-effort
    }
    await app.close();
    await db.platformEmailTemplateVersion.deleteMany({});
    await db.platformEmailTemplate.deleteMany({});
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('el mapa lista todos los correos con su interruptor real y la última vez que salieron', async () => {
    await http()
      .put('/admin/tenant-lifecycle/settings')
      .set(auth)
      .send({
        lifecycleEnabled: true,
        sendWelcome: false,
        sendActivation: true,
        sendTrialReminders: true,
        sendTrialEnded: true,
        sendFreePlan: true,
        sendSuspension: true,
        sendUnverified: true,
        sendExtraTrial: true,
      })
      .expect(200);
    const owner = await registerVerifiedUser(app, 'm2-map');
    await db.tenantLifecycleEmail.create({
      data: { tenantId: owner.tenantId, type: 'welcome' },
    });

    const res = await http().get('/admin/email-templates/map').set(supportAuth).expect(200);
    expect(res.body.lifecycleEnabled).toBe(true);
    const by = (k: string) => res.body.entries.find((e: { key: string }) => e.key === k);
    expect(res.body.entries.length).toBeGreaterThanOrEqual(15);
    // Interruptor apagado en esta pantalla.
    expect(by('welcome').enabled).toBe(false);
    expect(by('welcome').sent30d).toBeGreaterThanOrEqual(1);
    expect(by('welcome').lastSentAt).toEqual(expect.any(String));
    expect(by('trial_ending').enabled).toBe(true);
    // Los de otra pantalla no tienen interruptor aquí y dicen dónde se cambian.
    expect(by('past_due').enabled).toBeNull();
    expect(by('past_due').editHref).toBe('/admin/platform-dunning');
    expect(by('sepa_prenotice').switchNote).toBeTruthy();
    // Sin sesión de admin: 401.
    await http().get('/admin/email-templates/map').expect(401);
  });

  it('no deja guardar enlaces rotos y avisa en la vista previa', async () => {
    const bad = '[Paga](pagar) y [web](http://x.es)\n\n{enlace_pago}';
    const r = await put('trial_ended', 'Prueba terminada', bad).expect(400);
    expect(r.body.code).toBe('broken_links');
    const p = await http()
      .post('/admin/email-templates/trial_ended/preview')
      .set(auth)
      .send({ subject: 'Hola', body: bad })
      .expect(201);
    expect(p.body.brokenLinks).toEqual(expect.arrayContaining(['pagar', 'http://x.es']));
    await put(
      'trial_ended',
      'Prueba terminada',
      '[Paga ya]({enlace_pago}) o [web](https://trasteros.pro)',
    ).expect(200);
  });

  it('guarda el historial de versiones y permite restaurar (solo el superadmin)', async () => {
    await put('welcome', 'Versión A', 'Texto A {empresa}').expect(200);
    await put('welcome', 'Versión B', 'Texto B {empresa}').expect(200);
    await put('welcome', 'Versión B', 'Texto B {empresa}').expect(200); // sin cambios: no crea versión
    const v = await http()
      .get('/admin/email-templates/welcome/versions')
      .set(supportAuth)
      .expect(200);
    expect(v.body).toHaveLength(1);
    expect(v.body[0]).toMatchObject({ subject: 'Versión A', reason: 'update' });
    expect(v.body[0].adminName).toBe('Admin Mejoras');

    await http()
      .post(`/admin/email-templates/welcome/versions/${v.body[0].id}/restore`)
      .set(supportAuth)
      .expect(403);
    const restored = await http()
      .post(`/admin/email-templates/welcome/versions/${v.body[0].id}/restore`)
      .set(auth)
      .expect(200);
    expect(restored.body.find((t: { code: string }) => t.code === 'welcome').subject).toBe(
      'Versión A',
    );
    const v2 = await http().get('/admin/email-templates/welcome/versions').set(auth).expect(200);
    expect(v2.body[0]).toMatchObject({ subject: 'Versión B', reason: 'restore' });

    // Volver al texto de serie también guarda lo que había.
    await http().delete('/admin/email-templates/welcome').set(auth).expect(200);
    const v3 = await http().get('/admin/email-templates/welcome/versions').set(auth).expect(200);
    expect(v3.body[0]).toMatchObject({ subject: 'Versión A', reason: 'reset' });

    // Una versión de otro correo no se puede restaurar aquí.
    await http()
      .post(`/admin/email-templates/trial_ended/versions/${v3.body[0].id}/restore`)
      .set(auth)
      .expect(404);
  });

  it('la vista previa usa los datos de un tenant real y 404 si no existe', async () => {
    const owner = await registerVerifiedUser(app, 'm2-prev', { tenantName: 'Almacenes Reales SL' });
    const ok = await http()
      .post('/admin/email-templates/welcome/preview')
      .set(auth)
      .send({
        subject: 'Hola {empresa}',
        body: 'Entra con {identificador}',
        tenantId: owner.tenantId,
      })
      .expect(201);
    expect(ok.body.tenantName).toBe('Almacenes Reales SL');
    expect(ok.body.subject).toBe('Hola Almacenes Reales SL');
    expect(ok.body.html).toContain(owner.slug);
    const sample = await http()
      .post('/admin/email-templates/welcome/preview')
      .set(auth)
      .send({ subject: 'Hola {empresa}', body: 'x' })
      .expect(201);
    expect(sample.body.tenantName).toBeNull();
    await http()
      .post('/admin/email-templates/welcome/preview')
      .set(auth)
      .send({ subject: 'a', body: 'b', tenantId: '00000000-0000-4000-8000-000000000000' })
      .expect(404);
  });

  it('«Enviarme una prueba» llega solo a quien la pide y con [Prueba]', async () => {
    const owner = await registerVerifiedUser(app, 'm2-test', { tenantName: 'Prueba Real SL' });
    await http()
      .post('/admin/email-templates/trial_ending/test-send')
      .set(supportAuth)
      .send({ subject: 'Termina en {dias}', body: 'Hola {empresa}', tenantId: owner.tenantId })
      .expect(200)
      .expect((r) => expect(r.body.to).toBe(SUPPORT_EMAIL));
    const mail = await waitForEmail(SUPPORT_EMAIL, { subjectIncludes: '[Prueba]' });
    expect(mail.Text).toContain('Prueba Real SL');
    // El propietario del tenant no recibe nada.
    await expect(
      waitForEmail(owner.email, { subjectIncludes: '[Prueba]', timeoutMs: 800 }),
    ).rejects.toBeTruthy();
    await http()
      .post('/admin/email-templates/trial_ending/test-send')
      .send({ subject: 'a', body: 'b' })
      .expect(401);
  });
});
