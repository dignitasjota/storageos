import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** Notas y motivo de una factura, saldo anterior anulado y fecha del justificante. */
describe('Notas, saldo anulado y fecha del justificante (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    await setTenantPlan(owner.slug, 'pro');
    await ensureDefaultSeries(app, owner.accessToken);
    return { owner, auth: { Authorization: `Bearer ${owner.accessToken}` } };
  }

  it('el motivo de la simplificada va aparte y las notas de una emitida no cambian', async () => {
    const { auth } = await setup('notas-f2');
    const items = [{ description: 'Transporte', quantity: 1, unitPrice: 500, taxRate: 0 }];
    const created = await http()
      .post('/invoices')
      .set(auth)
      .send({
        invoiceType: 'F2',
        simplifiedJustification: 'transport',
        notes: 'Entrega en mostrador',
        internalNotes: 'Cliente de paso',
        items,
      })
      .expect(201);
    expect(created.body).toMatchObject({
      notes: 'Entrega en mostrador',
      internalNotes: 'Cliente de paso',
      simplifiedJustification: 'transport',
    });
    const id = created.body.id as string;

    // Cambiar las notas del borrador no quita el motivo.
    const edited = await http()
      .patch(`/invoices/${id}`)
      .set(auth)
      .send({ notes: 'Otra nota', items })
      .expect(200);
    expect(edited.body.simplifiedJustification).toBe('transport');

    // Se duplica con su motivo.
    const copy = await http().post(`/invoices/${id}/duplicate`).set(auth).expect(201);
    expect(copy.body).toMatchObject({ simplifiedJustification: 'transport', notes: 'Otra nota' });

    await http().post(`/invoices/${id}/issue`).set(auth).send({}).expect(200);
    const locked = await http().patch(`/invoices/${id}`).set(auth).send({ notes: 'Cambiada' });
    expect(locked.status).toBe(400);
    expect(locked.body.code).toBe('invoice_notes_locked');

    const internal = await http()
      .patch(`/invoices/${id}`)
      .set(auth)
      .send({ internalNotes: 'Llamar el lunes', notes: 'Otra nota' })
      .expect(200);
    expect(internal.body).toMatchObject({ notes: 'Otra nota', internalNotes: 'Llamar el lunes' });
    const cleared = await http()
      .patch(`/invoices/${id}`)
      .set(auth)
      .send({ internalNotes: '' })
      .expect(200);
    expect(cleared.body.internalNotes).toBeNull();
  });

  it('un borrador simplificado sin motivo por encima del límite no se emite', async () => {
    const { auth } = await setup('notas-limite');
    const created = await http()
      .post('/invoices')
      .set(auth)
      .send({
        invoiceType: 'F2',
        simplifiedJustification: 'other',
        items: [{ description: 'x', quantity: 1, unitPrice: 500, taxRate: 0 }],
      })
      .expect(201);
    await admin.invoice.update({
      where: { id: created.body.id },
      data: { simplifiedJustification: null },
    });
    const res = await http().post(`/invoices/${created.body.id}/issue`).set(auth).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('f2_amount_limit_exceeded');
  });

  it('la migración separa el motivo de las notas sin reescribir las de las emitidas', async () => {
    const { auth } = await setup('notas-migra');
    const body = {
      invoiceType: 'F2',
      simplifiedJustification: 'transport',
      items: [{ description: 'x', quantity: 1, unitPrice: 500, taxRate: 0 }],
    };
    const draft = (await http().post('/invoices').set(auth).send(body).expect(201)).body.id;
    const issued = (await http().post('/invoices').set(auth).send(body).expect(201)).body.id;
    await http().post(`/invoices/${issued}/issue`).set(auth).send({}).expect(200);
    // Como se guardaban antes.
    await admin.invoice.updateMany({
      where: { id: { in: [draft, issued] } },
      data: { notes: '[F2:transport] Entrega', simplifiedJustification: null },
    });

    const sql = readFileSync(
      join(
        __dirname,
        '../../../packages/database/prisma/migrations/20270725100000_invoice_notes_fields/migration.sql',
      ),
      'utf8',
    );
    for (const statement of sql.split(/;\s*$/m)) {
      const update = statement.slice(statement.indexOf('UPDATE "invoices"'));
      if (statement.includes('UPDATE "invoices"')) await admin.$executeRawUnsafe(update);
    }

    const rows = await admin.invoice.findMany({ where: { id: { in: [draft, issued] } } });
    const of = (id: string) => rows.find((r) => r.id === id)!;
    expect(of(draft)).toMatchObject({ simplifiedJustification: 'transport', notes: 'Entrega' });
    expect(of(issued)).toMatchObject({
      simplifiedJustification: 'transport',
      notes: '[F2:transport] Entrega',
    });
  });

  it('las notas internas no salen en la exportación del inquilino y se borran al anonimizar', async () => {
    const { owner, auth } = await setup('notas-rgpd');
    const customerId = await createCustomer(app, owner.accessToken, {});
    const created = await http()
      .post('/invoices')
      .set(auth)
      .send({
        customerId,
        internalNotes: 'Anotación reservada',
        items: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 21 }],
      })
      .expect(201);

    const exported = await http().get(`/rgpd/customers/${customerId}/export`).set(auth).expect(200);
    expect(JSON.stringify(exported.body)).not.toContain('Anotación reservada');

    await http().post(`/rgpd/customers/${customerId}/anonymize`).set(auth).send({}).expect(204);
    const after = await admin.invoice.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(after.internalNotes).toBeNull();
  });

  it('anular un saldo cobrado en parte no toca sus importes', async () => {
    const { owner, auth } = await setup('notas-saldo');
    const ana = await createCustomer(app, owner.accessToken, { email: 'ana@notas.local' });
    const csv = [
      'Email,Nº factura,Fecha factura,Vencimiento,Concepto,Importe pendiente',
      'ana@notas.local,F-1,01/10/2024,15/10/2024,Alquiler octubre,100',
    ].join('\n');
    await http().post('/imports/legacy-balances/commit').set(auth).send({ csv }).expect(201);
    const row = await admin.invoice.findFirstOrThrow({ where: { customerId: ana } });
    await http()
      .post(`/invoices/${row.id}/mark-paid`)
      .set(auth)
      .send({ amount: 40, methodType: 'cash' })
      .expect(200);

    const res = await http()
      .post(`/invoices/${row.id}/cancel`)
      .set(auth)
      .send({ reason: 'El resto no se reclama' })
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'paid',
      total: 100,
      subtotal: 100,
      amountPaid: 100,
      amountCompensated: 60,
      amountPending: 0,
    });
    expect(res.body.items[0].total).toBe(100);

    // El área de clientes sigue enseñando lo que quedó: 40 €.
    const link = await http().post(`/customers/${ana}/portal-link`).set(auth).expect(201);
    const token = new URL(link.body.url).searchParams.get('token')!;
    const session = await http().post('/portal/login/consume').send({ token }).expect(200);
    const mine = await http()
      .get('/portal/me/invoices')
      .set({ Authorization: `Bearer ${session.body.accessToken}` })
      .expect(200);
    expect(mine.body[0]).toMatchObject({ total: 40, amountPaid: 40, amountPending: 0 });
    expect(mine.body[0]).not.toHaveProperty('internalNotes');

    // En la exportación de la asesoría, el importe importado sigue siendo 100.
    const exp = await http()
      .get('/fiscal/accountant-export')
      .set(auth)
      .query({ from: '2024-01-01', to: madridToday() })
      .expect(200);
    expect(exp.body.legacyBalances[0]).toMatchObject({ imported: 100, pending: 0 });

    // Deshacer el cobro real deja por cobrar esos 40, no los 100.
    const undone = await http()
      .post(`/invoices/${row.id}/payments/${await cashPaymentId(row.id)}/undo`)
      .set(auth)
      .send({ reason: 'Apuntado por error' })
      .expect(200);
    expect(undone.body).toMatchObject({ total: 100, amountPaid: 60, amountPending: 40 });
  });

  async function cashPaymentId(invoiceId: string): Promise<string> {
    const p = await admin.payment.findFirstOrThrow({ where: { invoiceId, methodType: 'cash' } });
    return p.id;
  }

  it('el justificante de fianza lleva la fecha del negocio, no la de UTC', async () => {
    const { owner, auth } = await setup('notas-fianza');
    // Una zona en la que ahora mismo es otro día que en UTC.
    const zone = new Date().getUTCHours() >= 12 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
    await admin.tenant.update({ where: { slug: owner.slug }, data: { timezone: zone } });
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    expect(local).not.toBe(new Date().toISOString().slice(0, 10));

    const customerId = await createCustomer(app, owner.accessToken, {});
    const { contractId } = await signedContractFor(app, owner.accessToken, { id: customerId });
    await admin.contract.update({ where: { id: contractId }, data: { depositAmount: 80 } });
    await http()
      .post(`/contracts/${contractId}/deposit/collect`)
      .set(auth)
      .send({ methodType: 'cash' })
      .expect(200);
    const receipt = await admin.invoice.findFirstOrThrow({
      where: { contractId, kind: 'deposit_receipt' },
    });
    expect(receipt.issueDate!.toISOString().slice(0, 10)).toBe(local);
  });
});
