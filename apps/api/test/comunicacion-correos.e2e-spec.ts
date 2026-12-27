import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { EmailSendProcessor } from '../src/modules/email/email-send.processor';
import { EmailService } from '../src/modules/email/email.service';
import { PlatformEmailLogService } from '../src/modules/email/platform-email-log.service';
import { EMAIL_PROVIDER, type EmailProvider } from '../src/modules/email/providers/email-provider';
import { JOB_EMAIL_SEND } from '../src/modules/queues/queue-names';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages, getMessageHeaders, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { PlatformEmailLogDto, PlatformEmailProblemDto } from '@storageos/shared';
import type { Job } from 'bullmq';

const ANON = '*** ANONIMIZADO ***';

/**
 * Revisión de «Correos enviados» (diciembre de 2026): un correo, una fila;
 * cada correo con su tenant; reenvío igual que el original; anonimizado
 * completo; correos de propietarios, asesoría e informes en Comunicaciones.
 */
describe('Comunicación: Correos enviados (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let superAuth: Record<string, string>;
  let superAdminId: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    const admin = await seedSuperAdmin('comcorreos');
    superAdminId = admin.id;
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    superAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    await deleteAllMessages();
  });

  async function rowsFor(recipient: string) {
    return db.platformEmailLog.findMany({
      where: { recipient: recipient.toLowerCase() },
      orderBy: { createdAt: 'asc' },
    });
  }

  async function waitRow(recipient: string, subject: string) {
    for (let i = 0; i < 60; i++) {
      const row = (await rowsFor(recipient)).find((r) => r.subject.includes(subject));
      if (row) return row;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`sin registro de «${subject}» para ${recipient}`);
  }

  it('un correo que la cola reintenta deja una sola fila, y la dirección no sale «con problemas»', async () => {
    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const processor = new EmailSendProcessor(app.get(EmailService));
    const stamp = Date.now();
    const to = `reintentos-${stamp}@e2e.local`;
    const data = {
      to,
      kind: 'admin_alert' as const,
      subject: 'Reintentos',
      html: '<p>x</p>',
      text: 'x',
    };
    const job = (attemptsMade: number) =>
      ({
        id: '77',
        name: JOB_EMAIL_SEND,
        // Cada ejecución, su trabajo (el id solo se repite si Redis se vacía).
        timestamp: stamp,
        attemptsMade,
        opts: { attempts: 3 },
        data: { ...data, aboutTenantId: null },
      }) as unknown as Job;
    const spy = jest
      .spyOn(provider, 'send')
      .mockRejectedValueOnce(new Error('caída 1'))
      .mockRejectedValueOnce(new Error('caída 2'));
    try {
      await expect(processor.process(job(0))).rejects.toThrow('caída 1');
      const afterFirst = await rowsFor(to);
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]).toMatchObject({ status: 'failed', attempts: 1 });
      expect(afterFirst[0]!.errorMessage).toContain('se reintentará');
      await expect(processor.process(job(1))).rejects.toThrow('caída 2');
      await processor.process(job(2));
    } finally {
      spy.mockRestore();
    }

    const rows = await rowsFor(to);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'sent',
      attempts: 3,
      errorMessage: null,
      tenantId: null,
    });

    const problems = (await http().get('/admin/email-log/problems').set(superAuth).expect(200))
      .body as PlatformEmailProblemDto[];
    expect(problems.some((p) => p.recipient === to)).toBe(false);

    // La lista no trae el texto: dice si lo hay y se pide aparte.
    const list = await http()
      .get(`/admin/email-log?search=${encodeURIComponent(to)}`)
      .set(superAuth)
      .expect(200);
    const item = (list.body.items as PlatformEmailLogDto[])[0]!;
    expect(item).toMatchObject({ attempts: 3, hasText: true, hasHtml: true });
    expect((item as unknown as Record<string, unknown>).bodyText).toBeUndefined();
    expect(list.body.retentionDays).toBeGreaterThan(0);
  });

  it('cada correo lleva su tenant: no se adivina por el destinatario', async () => {
    const a = await registerVerifiedUser(app, 'comcorreosa');
    const b = await registerVerifiedUser(app, 'comcorreosb');
    // La misma dirección es también usuaria del tenant B (antes: tenant null).
    await db.user.create({
      data: {
        tenantId: b.tenantId,
        email: a.email,
        fullName: 'Misma persona',
        role: 'manager',
        passwordHash: 'x',
        emailVerifiedAt: new Date(),
      },
    });
    await http()
      .post('/auth/password/forgot')
      .send({ tenantSlug: a.slug, email: a.email })
      .expect(204);
    await waitForEmail(a.email, { subjectIncludes: 'ontrase' });
    const reset = await waitRow(a.email, 'ontrase');
    expect(reset.tenantId).toBe(a.tenantId);

    // Una alerta al administrador a una dirección que es de un tenant: de ninguno.
    await http()
      .post('/admin/email-settings/test')
      .set(superAuth)
      .send({ to: b.email })
      .expect(200);
    const alert = await waitRow(b.email, 'Prueba de correo');
    expect(alert.tenantId).toBeNull();
  }, 60_000);

  it('reenviar sale con el mismo remitente, respuesta y cabeceras, una sola vez y queda registrado', async () => {
    const to = `reenvio-${Date.now()}@e2e.local`;
    await app.get(EmailService).sendRendered({
      to,
      kind: 'proposal',
      subject: 'Propuesta para reenviar',
      html: '<p>Tu propuesta</p>',
      text: 'Tu propuesta',
      fromName: 'Ana Comercial · TrasterOS',
      replyTo: { email: 'ana.comercial@e2e.local' },
      headers: { 'List-Unsubscribe': '<https://api.example/v1/public/unsubscribe/abc>' },
      aboutTenantId: null,
    });
    const original = await waitRow(to, 'Propuesta para reenviar');
    await deleteAllMessages();

    const res = await http()
      .post(`/admin/email-log/${original.id}/resend`)
      .set(superAuth)
      .expect(200);
    expect(res.body).toMatchObject({ suppressed: null, recipient: to });
    // Doble clic: el segundo no manda otro.
    const again = await http()
      .post(`/admin/email-log/${original.id}/resend`)
      .set(superAuth)
      .expect(409);
    expect(again.body.code).toBe('email_resend_in_progress');

    const msg = await waitForEmail(to, { subjectIncludes: 'Propuesta para reenviar' });
    const headers = await getMessageHeaders(msg.ID);
    expect(headers['Reply-To']?.[0]).toContain('ana.comercial@e2e.local');
    expect(headers['List-Unsubscribe']?.[0]).toContain('/unsubscribe/abc');
    expect(headers.From?.[0]).toContain('Ana_Comercial');

    const rows = await rowsFor(to);
    expect(rows).toHaveLength(2);
    const copy = rows.find((r) => r.id !== original.id)!;
    expect(copy).toMatchObject({
      resendOfId: original.id,
      kind: 'proposal',
      fromName: 'Ana Comercial · TrasterOS',
      replyTo: 'ana.comercial@e2e.local',
      announcementId: null,
    });
    const audit = await db.superAdminAuditLog.findFirst({
      where: { superAdminId, action: 'admin.email_log.resent' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(audit).toBeTruthy();
  }, 60_000);

  it('el cuerpo que se enseña tapa los enlaces personales', async () => {
    const to = `enlaces-${Date.now()}@e2e.local`;
    await app.get(EmailService).sendRendered({
      to,
      kind: 'announcement',
      subject: 'Anuncio con baja',
      html: '<a href="https://app.example/unsubscribe/TOKENSECRETO123">Baja</a> <a href="https://api.example/v1/public/unsubscribe/OTROTOKEN456">1 clic</a>',
      text: 'Baja: https://app.example/unsubscribe/TOKENSECRETO123',
      aboutTenantId: null,
    });
    const row = await waitRow(to, 'Anuncio con baja');
    const body = await http().get(`/admin/email-log/${row.id}/body`).set(superAuth).expect(200);
    expect(JSON.stringify(body.body)).not.toContain('TOKENSECRETO123');
    expect(JSON.stringify(body.body)).not.toContain('OTROTOKEN456');
  });

  it('el rol soporte no ve las alertas al administrador (lista, cuerpo, CSV ni reenvío)', async () => {
    const support = await seedSuperAdmin('comcorsup');
    await db.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: support.email, password: support.password });
    const supportAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };

    const to = `alerta-sup-${Date.now()}@e2e.local`;
    const subject = `Alerta MRR ${Date.now()}`;
    await app.get(EmailService).sendRendered({
      to,
      kind: 'admin_alert',
      subject,
      html: '<p>MRR en caída</p>',
      text: 'MRR en caída',
      aboutTenantId: null,
    });
    // Un correo sin tipo del mismo destinatario sí lo ve (NULL no se cuela en el filtro).
    await app.get(EmailService).sendRendered({
      to,
      subject: `Sin tipo ${subject}`,
      html: '<p>Hola</p>',
      text: 'Hola',
      aboutTenantId: null,
    });
    const alert = await waitRow(to, subject);
    await waitRow(to, `Sin tipo ${subject}`);
    const q = `/admin/email-log?search=${encodeURIComponent(to)}`;

    // El superadmin la ve.
    const boss = await http().get(q).set(superAuth).expect(200);
    expect(boss.body.items.map((i: { id: string }) => i.id)).toContain(alert.id);
    await http().get(`/admin/email-log/${alert.id}/body`).set(superAuth).expect(200);

    // Soporte: fuera de la lista (también filtrando por su tipo), del cuerpo y del CSV.
    const list = await http().get(q).set(supportAuth).expect(200);
    const subjects = list.body.items.map((i: { subject: string }) => i.subject);
    expect(subjects).toEqual([`Sin tipo ${subject}`]);
    const byKind = await http().get(`${q}&kind=admin_alert`).set(supportAuth).expect(200);
    expect(byKind.body.items).toEqual([]);
    await http().get(`/admin/email-log/${alert.id}/body`).set(supportAuth).expect(404);
    const csv = await http()
      .get(`/admin/email-log/export?search=${encodeURIComponent(to)}`)
      .set(supportAuth)
      .expect(200);
    expect(csv.text).toContain(`Sin tipo ${subject}`);
    expect(
      csv.text.split('\n').filter((l) => l.includes(subject) && !l.includes('Sin tipo')),
    ).toEqual([]);
    await http().post(`/admin/email-log/${alert.id}/resend`).set(supportAuth).expect(403);
  });

  it('filtros: «Sin tipo», fechas en hora de España y CSV en español', async () => {
    const to = `sintipo-${Date.now()}@e2e.local`;
    await app.get(EmailService).sendRendered({
      to,
      category: 'billing',
      subject: 'Correo sin tipo',
      html: '<p>x</p>',
      text: 'x',
      aboutTenantId: null,
    });
    await waitRow(to, 'Correo sin tipo');
    const none = await http()
      .get(`/admin/email-log?kind=none&search=${encodeURIComponent(to)}`)
      .set(superAuth)
      .expect(200);
    expect((none.body.items as PlatformEmailLogDto[]).map((r) => r.kind)).toEqual([null]);
    await http().get('/admin/email-log?kind=card_notice').set(superAuth).expect(200);
    await http().get('/admin/email-log?kind=nope').set(superAuth).expect(400);

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
      new Date(),
    );
    const inRange = await http()
      .get(`/admin/email-log?from=${today}&to=${today}&search=${encodeURIComponent(to)}`)
      .set(superAuth)
      .expect(200);
    expect(inRange.body.items).toHaveLength(1);
    const before = await http()
      .get(`/admin/email-log?to=2020-01-01&search=${encodeURIComponent(to)}`)
      .set(superAuth)
      .expect(200);
    expect(before.body.items).toHaveLength(0);
    await http().get('/admin/email-log?from=2026-13-40').set(superAuth).expect(400);
    await http().get('/admin/email-log?from=2026-02-02&to=2026-01-01').set(superAuth).expect(400);

    const csv = await http()
      .get(`/admin/email-log/export?search=${encodeURIComponent(to)}`)
      .set(superAuth)
      .expect(200);
    expect(csv.text).toContain('Entregado;Proveedor;Intentos');
    expect(csv.text).toContain('Enviado');
    expect(csv.text).toContain('Sin tipo');

    // Un cursor no válido en «Direcciones bloqueadas» ya no da 500.
    await http().get('/admin/email-settings/suppressions?cursor=nope').set(superAuth).expect(400);
  });

  it('anonimizar el tenant vacía también los asuntos y sus correos sin tenant; y el inquilino, los avisos que lo nombran', async () => {
    const owner: VerifiedUser = await registerVerifiedUser(app, 'comcorreosanon');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({ customerType: 'individual', firstName: 'Pepe', lastName: 'Pérez', country: 'ES' })
      .expect(201);
    // Aviso al equipo que nombra al inquilino (con su ficha).
    await app.get(PlatformEmailLogService).record({
      to: owner.email,
      subject: 'Nuevo mensaje de Pepe Pérez',
      text: 'Pepe Pérez te ha escrito',
      kind: 'staff_notice',
      status: 'sent',
      tenantId: owner.tenantId,
      customerId: customer.body.id as string,
    });
    await http()
      .post(`/rgpd/customers/${customer.body.id as string}/anonymize`)
      .set(auth)
      .expect(204);
    const aboutCustomer = await db.platformEmailLog.findMany({
      where: { customerId: customer.body.id as string },
    });
    expect(aboutCustomer).toHaveLength(1);
    expect(aboutCustomer[0]).toMatchObject({ subject: ANON, recipient: ANON, bodyText: null });

    // Un correo antiguo sin tenant a la dirección del propietario.
    await db.platformEmailLog.create({
      data: {
        tenantId: null,
        recipient: owner.email.toLowerCase(),
        subject: 'Fulano te ha invitado',
        bodyText: 'Hola',
        kind: 'payment_pending',
        status: 'sent',
      },
    });
    await db.platformEmailLog.create({
      data: {
        tenantId: owner.tenantId,
        recipient: owner.email.toLowerCase(),
        subject: 'Nuevo contacto desde tu web: Juana',
        bodyText: 'Juana, 600111222',
        kind: 'staff_notice',
        status: 'sent',
      },
    });
    await http()
      .post(`/admin/tenants/${owner.tenantId}/anonymize`)
      .set(superAuth)
      .send({ reason: 'Derecho al olvido', ...(await anonymizeNow(db, owner.tenantId)) })
      .expect(200);
    const left = await db.platformEmailLog.findMany({
      where: { OR: [{ recipient: owner.email.toLowerCase() }, { tenantId: owner.tenantId }] },
    });
    for (const r of left) {
      expect(r).toMatchObject({ recipient: ANON, subject: ANON, bodyText: null });
    }
    expect(left.length).toBeGreaterThan(0);
    expect(await db.platformEmailLog.count({ where: { subject: 'Fulano te ha invitado' } })).toBe(
      0,
    );
  }, 90_000);

  it('liquidaciones e informes a la asesoría quedan en Comunicaciones del tenant', async () => {
    const owner = await registerVerifiedUser(app, 'comcorreosasesor');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const email = `asesoria-${Date.now().toString(36)}@e2e.local`;
    await http()
      .put('/fiscal/accountant')
      .set(auth)
      .send({ email, frequency: 'quarterly' })
      .expect(200);
    await http()
      .post('/fiscal/accountant/send')
      .set(auth)
      .send({ from: '2026-01-01', to: '2026-03-31' })
      .expect(200);
    await waitForEmail(email, { subjectIncludes: 'Documentación contable' });
    const comm = await db.communication.findFirst({
      where: { tenantId: owner.tenantId, recipient: email },
    });
    expect(comm).toMatchObject({ source: 'fiscal.accountant_report', status: 'sent' });
    // El enlace firmado del Excel no queda legible en el historial del tenant.
    expect(comm!.bodyText).toContain('accountant-reports/[[SECRET-');
  }, 60_000);
});
