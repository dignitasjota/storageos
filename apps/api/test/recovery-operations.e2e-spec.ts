import { getQueueToken } from '@nestjs/bullmq';
import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import * as queueNames from '../src/modules/queues/queue-names';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

/**
 * Modo recuperación: escrituras públicas y del área de clientes, mandatos y
 * credenciales del personal se cortan con 503 sin escribir; la operativa del
 * panel (clientes, trasteros, reservas, firmas sin credenciales, facturas,
 * pagos manuales, PDF) sigue funcionando sin ninguna salida externa.
 */
describe('Recuperación: escrituras bloqueadas y operativa que sigue (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());
  const saved = process.env.RECOVERY_WORKER_MODE;

  let owner: Awaited<ReturnType<typeof registerVerifiedUser>>;
  let auth: { Authorization: string };
  let portal: { Authorization: string };
  let tenantId: string;
  let facilityId: string;
  let unitIds: string[];
  let customerId: string;
  let mandateId: string;
  let credentialId: string;
  const email = `rcops-${Date.now()}@e2e.local`;

  beforeAll(async () => {
    delete process.env.RECOVERY_WORKER_MODE;
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);

    owner = await registerVerifiedUser(app, 'rcops');
    auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'pro');
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    ({ facilityId, unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 5,
    }));
    customerId = await createCustomer(app, owner.accessToken, { email });
    await ensureDefaultSeries(app, owner.accessToken);

    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({ customerId, unitId: unitIds[0], startDate: '2026-01-01', priceMonthly: 80 });
    await http().post(`/contracts/${contract.body.id}/sign`).set(auth).expect(200);

    const mandate = await http()
      .post('/sepa/mandates')
      .set(auth)
      .send({
        customerId,
        iban: 'ES9121000418450200051332',
        signedOutside: true,
        signedAt: '2026-01-15',
      })
      .expect(201);
    mandateId = mandate.body.id as string;

    const cred = await http()
      .post('/access/credentials')
      .set(auth)
      .send({ allFacilities: true, customerId, method: 'pin' })
      .expect(201);
    credentialId = cred.body.id as string;

    await http().post('/portal/login/request').send({ tenantSlug: owner.slug, email }).expect(204);
    const mail = await waitForEmail(email, { subjectIncludes: 'Accede' });
    const token = mail.Text.match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/)?.[1];
    const consume = await http().post('/portal/login/consume').send({ token });
    portal = { Authorization: `Bearer ${consume.body.accessToken as string}` };
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.RECOVERY_WORKER_MODE;
    else process.env.RECOVERY_WORKER_MODE = saved;
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  beforeEach(() => {
    process.env.RECOVERY_WORKER_MODE = 'true';
  });

  afterEach(() => {
    delete process.env.RECOVERY_WORKER_MODE;
  });

  /** Recuentos de todo lo que las escrituras bloqueadas podrían haber creado. */
  async function snapshot() {
    const where = { tenantId };
    return {
      tenants: await admin.tenant.count(),
      leads: await admin.lead.count({ where }),
      contracts: await admin.contract.count({ where }),
      waitlist: await admin.waitlistEntry.count({ where }),
      chats: await admin.webChatConversation.count({ where }),
      messages: await admin.customerMessage.count({ where }),
      incidents: await admin.incident.count({ where }),
      notifications: await admin.notification.count({ where }),
      contactForm: await admin.platformContactMessage.count(),
      accessLogs: await admin.accessLog.count({ where }),
      invoices: await admin.invoice.count({ where }),
    };
  }

  it('las escrituras públicas y del área de clientes responden 503 sin escribir', async () => {
    const before = await snapshot();
    const s = owner.slug;
    const calls = [
      http().post('/auth/register').send({}),
      http().post('/v1/AUTH/Register/').send({}),
      http().post('/platform-contact').send({}),
      http().post(`/public/landing/${s}/contact`).send({}),
      http().post(`/public/landing/${s}/promo/x/lead`).send({}),
      http().post(`/public/landing/${s}/blog/x/lead`).send({}),
      http().post(`/public/landing/${s}/chat`).send({}),
      http().post(`/public/landing/${s}/chat/stream`).send({}),
      http().post(`/public/landing/${s}/chat/book`).send({}),
      http().post(`/public/widget/${s}/leads`).send({}),
      http().post(`/public/move-in/book/${s}`).send({}),
      http().post(`/public/move-in/book/${s}/lead`).send({}),
      http().post(`/public/waitlist/${s}`).send({}),
      http().post('/public/waitlist/interest/abc').send({}),
      http().post('/portal/me/messages').set(portal).send({ body: 'hola' }),
      http().post('/portal/me/ai-chat').set(portal).send({ message: 'hola' }),
      http().post('/portal/me/incidents').set(portal).send({ title: 'Luz fundida' }),
      http().post('/portal/me/unit-requests').set(portal).send({}),
      http().post('/portal/me/waitlist').set(portal).send({}),
      http().post('/portal/me/contracts').set(portal).send({}),
      http().post('/portal/me/doors/abc/open').set(portal),
      http().patch('/portal/me/profile').set(portal).send({ phone: '600000000' }),
      http().post('/portal/me/documents/upload-url').set(portal).send({}),
      http().delete('/portal/me/payment-methods/abc').set(portal),
      http().post('/portal/me/payment-methods/abc/default').set(portal),
      http().put('/portal/me/contracts/abc/insurance').set(portal).send({}),
      http().post('/portal/me/contracts/abc/request-move-out').set(portal).send({}),
    ];
    const results = await Promise.all(calls);
    const failures = results
      .filter((r) => r.status !== 503 || r.body.code !== 'recovery_blocked')
      .map((r) => `${(r as unknown as { req: { path: string } }).req.path} ${r.status}`);
    expect(failures).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('entrada, recuperación de acceso y lecturas siguen respondiendo', async () => {
    expect((await http().get('/portal/me/contracts').set(portal)).status).toBe(200);
    expect((await http().get(`/public/landing/${owner.slug}`)).status).toBe(200);
    await http().post('/portal/login/request').send({ tenantSlug: owner.slug, email }).expect(204);
    await http().post('/portal/login/forgot').send({ tenantSlug: owner.slug, email }).expect(204);
    await http()
      .post('/auth/password/forgot')
      .send({ tenantSlug: owner.slug, email: owner.email })
      .expect(204);
    const login = await http()
      .post('/auth/login')
      .send({ tenantSlug: owner.slug, email: owner.email, password: owner.password });
    expect(login.status).toBe(200);
    expect(
      (await http().patch('/portal/me/preferences').set(portal).send({ marketing: false })).status,
    ).not.toBe(503);
  });

  it('el mandato existente no se cancela ni se sustituye', async () => {
    const before = await admin.sepaMandate.findUniqueOrThrow({ where: { id: mandateId } });
    const del = await http().delete(`/sepa/mandates/${mandateId}`).set(auth);
    expect(del.status).toBe(503);
    expect(del.body.code).toBe('recovery_blocked');
    const replace = await http().post('/sepa/mandates').set(auth).send({
      customerId,
      iban: 'ES9121000418450200051332',
      signedOutside: true,
      signedAt: '2026-02-01',
    });
    expect(replace.status).toBe(503);
    const platform = await http().delete('/settings/saas-billing/sepa-mandate').set(auth);
    expect(platform.status).toBe(503);
    expect(await admin.sepaMandate.findUniqueOrThrow({ where: { id: mandateId } })).toEqual(before);
    expect(await admin.sepaMandate.count({ where: { tenantId } })).toBe(1);
  });

  it('el personal no crea, rota ni reactiva credenciales; suspender y revocar sí', async () => {
    const count = () => admin.accessCredential.count({ where: { tenantId } });
    const before = await count();
    const blocked = [
      await http()
        .post('/access/credentials')
        .set(auth)
        .send({ allFacilities: true, customerId, method: 'pin' }),
      await http().post(`/access/credentials/${credentialId}/rotate`).set(auth).send({}),
      await http()
        .patch(`/access/credentials/${credentialId}`)
        .set(auth)
        .send({ allFacilities: true }),
      await http()
        .post('/access/temporary')
        .set(auth)
        .send({
          holderName: 'Fontanero',
          holderKind: 'supplier',
          method: 'pin',
          allowedFacilityIds: [facilityId],
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      await http().post('/access/door/visitor-pin').set(auth).send({ customerId, facilityId }),
    ];
    expect(blocked.map((r) => [r.status, r.body.code])).toEqual(
      Array(5).fill([503, 'recovery_blocked']),
    );
    expect(await count()).toBe(before);

    const suspended = await http()
      .post(`/access/credentials/${credentialId}/suspend`)
      .set(auth)
      .send({ reason: 'recuperación' });
    expect(suspended.body.status).toBe('suspended');
    const resume = await http().post(`/access/credentials/${credentialId}/resume`).set(auth).send();
    expect(resume.status).toBe(503);
    const revoked = await http()
      .post(`/access/credentials/${credentialId}/revoke`)
      .set(auth)
      .send();
    expect(revoked.body.status).toBe('revoked');
  });

  it('la operativa del panel y la firma por enlace funcionan sin salidas externas', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const names = Object.entries(queueNames)
      .filter(([key]) => key.startsWith('QUEUE_'))
      .map(([, value]) => value as string);
    const jobs = async () => {
      const out: Record<string, number> = {};
      for (const name of names) {
        const queue = app.get<Queue>(getQueueToken(name), { strict: false });
        for (const job of await queue.getJobs(['waiting', 'delayed', 'paused', 'prioritized'])) {
          const key = `${name}:${job.name}`;
          out[key] = (out[key] ?? 0) + 1;
        }
      }
      return out;
    };
    const jobsBefore = await jobs();
    await deleteAllMessages();

    const newEmail = `rcops-new-${Date.now()}@e2e.local`;
    const newCustomer = await createCustomer(app, owner.accessToken, { email: newEmail });
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await http().patch(`/units/${unitIds[4]}`).set(auth).send({ notes: 'revisado' }).expect(200);

    const reservation = await http()
      .post('/reservations')
      .set(auth)
      .send({
        customerId: newCustomer,
        unitId: unitIds[1],
        validFrom: new Date().toISOString(),
        validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        confirmImmediately: true,
      });
    expect(reservation.status).toBe(201);

    // Firma en el panel: el contrato queda activo y no nace ninguna credencial.
    const counter = () => admin.accessCredential.count({ where: { tenantId } });
    const credentialsBefore = await counter();
    const c1 = await http().post('/contracts').set(auth).send({
      customerId: newCustomer,
      unitId: unitIds[2],
      startDate: '2026-01-01',
      priceMonthly: 60,
    });
    expect(c1.status).toBe(201);
    await http().post(`/contracts/${c1.body.id}/sign`).set(auth).expect(200);

    // Firma por enlace: activa, sin credencial y sin cobro online.
    const c2 = await http().post('/contracts').set(auth).send({
      customerId: newCustomer,
      unitId: unitIds[3],
      startDate: '2026-01-01',
      priceMonthly: 55,
    });
    const link = await http().post(`/contracts/${c2.body.id}/request-signature`).set(auth);
    expect(link.status).toBe(201);
    const url = link.body.signingUrl as string;
    const signToken = url.slice(url.indexOf('/sign/') + 6);
    await http().get(`/public/move-in/sign/${signToken}`).expect(200);
    const signed = await http()
      .post(`/public/move-in/sign/${signToken}`)
      .send({
        immediateStart: true,
        signerName: 'Ana García',
        method: 'typed',
        typedSignature: 'Ana García',
        accept: true,
        generalTermsHash: await generalTermsHash(app, signToken),
      });
    expect(signed.status).toBe(201);
    expect(signed.body.status).toBe('active');
    expect(await counter()).toBe(credentialsBefore);

    // Factura, pago manual y PDF.
    const invoice = await http()
      .post('/invoices')
      .set(auth)
      .send({
        customerId: newCustomer,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      });
    expect(invoice.status).toBe(201);
    await http().post(`/invoices/${invoice.body.id}/issue`).set(auth).send({}).expect(200);
    const paid = await http()
      .post(`/invoices/${invoice.body.id}/mark-paid`)
      .set(auth)
      .send({ amount: 121, methodType: 'cash' });
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe('paid');
    const pdf = await http().post(`/invoices/${invoice.body.id}/generate-pdf`).set(auth);
    expect([200, 201]).toContain(pdf.status);

    // Los listeners son asíncronos: se les da tiempo antes de mirar las colas.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const jobsAfter = await jobs();
    const added = Object.fromEntries(
      Object.entries(jobsAfter)
        .map(([k, v]) => [k, v - (jobsBefore[k] ?? 0)] as const)
        .filter(([, v]) => v > 0),
    );
    const queued = await admin.communication.findMany({
      where: { tenantId },
      select: { subject: true, status: true },
      orderBy: { createdAt: 'asc' },
    });
    process.stdout.write(`COMUNICACIONES: ${JSON.stringify(queued)}\n`);
    process.stdout.write(`TRABAJOS ENCOLADOS EN LA OPERATIVA: ${JSON.stringify(added)}\n`);
    expect(await counter()).toBe(credentialsBefore);
    // Las llamadas a Mailpit son del propio test (comprobar que no llegó nada).
    expect(
      fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes(':8026/')),
    ).toEqual([]);
    await expect(waitForEmail(newEmail, { timeoutMs: 1000 })).rejects.toThrow();
  });
});
