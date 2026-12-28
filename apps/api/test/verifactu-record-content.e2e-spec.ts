import request from 'supertest';

import { VerifactuService } from '../src/modules/billing/verifactu.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import {
  createDraftInvoice,
  ensureDefaultSeries,
  quiesceVerifactuQueue,
  recordsOf,
  setAeatStatus,
  waitForAeatStatus,
} from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridYearMonthParts } from './helpers/madrid-date';
import { cleanupTestTenants, enableVerifactu } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Lo que dice cada registro de Veri*Factu: destinatario, descripción de la
 * operación y, al subsanar, los mismos datos del cliente que la factura.
 * La AEAT es la simulada (`AEAT_MODE=stub`).
 */
describe('Veri*Factu: contenido de los registros (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await quiesceVerifactuQueue(app);
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());

  async function setup(prefix: string) {
    const owner = await registerVerifiedUser(app, prefix);
    await enableVerifactu(owner.slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    return { owner, auth, token: owner.accessToken };
  }

  async function issueF1(token: string, customerId: string): Promise<string> {
    const id = await createDraftInvoice(app, token, customerId, { unitPrice: 50 });
    await http().post(`/invoices/${id}/issue`).set('Authorization', `Bearer ${token}`).expect(200);
    expect(await waitForAeatStatus(app, token, id)).toBe('accepted');
    return id;
  }

  it('simplificada (F2) y su rectificativa (R5): sin destinatario; la descripción sale de las líneas', async () => {
    const { auth, token } = await setup('vfcontf2');
    // Un cliente con NIF válido y otro sin él: el registro va igual.
    for (const documentNumber of ['no-valido', '12345678Z']) {
      const customerId = await createCustomer(app, token, { documentNumber });
      const draft = await http()
        .post('/invoices')
        .set(auth)
        .send({
          invoiceType: 'F2',
          customerId,
          simplifiedJustification: 'other',
          notes: 'Nota interna del mostrador',
          items: [
            { description: 'Candado de seguridad', quantity: 1, unitPrice: 10, taxRate: 21 },
            { description: 'Caja  grande', quantity: 2, unitPrice: 3, taxRate: 21 },
            { description: 'Caja grande', quantity: 1, unitPrice: 3, taxRate: 21 },
          ],
        })
        .expect(201);
      const id = draft.body.id as string;
      await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
      const [f2] = await recordsOf(app, id);
      expect(f2!.xml).not.toContain('Destinatarios>');
      expect(f2!.xml).not.toContain('IDOtro');
      expect(f2!.xml).toContain('<sum1:FacturaSinIdentifDestinatarioArt61d>S<');
      expect(f2!.xml).toContain(
        '<sum1:DescripcionOperacion>Candado de seguridad; Caja grande</sum1:DescripcionOperacion>',
      );

      // Anularla genera su R5, también con envío real (se queda en el
      // certificado, que es la comprobación siguiente a la del cliente).
      const rect = await http()
        .post(`/invoices/${id}/rectify`)
        .set(auth)
        .send({
          rectificationType: 'R5',
          reason: 'Devolución del candado',
          items: [
            { description: 'Candado de seguridad', quantity: 1, unitPrice: -10, taxRate: 21 },
          ],
        })
        .expect(201);
      const r5 = rect.body.id as string;
      const real = jest.spyOn(VerifactuService.prototype, 'realMode', 'get').mockReturnValue(true);
      await admin.tenant.updateMany({
        where: { invoices: { some: { id } } },
        data: { taxId: 'B12345674' },
      });
      const res = await http().post(`/invoices/${r5}/issue`).set(auth).expect(400);
      expect(res.body.code).toBe('aeat_certificate_required');
      real.mockRestore();
      await http().post(`/invoices/${r5}/issue`).set(auth).expect(200);
      const [record] = await recordsOf(app, r5);
      expect(record!.xml).toContain('<sum1:TipoFactura>R5</sum1:TipoFactura>');
      expect(record!.xml).not.toContain('Destinatarios>');
      expect(record!.xml).toContain('<sum1:FacturaSinIdentifDestinatarioArt61d>S<');
    }
  });

  it('al subsanar, la factura y el libro quedan con los datos que lleva el registro nuevo', async () => {
    const { auth, token } = await setup('vfcontsub');
    const customerId = await createCustomer(app, token, {
      firstName: 'Ana',
      lastName: 'Garcia',
      documentNumber: '11111111A',
    });
    const id = await issueF1(token, customerId);
    const [before] = await recordsOf(app, id);
    const issued = await admin.invoice.findUniqueOrThrow({ where: { id } });
    await setAeatStatus(app, id, 'rejected', '[1105] NIF no identificado');
    await http()
      .patch(`/customers/${customerId}`)
      .set(auth)
      .send({ documentNumber: '12345678Z', lastName: 'García López' })
      .expect(200);

    await http().post(`/billing/invoices/${id}/resend-aeat`).set(auth).send({}).expect(202);

    const [original, fix] = await recordsOf(app, id);
    // El registro ya generado no cambia y el nuevo sigue la cadena.
    expect(original!.xml).toBe(before!.xml);
    expect(original!.hash).toBe(before!.hash);
    expect(fix!.previousHash).toBe(before!.hash);
    expect(fix!.xml).toContain('<sum1:NombreRazon>Ana García López</sum1:NombreRazon>');
    expect(fix!.xml).toContain('<sum1:NIF>12345678Z</sum1:NIF>');

    const invoice = await admin.invoice.findUniqueOrThrow({ where: { id } });
    expect(invoice).toMatchObject({
      customerNameSnapshot: 'Ana García López',
      customerTaxIdSnapshot: '12345678Z',
      recipientSnapshot: { lastName: 'García López', documentNumber: '12345678Z' },
      // Lo demás de la factura, igual.
      hash: issued.hash,
      invoiceNumber: issued.invoiceNumber,
      issuerSnapshot: issued.issuerSnapshot,
    });
    const year = madridYearMonthParts().year;
    const book = await http()
      .get(`/fiscal/vat-book?from=${year}-01-01&to=${year}-12-31`)
      .set(auth)
      .expect(200);
    expect(JSON.stringify(book.body.rows)).toContain('12345678Z');
    expect(JSON.stringify(book.body.rows)).not.toContain('11111111A');
  });

  it('subsanar la factura de un cliente anonimizado usa los datos congelados', async () => {
    const { auth, token } = await setup('vfcontanon');
    const customerId = await createCustomer(app, token, {
      firstName: 'Luis',
      lastName: 'Pérez',
      documentNumber: '12345678Z',
    });
    const id = await issueF1(token, customerId);
    await setAeatStatus(app, id, 'accepted_with_warnings', '[2001] NIF no censado');
    await admin.customer.update({
      where: { id: customerId },
      data: { firstName: '*** ANONIMIZADO ***', lastName: '', documentNumber: null },
    });
    await http().post(`/billing/invoices/${id}/resend-aeat`).set(auth).send({}).expect(202);
    const fix = (await recordsOf(app, id))[1];
    expect(fix!.xml).toContain('<sum1:NombreRazon>Luis Pérez</sum1:NombreRazon>');
    expect(fix!.xml).toContain('<sum1:NIF>12345678Z</sum1:NIF>');
    const invoice = await admin.invoice.findUniqueOrThrow({ where: { id } });
    expect(invoice.customerNameSnapshot).toBe('Luis Pérez');
    expect(invoice.customerTaxIdSnapshot).toBe('12345678Z');
  });

  it('con envío real, no se subsana una completa si el cliente sigue sin NIF válido', async () => {
    const { auth, token } = await setup('vfcontnif');
    const customerId = await createCustomer(app, token, { documentNumber: '12345678Z' });
    const id = await issueF1(token, customerId);
    await setAeatStatus(app, id, 'rejected', '[1105] NIF no identificado');
    await admin.customer.update({ where: { id: customerId }, data: { documentNumber: null } });
    jest.spyOn(VerifactuService.prototype, 'realMode', 'get').mockReturnValue(true);
    const res = await http()
      .post(`/billing/invoices/${id}/resend-aeat`)
      .set(auth)
      .send({})
      .expect(400);
    expect(res.body.code).toBe('customer_tax_id_required');
    // Nada a medias: ni registro nuevo ni datos borrados de la factura.
    expect(await recordsOf(app, id)).toHaveLength(1);
    const invoice = await admin.invoice.findUniqueOrThrow({ where: { id } });
    expect(invoice.customerTaxIdSnapshot).toBe('12345678Z');
  });
});
