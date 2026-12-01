import { PrismaClient } from '@storageos/database';
import ExcelJS from 'exceljs';
import request from 'supertest';

import { OwnerStatementDocumentsService } from '../src/modules/owners/owner-statement-documents.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** Lee el cuerpo binario de una respuesta de supertest. */
const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/**
 * Plan Administrador v2: la liquidación en PDF y Excel (también desde el
 * enlace del correo) y la factura de honorarios del negocio al propietario.
 */
describe('Liquidaciones al propietario v2 (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    // Puppeteer no corre bajo ts-jest: el render del PDF se sustituye (la
    // plantilla tiene su prueba unitaria).
    jest
      .spyOn(app.get(OwnerStatementDocumentsService), 'pdf')
      .mockImplementation(async (_t, s) => Buffer.from(`%PDF-1.4 ${s.ownerName}`));
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  it('PDF, Excel, enlace del correo y factura de honorarios', async () => {
    const user = await registerVerifiedUser(app, 'ownstmt2');
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    const http = () => request(app.getHttpServer());
    await ensureDefaultSeries(app, user.accessToken);
    await setTenantFeatureOverride(user.slug, 'multi_owner', true);
    const { facilityId, unitIds } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    const ownerEmail = `propietario2-${Date.now()}@example.com`;
    const owner = await http()
      .post('/owners')
      .set(auth)
      .send({
        legalName: 'Inversiones Pérez SL',
        taxId: 'B12345674',
        email: ownerEmail,
        address: 'C/ Mayor 1',
        city: 'Valencia',
        postalCode: '46001',
        feeType: 'percentage',
        feeValue: 8,
      })
      .expect(201);
    const ownerId = owner.body.id as string;
    await http().patch(`/facilities/${facilityId}`).set(auth).send({ ownerId }).expect(200);
    const customerId = await createCustomer(app, user.accessToken);
    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: '2026-01-01',
        priceMonthly: 100,
        depositAmount: 0,
      })
      .expect(201);
    const draft = await http()
      .post('/invoices')
      .set(auth)
      .send({
        customerId,
        contractId: contract.body.id,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    await http().post(`/invoices/${draft.body.id}/issue`).set(auth).expect(200);
    await http()
      .post(`/invoices/${draft.body.id}/mark-paid`)
      .set(auth)
      .send({ amount: 121, methodType: 'cash' })
      .expect(200);

    const period = { from: '2026-01-01', to: '2099-12-31' };
    const base = `/owners/${ownerId}/statements`;

    // Vista previa en Excel, sin guardar.
    const previewXlsx = await http()
      .get(`${base}/preview/xlsx`)
      .query(period)
      .set(auth)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(previewXlsx.headers['content-type']).toContain('spreadsheetml');
    const wbPreview = new ExcelJS.Workbook();
    await wbPreview.xlsx.load(previewXlsx.body as Buffer);
    expect(wbPreview.worksheets.map((w) => w.name)).toEqual(['Liquidación', 'Cobros', 'Gastos']);
    expect(wbPreview.getWorksheet('Cobros')?.rowCount).toBe(2);

    // Se guarda y se envía: el correo lleva el enlace firmado al PDF.
    const saved = await http()
      .post(base)
      .set(auth)
      .send({ ...period, send: true })
      .expect(201);
    const statementId = saved.body.id as string;
    expect(saved.body.feeInvoice).toBeNull();
    const mail = await waitForEmail(ownerEmail, { subjectIncludes: 'Liquidación' });
    const link = /https?:\/\/[^\s"]+\/v1\/public\/owner-statements\/[^\s"/]+\/pdf/.exec(mail.Text);
    expect(link).not.toBeNull();
    const publicPath = new URL(link![0]).pathname;
    const fromMail = await http().get(publicPath).buffer(true).parse(binary).expect(200);
    expect(fromMail.headers['content-type']).toContain('application/pdf');
    expect((fromMail.body as Buffer).toString()).toContain('Inversiones Pérez SL');
    // Un enlace manipulado no sirve.
    await http()
      .get(publicPath.replace(/\.[^./]+\/pdf$/, '.firmafalsa/pdf'))
      .expect(404);

    // Guardada: PDF y Excel con sesión.
    const pdf = await http().get(`${base}/${statementId}/pdf`).set(auth).expect(200);
    expect(pdf.headers['content-disposition']).toContain('liquidacion-inversiones-perez-sl');
    const xlsx = await http()
      .get(`${base}/${statementId}/xlsx`)
      .set(auth)
      .buffer(true)
      .parse(binary)
      .expect(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as Buffer);
    const summary = wb.getWorksheet('Liquidación');
    const values =
      summary
        ?.getSheetValues()
        .flat()
        .filter((v) => v != null) ?? [];
    expect(values).toContain('A transferir');
    expect(values).toContain(109.29);
    // Una liquidación de otro propietario no se descarga por este.
    await http()
      .get(`/owners/00000000-0000-7000-8000-000000000000/statements/${statementId}/pdf`)
      .set(auth)
      .expect(404);

    // Factura de honorarios: del negocio, al propietario como cliente, cobrada.
    const withInvoice = await http()
      .post(`${base}/${statementId}/fee-invoice`)
      .set(auth)
      .send({ notify: true })
      .expect(201);
    expect(withInvoice.body.feeInvoice).toMatchObject({
      invoiceNumber: expect.any(String),
      total: 11.71,
      status: 'paid',
    });
    const invoiceId = withInvoice.body.feeInvoice.id as string;
    const invoice = await http().get(`/invoices/${invoiceId}`).set(auth).expect(200);
    expect(invoice.body).toMatchObject({ ownerId: null, invoiceType: 'F1', total: 11.71 });
    expect(invoice.body.items[0]).toMatchObject({ unitPrice: 9.68, taxRate: 21 });
    const ownerCustomer = await admin.customer.findFirstOrThrow({ where: { ownerId } });
    expect(ownerCustomer).toMatchObject({
      customerType: 'business',
      companyName: 'Inversiones Pérez SL',
      documentNumber: 'B12345674',
      documentType: 'cif',
    });
    expect(invoice.body.customerId).toBe(ownerCustomer.id);
    const feeMail = await waitForEmail(ownerEmail, { subjectIncludes: 'Factura de honorarios' });
    expect(feeMail.Text).toContain(`/v1/public/invoices/${invoiceId}.`);

    // Una sola por liquidación.
    const again = await http()
      .post(`${base}/${statementId}/fee-invoice`)
      .set(auth)
      .send({})
      .expect(409);
    expect(again.body.code).toBe('fee_invoice_exists');

    // El propietario no sale como inquilino.
    const customers = await http().get('/customers').set(auth).expect(200);
    expect(customers.body.map((c: { id: string }) => c.id)).not.toContain(ownerCustomer.id);

    // La liquidación lleva su factura; recalcularla con otros honorarios no se
    // puede mientras la factura siga viva.
    const list = await http().get(base).set(auth).expect(200);
    expect(list.body[0].feeInvoice.id).toBe(invoiceId);
    await http().patch(`/owners/${ownerId}`).set(auth).send({ feeValue: 10 }).expect(200);
    const blocked = await http()
      .post(base)
      .set(auth)
      .send({ ...period, send: false })
      .expect(409);
    expect(blocked.body.code).toBe('statement_fee_invoiced');
    // Anulada la factura, sí (y se puede emitir otra).
    await admin.invoice.update({ where: { id: invoiceId }, data: { status: 'cancelled' } });
    await http()
      .post(base)
      .set(auth)
      .send({ ...period, send: false })
      .expect(201);
    const second = await http()
      .post(`${base}/${statementId}/fee-invoice`)
      .set(auth)
      .send({ notify: false })
      .expect(201);
    expect(second.body.feeInvoice.id).not.toBe(invoiceId);
    expect(second.body.feeInvoice.total).toBe(14.64);
    expect(await admin.customer.count({ where: { ownerId } })).toBe(1);

    // Sin honorarios no hay factura.
    const free = await http()
      .post('/owners')
      .set(auth)
      .send({ legalName: 'Sin cuota', taxId: '12345678Z', feeType: 'fixed', feeValue: 0 })
      .expect(201);
    const freeStatement = await http()
      .post(`/owners/${free.body.id}/statements`)
      .set(auth)
      .send({ ...period, send: false })
      .expect(201);
    const noFee = await http()
      .post(`/owners/${free.body.id}/statements/${freeStatement.body.id}/fee-invoice`)
      .set(auth)
      .send({})
      .expect(400);
    expect(noFee.body.code).toBe('no_fee');
  });
});
