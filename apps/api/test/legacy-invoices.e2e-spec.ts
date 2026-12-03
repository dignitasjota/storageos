import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { LegacyInvoicesService } from '../src/modules/legacy-invoices/legacy-invoices.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

describe('Histórico de facturación de otro programa (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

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

  const http = () => request(app.getHttpServer());

  async function portalToken(auth: Record<string, string>, customerId: string): Promise<string> {
    const gen = await http().post(`/customers/${customerId}/portal-link`).set(auth).expect(201);
    const token = (gen.body.url as string).match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/)?.[1];
    const consume = await http().post('/portal/login/consume').send({ token }).expect(200);
    return consume.body.accessToken as string;
  }

  it('importa por lotes, lo enseña en la ficha y el área de clientes sin sumar a la deuda, y se deshace', async () => {
    const owner = await registerVerifiedUser(app, 'legacyinv');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const ana = await createCustomer(app, owner.accessToken, {
      firstName: 'Ana',
      lastName: 'García',
      email: 'ana@legacy.local',
    });
    const luis = await createCustomer(app, owner.accessToken, {
      firstName: 'Luis',
      lastName: 'Pérez',
      email: 'luis@legacy.local',
      documentNumber: '12345678Z',
    });
    const { contractId, unitId } = await signedContractFor(app, owner.accessToken, { id: ana });
    const unit = await admin.unit.findUniqueOrThrow({ where: { id: unitId } });

    // Cabeceras como las de SpaceManager (en inglés) y formatos españoles.
    const csv = [
      'Customer,Email,VAT Number,Unit,Invoice No,Invoice Date,Due Date,Description,Net,VAT,Gross,Paid,Status,Paid Date',
      `,ana@legacy.local,,${unit.code},F-001,15/03/2024,30/03/2024,Alquiler marzo,"50,00","10,50","60,50","60,50",Pagada,20/03/2024`,
      ',,12345678Z,,F-002,2024-04-01,,Alquiler abril,"100,00",,"121,00","21,00",,',
      'Ana García,,,,F-003,01/05/2024,,Alquiler mayo,,,"60,50",,Anulada,',
      'Desconocido,,,,F-004,01/05/2024,,,,,10,,Pagada,',
      ',ana@legacy.local,,,F-005,31/02/2024,,,,,10,,Pagada,',
      ',ana@legacy.local,,,F-006,01/06/2024,,,"100,00","21,00","130,00",,Pagada,',
      ',ana@legacy.local,,,F-001,01/07/2024,,,,,10,,Pagada,',
    ].join('\n');

    const preview = await http()
      .post('/imports/legacy-invoices/preview')
      .set(auth)
      .send({ csv, sourceSystem: 'SpaceManager' });
    expect(preview.status).toBe(201);
    // 3 válidas; sin inquilino, fecha imposible, importes que no cuadran y número repetido.
    expect(preview.body.summary).toEqual({ total: 7, valid: 3, invalid: 4, duplicates: 0 });

    const commit = await http()
      .post('/imports/legacy-invoices/commit')
      .set(auth)
      .send({ csv, sourceSystem: 'SpaceManager', fileName: 'facturas.csv', onDuplicate: 'skip' });
    expect(commit.status).toBe(201);
    expect(commit.body.summary.created).toBe(3);
    const batchId = commit.body.batchId as string;
    expect(batchId).toBeTruthy();

    const f1 = await admin.legacyInvoice.findFirstOrThrow({
      where: { tenantId: owner.tenantId, number: 'F-001' },
    });
    expect(f1).toMatchObject({
      customerId: ana,
      contractId,
      sourceSystem: 'SpaceManager',
      status: 'paid',
      unitLabel: unit.code,
    });
    expect(Number(f1.taxAmount)).toBe(10.5);
    const f2 = await admin.legacyInvoice.findFirstOrThrow({
      where: { tenantId: owner.tenantId, number: 'F-002' },
    });
    // Encontrado por el documento; el IVA sale de la diferencia y el estado de lo cobrado.
    expect(f2).toMatchObject({ customerId: luis, status: 'pending' });
    expect(Number(f2.taxAmount)).toBe(21);

    // Volver a importar el mismo fichero: todo repetido, nada nuevo ni lote vacío.
    const again = await http()
      .post('/imports/legacy-invoices/commit')
      .set(auth)
      .send({ csv, sourceSystem: 'SpaceManager', onDuplicate: 'skip' });
    expect(again.body.summary).toMatchObject({ created: 0, skipped: 3 });
    expect(again.body.batchId).toBeNull();

    // Lotes.
    const batches = await http().get('/legacy-invoices/batches').set(auth).expect(200);
    expect(batches.body).toHaveLength(1);
    expect(batches.body[0]).toMatchObject({
      id: batchId,
      sourceSystem: 'SpaceManager',
      fileName: 'facturas.csv',
      invoiceCount: 3,
      customerCount: 2,
      pendingCount: 1,
      withBalanceCount: 0,
      firstIssueDate: '2024-03-15',
    });

    // Ficha del inquilino.
    const anaList = await http().get(`/customers/${ana}/legacy-invoices`).set(auth).expect(200);
    expect(anaList.body.items.map((i: { number: string }) => i.number)).toEqual(['F-003', 'F-001']);
    expect(anaList.body.summary).toMatchObject({ count: 2, total: 60.5, paid: 60.5, pending: 0 });
    const luisList = await http().get(`/customers/${luis}/legacy-invoices`).set(auth).expect(200);
    expect(luisList.body.summary).toMatchObject({ count: 1, pending: 100, pendingCount: 1 });

    // No suma a la deuda ni aparece entre las facturas.
    const account = await http().get(`/customers/${luis}/account`).set(auth).expect(200);
    expect(account.body.overdue).toBeNull();
    expect(account.body.pendingNotDue).toBe(0);
    const invoices = await http().get('/invoices').set(auth).query({ customerId: luis });
    expect(Array.isArray(invoices.body) ? invoices.body : invoices.body.items).toHaveLength(0);

    // Área de clientes (solo lectura).
    const token = await portalToken(auth, luis);
    const portal = await http()
      .get('/portal/me/legacy-invoices')
      .set({ Authorization: `Bearer ${token}` })
      .expect(200);
    expect(portal.body).toHaveLength(1);
    expect(portal.body[0]).toMatchObject({ number: 'F-002', total: 121, status: 'pending' });
    expect(portal.body[0].customerId).toBeUndefined();
    await http().get('/portal/me/legacy-invoices').expect(401);

    // Pendientes del lote, para crear sus saldos.
    const pending = await http()
      .get(`/legacy-invoices/batches/${batchId}/pending`)
      .set(auth)
      .expect(200);
    expect(pending.body).toEqual([
      expect.objectContaining({ number: 'F-002', customerId: luis, pendingAmount: 100 }),
    ]);

    // Con el saldo creado y enlazado, el lote no se puede deshacer.
    const series = await admin.invoiceSeries.findFirstOrThrow({
      where: { tenantId: owner.tenantId },
    });
    const fakeBalance = await admin.invoice.create({
      data: {
        tenantId: owner.tenantId,
        seriesId: series.id,
        customerId: luis,
        invoiceNumber: `DRAFT-legacy-${Date.now()}`,
        sequenceNumber: 0,
        status: 'draft',
      },
    });
    const service = app.get(LegacyInvoicesService);
    const linked = await admin.$transaction((tx) =>
      service.linkBalanceInTx(tx, f2.id, fakeBalance.id),
    );
    expect(linked).toBe(true);
    const blocked = await http().delete(`/legacy-invoices/batches/${batchId}`).set(auth);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('legacy_batch_has_balances');
    await admin.legacyInvoice.update({ where: { id: f2.id }, data: { balanceInvoiceId: null } });

    const undo = await http().delete(`/legacy-invoices/batches/${batchId}`).set(auth).expect(200);
    expect(undo.body).toEqual({ deleted: 3 });
    expect(await admin.legacyInvoice.count({ where: { tenantId: owner.tenantId } })).toBe(0);
    const audit = await admin.auditLog.findFirst({
      where: { tenantId: owner.tenantId, action: 'legacy_invoices.batch_undone' },
    });
    expect(audit).not.toBeNull();
    await http().delete(`/legacy-invoices/batches/${batchId}`).set(auth).expect(404);
  });

  it('«crear igualmente» sustituye la factura ya importada y borra el lote que queda vacío', async () => {
    const owner = await registerVerifiedUser(app, 'legacyrep');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await createCustomer(app, owner.accessToken, { email: 'marta@legacy.local' });
    const first = await http().post('/imports/legacy-invoices/commit').set(auth).send({
      csv: 'email,factura,fecha,total,estado\nmarta@legacy.local,A-1,2024-01-10,50,pendiente',
    });
    expect(first.body.summary.created).toBe(1);

    // «Paid» como sí/no (como en algunas exportaciones) vale como estado.
    const csv2 = 'email,factura,fecha,total,paid\nmarta@legacy.local,A-1,2024-01-10,50,yes';
    const preview = await http()
      .post('/imports/legacy-invoices/preview')
      .set(auth)
      .send({ csv: csv2 });
    expect(preview.body.summary.duplicates).toBe(1);
    const second = await http()
      .post('/imports/legacy-invoices/commit')
      .set(auth)
      .send({ csv: csv2, onDuplicate: 'create' });
    expect(second.body.summary.created).toBe(1);
    const rows = await admin.legacyInvoice.findMany({ where: { tenantId: owner.tenantId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'paid', sourceSystem: 'Sistema anterior' });
    expect(rows[0]!.batchId).toBe(second.body.batchId);
    expect(await admin.legacyInvoiceBatch.count({ where: { tenantId: owner.tenantId } })).toBe(1);
  });

  it('anonimizar al inquilino vacía el concepto y la exportación de sus datos lo incluye', async () => {
    const owner = await registerVerifiedUser(app, 'legacyrgpd');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const pepe = await createCustomer(app, owner.accessToken, { email: 'pepe@legacy.local' });
    await http()
      .post('/imports/legacy-invoices/commit')
      .set(auth)
      .send({
        csv: 'email,factura,fecha,concepto,trastero,total,estado\npepe@legacy.local,B-1,2023-11-02,Alquiler de Pepe,X9,30,pagada',
      })
      .expect(201);

    const exported = await http().get(`/rgpd/customers/${pepe}/export`).set(auth).expect(200);
    expect(exported.body.legacyInvoices).toEqual([
      expect.objectContaining({ number: 'B-1', concept: 'Alquiler de Pepe' }),
    ]);

    const preview = await http().get(`/rgpd/customers/${pepe}/anonymize-preview`).set(auth);
    expect(preview.body.kept.map((k: { label: string }) => k.label)).toContain(
      'Facturas del sistema anterior',
    );
    await http().post(`/rgpd/customers/${pepe}/anonymize`).set(auth).expect(204);
    const row = await admin.legacyInvoice.findFirstOrThrow({
      where: { tenantId: owner.tenantId, number: 'B-1' },
    });
    expect(row).toMatchObject({ concept: '*** ANONIMIZADO ***', unitLabel: null });
    expect(Number(row.total)).toBe(30);
  });

  it('exige sesión y permiso', async () => {
    await http().get('/legacy-invoices/batches').expect(401);
    await http().post('/imports/legacy-invoices/preview').send({ csv: 'a' }).expect(401);
  });
});
