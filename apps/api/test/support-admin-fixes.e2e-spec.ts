import request from 'supertest';

import { SupportTicketsService } from '../src/modules/admin/support-tickets.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DOMAIN = 'inbound.e2e.local';
const DAY = 86_400_000;

/** Arreglos de la bandeja de soporte del panel admin. */
describe('Soporte del panel admin: arreglos (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaAdminService;
  let tickets: SupportTicketsService;
  let adminAuth: { Authorization: string };
  let adminId: string;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.INBOUND_EMAIL_DOMAIN = DOMAIN;
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    app = await createTestApp();
    prisma = app.get(PrismaAdminService);
    tickets = app.get(SupportTicketsService);
    const sa = await seedSuperAdmin('supfix');
    adminId = sa.id;
    const login = await api()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    delete process.env.INBOUND_EMAIL_DOMAIN;
  });

  async function owner(prefix: string) {
    const o = await registerVerifiedUser(app, prefix);
    return { ...o, auth: { Authorization: `Bearer ${o.accessToken}` } };
  }

  async function newTicket(auth: { Authorization: string }, subject: string, priority = 'normal') {
    const res = await api()
      .post('/support/tickets')
      .set(auth)
      .send({ subject, body: 'Ayuda con esto.', priority })
      .expect(201);
    return res.body.id as string;
  }

  const reply = (id: string, body: string, isInternal = false) =>
    api()
      .post(`/admin/support/tickets/${id}/messages`)
      .set(adminAuth)
      .send({ body, isInternal })
      .expect(201);

  const emailIn = (ticketId: string, from: string, text: string) =>
    prisma.supportTicket
      .findUniqueOrThrow({ where: { id: ticketId }, select: { replyToken: true } })
      .then((t) =>
        tickets.addEmailReply({ token: t.replyToken!, from, body: text, attachments: [] }),
      );

  it('el correo de la respuesta lleva el texto entero', async () => {
    const o = await owner('supfix-mail');
    const id = await newTicket(o.auth, 'Texto largo');
    const long = `${'Primera parte de la explicación. '.repeat(10)}FINAL-DE-LA-RESPUESTA`;
    await reply(id, long);
    const mail = await waitForEmail(o.email, { subjectIncludes: 'te ha respondido: Texto largo' });
    expect(mail.Text).toContain('FINAL-DE-LA-RESPUESTA');
  });

  it('en un correo directo, las respuestas del soporte siguen llegando', async () => {
    const o = await owner('supfix-direct');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: o.slug } });
    await api()
      .post(`/admin/tenants/${tenant.id}/email`)
      .set(adminAuth)
      .send({ subject: 'Aviso directo', body: 'Te escribimos.' })
      .expect(200);
    const ticket = await prisma.supportTicket.findFirstOrThrow({
      where: { tenantId: tenant.id, openedByAdmin: true },
    });
    await reply(ticket.id, 'SEGUNDO-MENSAJE del soporte');
    const mail = await waitForEmail(o.email, { subjectIncludes: 'te ha respondido: Aviso' });
    expect(mail.Text).toContain('SEGUNDO-MENSAJE');

    const detail = await api()
      .get(`/admin/support/tickets/${ticket.id}`)
      .set(adminAuth)
      .expect(200);
    expect(detail.body.openedByAdmin).toBe(true);
    expect(detail.body.tenantReplied).toBe(false);
  });

  it('respuestas por correo: desconocidas quedan como nota y las de cerrados reabren', async () => {
    const o = await owner('supfix-in');
    const id = await newTicket(o.auth, 'Por correo');
    await reply(id, 'Cuéntanos más');
    await emailIn(id, 'otra@persona.example', 'Soy otra persona');
    let detail = await api().get(`/admin/support/tickets/${id}`).set(adminAuth).expect(200);
    const notes = (detail.body.messages as { isInternal: boolean; body: string }[]).filter(
      (m) => m.isInternal,
    );
    expect(notes[0]?.body).toContain('Soy otra persona');
    const seen = await api().get(`/support/tickets/${id}`).set(o.auth).expect(200);
    expect(JSON.stringify(seen.body.messages)).not.toContain('Soy otra persona');

    await api()
      .post(`/admin/support/tickets/${id}/transition`)
      .set(adminAuth)
      .send({ status: 'closed' })
      .expect(200);
    await emailIn(id, o.email, 'Sigue pasando');
    detail = await api().get(`/admin/support/tickets/${id}`).set(adminAuth).expect(200);
    expect(detail.body.status).toBe('open');
    expect(JSON.stringify(detail.body.messages)).toContain('Sigue pasando');

    // Cerrado hace demasiado: no se reabre, pero no se pierde.
    await api()
      .post(`/admin/support/tickets/${id}/transition`)
      .set(adminAuth)
      .send({ status: 'closed' })
      .expect(200);
    await prisma.supportTicket.update({
      where: { id },
      data: { closedAt: new Date(Date.now() - 30 * DAY) },
    });
    await emailIn(id, o.email, 'Muy tarde');
    detail = await api().get(`/admin/support/tickets/${id}`).set(adminAuth).expect(200);
    expect(detail.body.status).toBe('closed');
    expect(JSON.stringify(detail.body.messages)).toContain('Muy tarde');
  });

  it('la bandeja pone primero lo que toca y vence antes, y pagina sin repetir', async () => {
    const o = await owner('supfix-order');
    const old = await newTicket(o.auth, 'Orden antiguo');
    const urgent = await newTicket(o.auth, 'Orden urgente', 'urgent');
    const answered = await newTicket(o.auth, 'Orden contestado');
    await reply(answered, 'Hecho');
    await prisma.$executeRaw`UPDATE support_ticket_messages SET created_at = now() - interval '10 days' WHERE ticket_id = ${old}::uuid`;

    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const res: { body: { items: { id: string }[]; nextCursor: string | null } } = await api()
        .get(`/admin/support/tickets?search=Orden&limit=1${cursor ? `&cursor=${cursor}` : ''}`)
        .set(adminAuth)
        .expect(200);
      ids.push(...res.body.items.map((t) => t.id));
      cursor = res.body.nextCursor;
      if (!cursor) break;
    }
    // El antiguo (10 días esperando) ya ha vencido aunque el plazo en horas laborables
    // salte fines de semana; el urgente recién abierto vence después.
    expect(ids).toEqual([old, urgent, answered]);

    const list = await api()
      .get('/admin/support/tickets?search=Orden&assignedAdminId=none')
      .set(adminAuth)
      .expect(200);
    const first = list.body.items[0] as { waitingSince: string };
    expect(Date.now() - Date.parse(first.waitingSince)).toBeGreaterThan(DAY);
    await api().get('/admin/support/tickets?cursor=nope').set(adminAuth).expect(400);
  });

  it('prioridad, tema, cambios no permitidos y aviso solo a quien se asigna', async () => {
    const o = await owner('supfix-edit');
    const id = await newTicket(o.auth, 'Para editar');
    const updated = await api()
      .patch(`/admin/support/tickets/${id}`)
      .set(adminAuth)
      .send({ priority: 'urgent', category: 'billing' })
      .expect(200);
    expect(updated.body).toMatchObject({ priority: 'urgent', category: 'billing' });

    await api()
      .post(`/admin/support/tickets/${id}/transition`)
      .set(adminAuth)
      .send({ status: 'resolved' })
      .expect(200);
    const bad = await api()
      .post(`/admin/support/tickets/${id}/transition`)
      .set(adminAuth)
      .send({ status: 'in_progress' })
      .expect(400);
    expect(bad.body.message).toContain('«Resuelto»');

    await api()
      .post(`/admin/support/tickets/${id}/assign`)
      .set(adminAuth)
      .send({ superAdminId: adminId })
      .expect(200);
    expect(
      await prisma.superAdminNotification.count({
        where: { type: 'support_ticket.assigned', link: `/admin/support/${id}` },
      }),
    ).toBe(0);
    const other = await seedSuperAdmin('supfix-other');
    await api()
      .post(`/admin/support/tickets/${id}/assign`)
      .set(adminAuth)
      .send({ superAdminId: other.id })
      .expect(200);
    const notice = await prisma.superAdminNotification.findFirstOrThrow({
      where: { type: 'support_ticket.assigned', link: `/admin/support/${id}` },
    });
    expect(notice.recipientId).toBe(other.id);
  });

  it('una nota interna no alarga la espera y los resueltos se cierran solos', async () => {
    const o = await owner('supfix-close');
    const waiting = await newTicket(o.auth, 'Esperando');
    await reply(waiting, '¿Más datos?');
    const old = (days: number) => new Date(Date.now() - days * DAY);
    await prisma.$executeRaw`UPDATE support_tickets SET waiting_since = ${old(6)} WHERE id = ${waiting}::uuid`;
    await reply(waiting, 'nota', true);
    await tickets.remindWaiting();
    let row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: waiting } });
    expect(row.waitingRemindedAt).not.toBeNull();
    // Recién recordado: aunque lleve 11 días, se le dan los días prometidos.
    await prisma.$executeRaw`UPDATE support_tickets SET waiting_since = ${old(11)} WHERE id = ${waiting}::uuid`;
    await tickets.remindWaiting();
    row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: waiting } });
    expect(row.status).toBe('waiting_user');

    const resolved = await newTicket(o.auth, 'Resuelto viejo');
    await api()
      .post(`/admin/support/tickets/${resolved}/transition`)
      .set(adminAuth)
      .send({ status: 'resolved' })
      .expect(200);
    await prisma.$executeRaw`UPDATE support_tickets SET resolved_at = ${old(8)} WHERE id = ${resolved}::uuid`;
    await prisma.$executeRaw`UPDATE support_ticket_messages SET created_at = ${old(9)} WHERE ticket_id = ${resolved}::uuid`;
    expect(await tickets.closeResolved()).toBeGreaterThanOrEqual(1);
    const closed = await prisma.supportTicket.findUniqueOrThrow({ where: { id: resolved } });
    expect(closed).toMatchObject({ status: 'closed', closedReason: 'resolved' });
  });

  it('al anonimizar el negocio se vacían asuntos y mensajes', async () => {
    const o = await owner('supfix-anon');
    const id = await newTicket(o.auth, 'Datos de mi inquilina Pepa');
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: o.slug } });
    await api()
      .post(`/admin/tenants/${tenant.id}/anonymize`)
      .set(adminAuth)
      .send({ reason: 'Derecho al olvido (e2e)', ...(await anonymizeNow(prisma, tenant.id)) })
      .expect(200);
    const row = await prisma.supportTicket.findUniqueOrThrow({
      where: { id },
      include: { messages: true },
    });
    expect(row.subject).not.toContain('Pepa');
    expect(row.messages.every((m) => !m.body.includes('Ayuda con esto'))).toBe(true);
  });
});
