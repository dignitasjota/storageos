import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { LegacyInvoicesService } from '../src/modules/legacy-invoices/legacy-invoices.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridYearMonth } from './helpers/madrid-date';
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
    expect(row).toMatchObject({ concept: null, unitLabel: null });
    expect(Number(row.total)).toBe(30);
  });

  it('relaciona columnas, guarda el programa de origen y crea los saldos de las pendientes', async () => {
    const owner = await registerVerifiedUser(app, 'legacybal');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const ana = await createCustomer(app, owner.accessToken, {
      firstName: 'Ana',
      lastName: 'Ruiz',
      email: 'ana@legacybal.local',
    });
    const { contractId } = await signedContractFor(app, owner.accessToken, { id: ana });

    // Cabeceras que no casan con ningún alias: se relacionan a mano.
    const header = 'Mail del cliente,Ref doc,Emitida el,Bruto,Ya pagado,Situación';
    const csv = [
      header,
      'ana@legacybal.local,SM-100,10/01/2024,"121,00","121,00",pagada',
      'ana@legacybal.local,SM-101,10/02/2024,"121,00","21,00",pendiente',
      'ana@legacybal.local,SM-102,10/03/2024,"60,50",,pendiente',
      'ana@legacybal.local,SM-103,10/04/2024,"60,50",,anulada',
    ].join('\n');
    const columnMap = {
      'Mail del cliente': 'customerEmail',
      'Ref doc': 'number',
      'Emitida el': 'issueDate',
      Bruto: 'total',
      'Ya pagado': 'amountPaid',
      Situación: 'status',
    };
    const bare = await http().post('/imports/legacy-invoices/preview').set(auth).send({ csv });
    expect(bare.status).toBe(201);
    expect(bare.body.mapping.missingRequired.length).toBeGreaterThan(0);
    const preview = await http()
      .post('/imports/legacy-invoices/preview')
      .set(auth)
      .send({ csv, columnMap, source: 'SpaceManager' });
    expect(preview.body.summary).toMatchObject({ valid: 4, invalid: 0 });
    expect(preview.body.mapping.missingRequired).toEqual([]);

    const commit = await http().post('/imports/legacy-invoices/commit').set(auth).send({
      csv,
      columnMap,
      source: 'SpaceManager',
      createBalances: true,
      onDuplicate: 'skip',
    });
    expect(commit.status).toBe(201);
    expect(commit.body.summary.created).toBe(4);
    expect(commit.body.balances).toMatchObject({ created: 2, linked: 0, failed: [], total: 160.5 });
    const batch = await admin.legacyInvoiceBatch.findUniqueOrThrow({
      where: { id: commit.body.batchId },
    });
    expect(batch.sourceSystem).toBe('SpaceManager');

    const balances = await admin.invoice.findMany({
      where: { tenantId: owner.tenantId, kind: 'legacy_balance' },
      orderBy: { legacyNumber: 'asc' },
    });
    expect(balances.map((b) => [b.legacyNumber, Number(b.total)])).toEqual([
      ['SM-101', 100],
      ['SM-102', 60.5],
    ]);
    expect(balances[0]).toMatchObject({
      legacySource: 'SpaceManager',
      dunningPaused: true,
      contractId,
      legacyImportId: commit.body.balances.importId,
    });
    const linkedRows = await admin.legacyInvoice.findMany({
      where: { tenantId: owner.tenantId, balanceInvoiceId: { not: null } },
    });
    expect(linkedRows.map((r) => r.number).sort()).toEqual(['SM-101', 'SM-102']);
    // Volver a pedirlo no crea nada más.
    const again = await http()
      .post(`/legacy-invoices/batches/${commit.body.batchId}/balances`)
      .set(auth)
      .expect(201);
    expect(again.body).toMatchObject({ created: 0, linked: 0 });

    // La relación se recuerda: el mismo fichero sin columnMap ya casa.
    const remembered = await http()
      .post('/imports/legacy-invoices/preview')
      .set(auth)
      .send({ csv: `${header}\nana@legacybal.local,SM-200,10/05/2024,10,10,pagada` });
    expect(remembered.body.mapping.savedApplied).toBe(true);
    expect(remembered.body.summary.valid).toBe(1);

    // Área de clientes: sin la anulada.
    const token = await portalToken(auth, ana);
    const portal = await http()
      .get('/portal/me/legacy-invoices')
      .set({ Authorization: `Bearer ${token}` })
      .expect(200);
    expect(portal.body.map((i: { number: string }) => i.number).sort()).toEqual([
      'SM-100',
      'SM-101',
      'SM-102',
    ]);

    // «Enviar por correo» un saldo: correo propio, no el de una factura.
    const sm101 = balances[0]!;
    await http().post(`/invoices/${sm101.id}/send`).set(auth).send({}).expect(200);
    const mail = await admin.communication.findFirstOrThrow({
      where: { tenantId: owner.tenantId, invoiceId: sm101.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(mail.subject).toBe('Recibo pendiente — factura SM-101 del sistema anterior');
    expect(mail.source).toBe('legacy_balance.sent');
    expect(mail.bodyText).toContain('No es una factura nueva');

    // Lo cobrado de un saldo suma al cobrado, no a lo facturado.
    await http()
      .post(`/invoices/${sm101.id}/mark-paid`)
      .set(auth)
      .send({ amount: 100, methodType: 'cash' })
      .expect(200);
    const revenue = await http().get('/analytics/monthly-revenue?months=1').set(auth).expect(200);
    const month = revenue.body.points.find(
      (p: { yearMonth: string }) => p.yearMonth === madridYearMonth(),
    );
    expect(month.collected).toBeGreaterThanOrEqual(100);

    // Anular el otro saldo lo desenlaza de su factura del histórico.
    const sm102 = balances[1]!;
    await http()
      .post(`/invoices/${sm102.id}/cancel`)
      .set(auth)
      .send({ reason: 'Se pagó en el sistema anterior' })
      .expect(200);
    const row102 = await admin.legacyInvoice.findFirstOrThrow({
      where: { tenantId: owner.tenantId, number: 'SM-102' },
    });
    expect(row102.balanceInvoiceId).toBeNull();
  });

  it('exige sesión y permiso', async () => {
    await http().get('/legacy-invoices/batches').expect(401);
    await http().post('/imports/legacy-invoices/preview').send({ csv: 'a' }).expect(401);
  });
});
