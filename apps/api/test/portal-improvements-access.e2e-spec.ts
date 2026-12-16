import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridDate } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Mejoras de Accesos, Mensajes e Incidencias del área de clientes. */
describe('Área de clientes: mejoras de accesos e incidencias (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${suffix}-${Date.now()}@e2e.local`,
    });
    const portal = async () => {
      const link = await http().post(`/customers/${customerId}/portal-link`).set(auth);
      const res = await http()
        .post('/portal/login/consume')
        .send({ token: new URL(link.body.url).searchParams.get('token') });
      return { Authorization: `Bearer ${res.body.accessToken}` };
    };
    const device = async (facilityId: string, unitId: string | null) => {
      const hardwareId = `hw-${Math.random().toString(36).slice(2)}`;
      const res = await http()
        .post('/access/devices')
        .set(auth)
        .send({
          facilityId,
          ...(unitId ? { unitId } : {}),
          type: unitId ? 'unit_lock' : 'gate',
          name: unitId ? 'Trastero' : 'Cancela',
          hardwareId,
        })
        .expect(201);
      return {
        id: res.body.id as string,
        tryPin: async (pin: string) =>
          (
            await http()
              .post('/access/verify')
              .set('X-Device-Key', res.body.revealedApiKey)
              .send({ method: 'pin', credential: pin, deviceId: hardwareId })
          ).body.result as string,
      };
    };
    const pins = async (p: Record<string, string>) =>
      (await http().get('/portal/me/access').set(p)).body as {
        id: string;
        value: string;
        removable?: boolean;
      }[];
    return { owner, auth, customerId, portal, device, pins };
  }

  const day = (ahead: number) => madridDate(ahead).toISOString().slice(0, 10);

  it('pase de visita para otro día y acceso adicional con horario y caducidad', async () => {
    const s = await setup('pimpass');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    await wait(700);
    const p = await s.portal();
    const gate = await s.device(a.facilityId, null);

    const later = await http()
      .post('/portal/me/access/visitor')
      .set(p)
      .send({ name: 'Mudanzas', date: day(1), from: '10:00', to: '14:00' })
      .expect(201);
    expect(await gate.tryPin(later.body.value)).toBe('denied_outside_hours');
    const stored = await db.accessCredential.findUniqueOrThrow({ where: { id: later.body.id } });
    expect(stored.expiresAt!.getTime() - stored.validFrom!.getTime()).toBe(4 * 3_600_000);

    await http()
      .post('/portal/me/access/visitor')
      .set(p)
      .send({ name: 'Ayer', date: day(-1) })
      .expect(400);
    await http()
      .post('/portal/me/access/visitor')
      .set(p)
      .send({ name: 'Lejos', date: day(40) })
      .expect(400);

    const extra = await http()
      .post('/portal/me/access/extra')
      .set(p)
      .send({
        label: 'Empleado',
        expiresOn: day(5),
        window: { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' },
      })
      .expect(201);
    expect(extra.body.expiresAt).toBeTruthy();
    expect(await gate.tryPin(extra.body.value)).toBe('allowed');
    await http()
      .post('/portal/me/access/extra')
      .set(p)
      .send({ label: 'Caducado', expiresOn: day(-2) })
      .expect(400);

    // El historial dice de quién era el código.
    const logs = await http().get('/portal/me/access-logs').set(p).expect(200);
    expect(logs.body.map((l: { credentialLabel: string }) => l.credentialLabel)).toContain(
      'Empleado',
    );
    // El aviso de uso es opcional y se guarda.
    const prefs = await http()
      .patch('/portal/me/preferences')
      .set(p)
      .send({ accessUseAlerts: true })
      .expect(200);
    expect(prefs.body.accessUseAlerts).toBe(true);
  });

  it('«No puedo entrar» crea una incidencia urgente y no la repite', async () => {
    const s = await setup('pimphelp');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    const p = await s.portal();
    await s.device(a.facilityId, null);
    const doors = await http().get('/portal/me/doors').set(p).expect(200);

    const first = await http()
      .post('/portal/me/access-help')
      .set(p)
      .send({ problem: 'door', deviceId: doors.body[0].id })
      .expect(201);
    expect(first.body).toMatchObject({ severity: 'high', category: 'access' });
    expect(first.body.title).toContain('Cancela');
    const second = await http()
      .post('/portal/me/access-help')
      .set(p)
      .send({ problem: 'code', note: 'Sigo en la calle' })
      .expect(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.comments).toHaveLength(1);
    const notices = await http().get('/notifications').set(s.auth).expect(200);
    expect(JSON.stringify(notices.body)).toContain('Sigue sin poder entrar');
  });

  it('conversación, fecha prevista, reapertura y aviso general del local', async () => {
    const s = await setup('pimpinc');
    const a = await signedContractFor(app, s.owner.accessToken, { id: s.customerId });
    const p = await s.portal();
    const created = await http()
      .post('/portal/me/incidents')
      .set(p)
      .send({ title: 'Gotera en el techo', category: 'water' })
      .expect(201);
    const id = created.body.id as string;
    expect(created.body.severity).toBe('high');

    await http()
      .post(`/incidents/${id}/transition`)
      .set(s.auth)
      .send({ status: 'investigating', expectedDate: day(3) })
      .expect(201);
    await http()
      .post(`/incidents/${id}/comments`)
      .set(s.auth)
      .send({ body: 'Nota interna' })
      .expect(201);
    await http()
      .post(`/incidents/${id}/comments`)
      .set(s.auth)
      .send({ body: 'Mañana va el técnico', visibleToCustomer: true })
      .expect(201);
    const replied = await http()
      .post(`/portal/me/incidents/${id}/comments`)
      .set(p)
      .send({ body: 'Perfecto' })
      .expect(201);
    expect(replied.body.expectedDate).toBe(day(3));
    expect(replied.body.comments.map((c: { body: string }) => c.body)).toEqual([
      'Mañana va el técnico',
      'Perfecto',
    ]);

    await http()
      .patch(`/incidents/${id}`)
      .set(s.auth)
      .send({ facilityNotice: 'Hay una gotera en el pasillo' })
      .expect(200);
    const notices = await http().get('/portal/me/incidents/notices').set(p).expect(200);
    expect(notices.body).toMatchObject([{ text: 'Hay una gotera en el pasillo' }]);

    await http()
      .post(`/incidents/${id}/transition`)
      .set(s.auth)
      .send({ status: 'resolved', resolution: 'Arreglado' })
      .expect(201);
    await http().post(`/portal/me/incidents/${id}/comments`).set(p).send({ body: 'x' }).expect(409);
    const reopened = await http()
      .post(`/portal/me/incidents/${id}/reopen`)
      .set(p)
      .send({ body: 'Vuelve a gotear' })
      .expect(200);
    expect(reopened.body.status).toBe('reported');
    expect(reopened.body.comments.map((c: { body: string }) => c.body)).toEqual([
      'Mañana va el técnico',
      'Perfecto',
      'Arreglado',
      'Vuelve a gotear',
    ]);

    const hours = await http().get('/portal/me/messages/hours').set(p).expect(200);
    expect(hours.body).toEqual({ hours: null, openNow: true });
    expect(a.facilityId).toBeTruthy();
  });
});
