import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { WhatsappInboxService } from '../src/modules/whatsapp-business/whatsapp-inbox.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * El cliente administrador atado a un tenant (`forTenant`) no alcanza filas de
 * otro, y los módulos que lo usan siguen sin cruzar datos entre dos negocios.
 */
describe('Cliente administrador con tenant (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());
  const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

  interface Business {
    tenantId: string;
    slug: string;
    auth: { Authorization: string };
    customerId: string;
    contractId: string;
    unitId: string;
  }
  let a: Business;
  let b: Business;

  async function business(prefix: string): Promise<Business> {
    const owner = await registerVerifiedUser(app, prefix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${prefix}-${Date.now()}@e2e.local`,
    });
    const { contractId, unitId } = await signedContractFor(app, owner.accessToken, {
      id: customerId,
    });
    return {
      tenantId: owner.tenantId,
      slug: owner.slug,
      auth,
      customerId,
      contractId,
      unitId,
    };
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    a = await business('scopea');
    b = await business('scopeb');
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('las lecturas por id no alcanzan al otro tenant', async () => {
    const db = admin.forTenant(a.tenantId);
    await expect(db.contract.findUnique({ where: { id: a.contractId } })).resolves.not.toBeNull();
    await expect(db.contract.findUnique({ where: { id: b.contractId } })).resolves.toBeNull();
    await expect(db.contract.findFirst({ where: { id: b.contractId } })).resolves.toBeNull();
    await expect(db.contract.findUniqueOrThrow({ where: { id: b.contractId } })).rejects.toThrow();
    await expect(db.customer.count({ where: { id: b.customerId } })).resolves.toBe(0);
    const all = await db.contract.findMany({ select: { id: true } });
    expect(all).toEqual([{ id: a.contractId }]);
    const groups = await db.unit.groupBy({ by: ['tenantId'], _count: { _all: true } });
    expect(groups.map((g) => g.tenantId)).toEqual([a.tenantId]);
    // Un filtro que pida el otro tenant no lo abre.
    await expect(db.contract.findMany({ where: { tenantId: b.tenantId } })).resolves.toEqual([]);
  });

  it('las escrituras tampoco, dentro y fuera de una transacción', async () => {
    const db = admin.forTenant(a.tenantId);
    const where = { id: b.customerId };
    await expect(db.customer.update({ where, data: { firstName: 'X' } })).rejects.toThrow();
    await expect(db.customer.delete({ where })).rejects.toThrow();
    await expect(db.customer.updateMany({ where, data: { firstName: 'X' } })).resolves.toEqual({
      count: 0,
    });
    await expect(db.customer.deleteMany({ where })).resolves.toEqual({ count: 0 });
    await expect(
      db.$transaction(async (tx) => tx.customer.update({ where, data: { firstName: 'X' } })),
    ).rejects.toThrow();
    // En lote es atómico: si falla la ajena, la propia no se queda.
    await expect(
      db.$transaction([
        db.customer.update({ where: { id: a.customerId }, data: { firstName: 'Lote' } }),
        db.customer.update({ where, data: { firstName: 'X' } }),
      ]),
    ).rejects.toThrow();
    const rows = await admin.customer.findMany({
      where: { id: { in: [a.customerId, b.customerId] } },
      select: { firstName: true },
    });
    expect(rows.map((r) => r.firstName)).not.toContain('X');
    expect(rows.map((r) => r.firstName)).not.toContain('Lote');
  });

  it('crea con su tenant y un upsert no pisa la fila de otro', async () => {
    const dbA = admin.forTenant(a.tenantId);
    const dbB = admin.forTenant(b.tenantId);
    // Sin `tenantId`, con el campo suelto y con la relación.
    const loose = await dbA.contractEvent.create({
      data: { contractId: a.contractId, eventType: 'note_added' } as never,
    });
    const related = await dbA.contractEvent.create({
      data: { contract: { connect: { id: a.contractId } }, eventType: 'note_added' } as never,
    });
    expect([loose.tenantId, related.tenantId]).toEqual([a.tenantId, a.tenantId]);

    const theirs = await dbB.webChatConversation.create({
      data: { tenantId: b.tenantId, visitorId: 'v-upsert', locale: 'es' },
    });
    await expect(
      dbA.webChatConversation.upsert({
        where: { id: theirs.id },
        create: { id: theirs.id, tenantId: a.tenantId, visitorId: 'v-otro', locale: 'en' },
        update: { locale: 'en' },
      }),
    ).rejects.toThrow();
    await expect(
      admin.webChatConversation.findUniqueOrThrow({ where: { id: theirs.id } }),
    ).resolves.toMatchObject({ tenantId: b.tenantId, locale: 'es' });
  });

  it('área de clientes y alta online: con la sesión de uno no se llega al otro', async () => {
    const link = await http()
      .post(`/customers/${a.customerId}/portal-link`)
      .set(a.auth)
      .expect(201);
    const token = new URL(link.body.url as string).searchParams.get('token');
    const session = await http().post('/portal/login/consume').send({ token }).expect(200);
    const portal = { Authorization: `Bearer ${session.body.accessToken as string}` };

    await http().get(`/portal/me/contracts/${a.contractId}/detail`).set(portal).expect(200);
    await http().get(`/portal/me/contracts/${b.contractId}/detail`).set(portal).expect(404);
    const data = await http().get('/portal/me/data').set(portal).expect(200);
    expect(data.body.contracts).toHaveLength(1);
    await http()
      .post(`/contracts/${b.contractId}/annexes`)
      .set(a.auth)
      .send({ title: 'Anexo', body: 'Texto del anexo de prueba para otro negocio.' })
      .expect(404);
    await http()
      .post(`/contracts/${b.contractId}/payment-deadline`)
      .set(a.auth)
      .send({ days: 1 })
      .expect(404);
  });

  it('chat de la web: el mismo visitante en dos webs son dos conversaciones', async () => {
    await setTenantPlan(a.slug, 'pro');
    await setTenantPlan(b.slug, 'pro');
    const visitorId = `v-${Date.now()}-dos`;
    for (const t of [a, b]) {
      await http()
        .post(`/public/landing/${t.slug}/chat`)
        .set('User-Agent', UA)
        .send({ visitorId, message: `Soy de ${t.slug}` })
        .expect(200);
    }
    for (const t of [a, b]) {
      const history = await http()
        .post(`/public/landing/${t.slug}/chat/history`)
        .send({ visitorId })
        .expect(200);
      expect(history.body.messages).toHaveLength(2);
      expect(history.body.messages[0].content).toBe(`Soy de ${t.slug}`);
    }
  });

  it('WhatsApp: un aviso de entrega solo toca los mensajes de quien lo firma', async () => {
    const conversation = await admin.whatsappConversation.create({
      data: { tenantId: b.tenantId, waId: '34600111222' },
    });
    const waMessageId = `wamid.scope-${Date.now()}`;
    const message = await admin.whatsappMessage.create({
      data: {
        tenantId: b.tenantId,
        conversationId: conversation.id,
        direction: 'out',
        sender: 'staff',
        body: 'Hola',
        waMessageId,
        status: 'sent',
      },
    });
    const inbox = app.get(WhatsappInboxService);
    const status = () => admin.whatsappMessage.findUniqueOrThrow({ where: { id: message.id } });

    await inbox.handleStatus({ waMessageId, status: 'read', error: null, tenantId: a.tenantId });
    await expect(status()).resolves.toMatchObject({ status: 'sent' });
    await inbox.handleStatus({ waMessageId, status: 'read', error: null });
    await expect(status()).resolves.toMatchObject({ status: 'read' });
  });
});
