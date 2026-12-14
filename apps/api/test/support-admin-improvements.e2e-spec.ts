import request from 'supertest';

import { SupportTicketsService } from '../src/modules/admin/support-tickets.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;

/** Mejoras de la bandeja de soporte del panel admin. */
describe('Soporte del panel admin: mejoras (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaAdminService;
  let adminAuth: { Authorization: string };
  let otherAuth: { Authorization: string };
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    app = await createTestApp();
    prisma = app.get(PrismaAdminService);
    const login = async (prefix: string) => {
      const sa = await seedSuperAdmin(prefix);
      const res = await api()
        .post('/admin/auth/login')
        .send({ email: sa.email, password: sa.password });
      return { Authorization: `Bearer ${res.body.accessToken}` };
    };
    adminAuth = await login('supimp');
    otherAuth = await login('supimp2');
  });

  afterAll(async () => {
    await prisma.platformServiceIncident.deleteMany({ where: { message: 'Caída e2e soporte' } });
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  async function owner(prefix: string) {
    const o = await registerVerifiedUser(app, prefix);
    return { ...o, auth: { Authorization: `Bearer ${o.accessToken}` } };
  }

  async function newTicket(auth: { Authorization: string }, subject: string) {
    const res = await api()
      .post('/support/tickets')
      .set(auth)
      .send({ subject, body: `Ayuda: ${subject}`, priority: 'normal' })
      .expect(201);
    return res.body.id as string;
  }

  const detail = (id: string) =>
    api().get(`/admin/support/tickets/${id}`).set(adminAuth).expect(200);
  const list = (query: string) =>
    api()
      .get(`/admin/support/tickets?${query}`)
      .set(adminAuth)
      .expect(200)
      .then((r) => (r.body.items as { id: string }[]).map((t) => t.id));

  it('vistas, plazo, búsqueda en los mensajes y posponer', async () => {
    const o = await owner('supimp-views');
    const id = await newTicket(o.auth, 'Vista zarzaparrilla');
    const q = 'search=zarzaparrilla';
    expect(await list(`view=todo&${q}`)).toEqual([id]);
    expect(await list(`view=unassigned&${q}`)).toEqual([id]);
    expect(await list(`view=waiting&${q}`)).toEqual([]);
    expect(await list('view=todo&search=Ayuda%3A%20Vista%20zarza')).toEqual([id]);
    expect((await detail(id)).body.dueAt).toBeTruthy();

    const counts = await api().get('/admin/support/tickets/view-counts').set(adminAuth).expect(200);
    expect(counts.body.todo).toBeGreaterThanOrEqual(1);

    await api()
      .post(`/admin/support/tickets/${id}/snooze`)
      .set(adminAuth)
      .send({ until: new Date(Date.now() + DAY).toISOString() })
      .expect(204);
    expect(await list(`view=todo&${q}`)).toEqual([]);
    expect(await list(`view=snoozed&${q}`)).toEqual([id]);
    // Si el negocio escribe, vuelve.
    await api()
      .post(`/support/tickets/${id}/messages`)
      .set(o.auth)
      .send({ body: 'Insisto' })
      .expect(201);
    expect(await list(`view=todo&${q}`)).toEqual([id]);
  });

  it('responder y resolver, y valorar desde el enlace del correo', async () => {
    const o = await owner('supimp-rate');
    const id = await newTicket(o.auth, 'Para valorar');
    await api()
      .post(`/admin/support/tickets/${id}/messages`)
      .set(adminAuth)
      .send({ body: 'Solucionado.', resolve: true })
      .expect(201);
    expect((await detail(id)).body.status).toBe('resolved');
    const mail = await waitForEmail(o.email, { subjectIncludes: 'dado por resuelto' });
    const token = /support-rating\/([^\s?]+)/.exec(mail.Text)![1]!;

    const info = await api().get(`/public/support-rating/${token}`).expect(200);
    expect(info.body).toMatchObject({ canRate: true, subject: 'Para valorar' });
    await api().post(`/public/support-rating/${token}`).send({ score: 5 }).expect(200);
    await api().post(`/public/support-rating/${token}`).send({ score: 1 }).expect(409);
    await api().get(`/public/support-rating/${id}.falso`).expect(404);
    expect((await detail(id)).body.rating).toBe(5);

    const stats = await api().get('/admin/support/stats?days=7').set(adminAuth).expect(200);
    expect(stats.body.medianResolutionMinutes).not.toBeNull();
    expect(Array.isArray(stats.body.byCategory)).toBe(true);
  });

  it('presencia, contexto del negocio, borrador de IA y respuestas guardadas', async () => {
    const o = await owner('supimp-tools');
    const first = await newTicket(o.auth, 'Uno anterior');
    const id = await newTicket(o.auth, 'Con contexto');

    await api()
      .post(`/admin/support/tickets/${id}/presence`)
      .set(adminAuth)
      .send({ typing: true })
      .expect(200);
    const seen = await api()
      .post(`/admin/support/tickets/${id}/presence`)
      .set(otherAuth)
      .send({ typing: false })
      .expect(200);
    expect(seen.body.others).toEqual(['Test supimp']);

    const context = await api()
      .get(`/admin/support/tickets/${id}/context`)
      .set(adminAuth)
      .expect(200);
    expect(context.body.requester.email).toBe(o.email);
    expect((context.body.previous as { id: string }[]).map((p) => p.id)).toContain(first);

    const suggestion = await api()
      .post(`/admin/support/tickets/${id}/suggest-reply`)
      .set(adminAuth)
      .expect(200);
    expect(suggestion.body.text.length).toBeGreaterThan(0);

    const canned = await api()
      .post('/admin/support/canned-responses')
      .set(adminAuth)
      .send({ title: 'e2e temas', body: 'Hola {nombre}', theme: 'Cobros' })
      .expect(201);
    await api()
      .post(`/admin/support/canned-responses/${canned.body.id}/used`)
      .set(adminAuth)
      .expect(204);
    const all = await api().get('/admin/support/canned-responses').set(adminAuth).expect(200);
    expect(
      (all.body as { id: string; useCount: number; theme: string }[]).find(
        (r) => r.id === canned.body.id,
      ),
    ).toMatchObject({ useCount: 1, theme: 'Cobros' });
    await api()
      .delete(`/admin/support/canned-responses/${canned.body.id}`)
      .set(adminAuth)
      .expect(204);
  });

  it('unir duplicados y responder a todos los de una incidencia', async () => {
    const o = await owner('supimp-merge');
    const other = await owner('supimp-merge2');
    const source = await newTicket(o.auth, 'No abre la puerta (bis)');
    const target = await newTicket(o.auth, 'No abre la puerta');
    const foreign = await newTicket(other.auth, 'Otro negocio');

    await api()
      .post(`/admin/support/tickets/${source}/merge`)
      .set(adminAuth)
      .send({ intoId: foreign })
      .expect(400);
    await api()
      .post(`/admin/support/tickets/${source}/merge`)
      .set(adminAuth)
      .send({ intoId: target })
      .expect(204);
    const merged = (await detail(source)).body;
    expect(merged).toMatchObject({
      status: 'closed',
      closedReason: 'merged',
      mergedIntoId: target,
    });
    expect(JSON.stringify((await detail(target)).body.messages)).toContain('(bis)');
    const tenantView = await api().get(`/support/tickets/${source}`).set(o.auth).expect(200);
    expect(tenantView.body.reopenableUntil).toBeNull();

    const incident = await prisma.platformServiceIncident.create({
      data: { status: 'incident', message: 'Caída e2e soporte' },
    });
    for (const id of [target, foreign]) {
      await api()
        .put(`/admin/support/tickets/${id}/incident`)
        .set(adminAuth)
        .send({ incidentId: incident.id })
        .expect(204);
    }
    const incidents = await api()
      .get('/admin/support/tickets/incidents')
      .set(adminAuth)
      .expect(200);
    expect(
      (incidents.body as { id: string; openTickets: number }[]).find((i) => i.id === incident.id)
        ?.openTickets,
    ).toBe(2);
    const sent = await api()
      .post(`/admin/support/tickets/incidents/${incident.id}/reply`)
      .set(adminAuth)
      .send({ body: 'Ya está arreglado.', resolve: true })
      .expect(200);
    expect(sent.body).toEqual({ sent: 2, failed: 0 });
    expect((await detail(foreign)).body.status).toBe('resolved');
    expect(await app.get(SupportTicketsService).closeResolved()).toBe(0);
  });
});
