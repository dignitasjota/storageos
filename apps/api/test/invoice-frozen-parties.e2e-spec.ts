import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import request from 'supertest';

import { InvoicePdfService } from '../src/modules/billing/invoice-pdf.service';
import { InvoicesService } from '../src/modules/billing/invoices.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * El PDF de una factura emitida enseña siempre los datos con los que se emitió
 * (emisor y cliente), aunque después cambien las fichas y se vuelva a generar.
 */
describe('Datos congelados en el PDF de las facturas emitidas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let html = '';
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    // Chromium simulado: interesa el HTML que se le pasa.
    const service = app.get(InvoicePdfService) as unknown as {
      pdfBrowser: { openPage: () => Promise<unknown> };
    };
    jest.spyOn(service.pdfBrowser, 'openPage').mockResolvedValue({
      page: {
        setContent: async (content: string) => {
          html = content;
        },
        pdf: async () => Buffer.from('%PDF-1.4\n% factura de prueba\n%%EOF\n'),
      },
      release: async () => undefined,
    });
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function pdfOf(tenantId: string, invoiceId: string): Promise<string> {
    html = '';
    await app.get(InvoicePdfService).generate(tenantId, invoiceId);
    return html;
  }

  async function setup(slug: string) {
    const user = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    const { id: tenantId } = await admin.tenant.findUniqueOrThrow({
      where: { slug: user.slug },
      select: { id: true },
    });
    await ensureDefaultSeries(app, user.accessToken);
    await admin.tenant.update({
      where: { id: tenantId },
      data: {
        name: 'Trasteros Antiguos',
        taxId: 'B12345674',
        billingLegalName: 'Razón Antigua SL',
        billingAddress: 'Calle Vieja 1',
        billingPostalCode: '46001',
        billingCity: 'Valencia',
      },
    });
    const customerId = await createCustomer(app, user.accessToken);
    await admin.customer.update({
      where: { id: customerId },
      data: {
        customerType: 'individual',
        firstName: 'Ana',
        lastName: 'Antigua',
        documentType: 'DNI',
        documentNumber: '12345678Z',
        address: 'Calle del Cliente Antiguo 2',
        postalCode: '46002',
        city: 'Valencia',
      },
    });
    return { user, auth, tenantId, customerId };
  }

  async function changeEverything(tenantId: string, customerId: string) {
    await admin.tenant.update({
      where: { id: tenantId },
      data: {
        name: 'Trasteros Nuevos',
        billingLegalName: 'Razón Nueva SL',
        billingAddress: 'Avenida Nueva 99',
        billingCity: 'Madrid',
      },
    });
    await admin.customer.update({
      where: { id: customerId },
      data: {
        firstName: 'Bea',
        lastName: 'Nueva',
        documentNumber: '87654321X',
        address: 'Avenida del Cliente Nuevo 3',
        billToName: 'Empresa Posterior SL',
        billToTaxId: 'B12345674',
      },
    });
  }

  const OLD = [
    'Trasteros Antiguos',
    'Razón Antigua SL',
    'Calle Vieja 1',
    'Ana Antigua',
    '12345678Z',
    'Calle del Cliente Antiguo 2',
  ];
  const NEW = [
    'Trasteros Nuevos',
    'Razón Nueva SL',
    'Avenida Nueva 99',
    'Bea Nueva',
    '87654321X',
    'Avenida del Cliente Nuevo 3',
    'Empresa Posterior SL',
  ];
  function expectOld(content: string) {
    for (const text of OLD) expect(content).toContain(text);
    for (const text of NEW) expect(content).not.toContain(text);
  }

  it('factura y rectificativa conservan emisor y cliente tras cobrar y regenerar', async () => {
    const { auth, tenantId, customerId, user } = await setup('frozen');
    const id = await createDraftInvoice(app, user.accessToken, customerId);
    await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
    const rect = await http()
      .post(`/invoices/${id}/rectify`)
      .set(auth)
      .send({
        reason: 'Error en el precio',
        rectificationType: 'R4',
        items: [{ description: 'Ajuste', quantity: 1, unitPrice: -1, taxRate: 21 }],
      })
      .expect(201);
    await http().post(`/invoices/${rect.body.id}/issue`).set(auth).expect(200);
    expectOld(await pdfOf(tenantId, id));

    await changeEverything(tenantId, customerId);
    const issued = await admin.invoice.findUniqueOrThrow({ where: { id } });
    await http()
      .post(`/invoices/${id}/mark-paid`)
      .set(auth)
      .send({
        amount: Number(issued.total) - Number(issued.amountPaid),
        methodType: 'cash',
      })
      .expect(200);
    expectOld(await pdfOf(tenantId, id));
    expectOld(await pdfOf(tenantId, rect.body.id));
  });

  it('la factura de un propietario conserva sus datos', async () => {
    const { auth, tenantId, customerId, user } = await setup('frozenowner');
    await setTenantFeatureOverride(user.slug, 'multi_owner', true);
    const { facilityId, unitIds } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    const owner = await http()
      .post('/owners')
      .set(auth)
      .send({ legalName: 'Propietaria Antigua SL', taxId: 'B12345674', address: 'Plaza Vieja 4' })
      .expect(201);
    await http()
      .patch(`/facilities/${facilityId}`)
      .set(auth)
      .send({ ownerId: owner.body.id })
      .expect(200);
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

    await admin.owner.update({
      where: { id: owner.body.id },
      data: { legalName: 'Propietaria Nueva SL', address: 'Plaza Nueva 5' },
    });
    await admin.tenant.update({ where: { id: tenantId }, data: { name: 'Gestora Nueva' } });
    const content = await pdfOf(tenantId, draft.body.id);
    expect(content).toContain('Propietaria Antigua SL');
    expect(content).toContain('Plaza Vieja 4');
    expect(content).toContain('Gestionado por Trasteros Antiguos');
    expect(content).not.toContain('Nueva');
  });

  it('justificantes de fianza y saldos anteriores también quedan congelados', async () => {
    const { tenantId, customerId, user } = await setup('frozenkinds');
    const { facilityId } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 50,
    });
    const { contractId } = await signedContractFor(
      app,
      user.accessToken,
      { id: customerId },
      facilityId,
    );
    const row = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    const invoices = app.get(InvoicesService);
    const direct = await invoices.createDepositReceipt({
      tenantId,
      userId: null,
      customerId,
      contractId,
      contractNumber: row.contractNumber,
      amount: 50,
      dueDate: null,
      bundledWithInvoiceId: null,
    });
    const awaiting = await invoices.createDepositReceipt({
      tenantId,
      userId: null,
      customerId,
      contractId,
      contractNumber: `${row.contractNumber}-B`,
      amount: 30,
      dueDate: null,
      bundledWithInvoiceId: null,
      awaitingPayment: true,
    });
    await (
      invoices as unknown as {
        releasePendingReceipts: (tenantId: string, where: { id: string }) => Promise<void>;
      }
    ).releasePendingReceipts(tenantId, { id: awaiting.id });
    const legacy = await invoices.createLegacyBalance({
      tenantId,
      userId: null,
      customerId,
      contractId: null,
      facilityId: null,
      legacyNumber: 'F-100',
      legacyIssueDate: null,
      source: 'SpaceManager',
      amount: 25,
      dueDate: new Date('2026-01-31'),
      concept: 'Saldo anterior',
      importId: null,
    });

    await changeEverything(tenantId, customerId);
    for (const id of [direct.id, awaiting.id, legacy.id]) {
      expectOld(await pdfOf(tenantId, id));
    }
  });

  it('las facturas anteriores a la migración usan lo que ya había congelado', async () => {
    const { auth, tenantId, customerId, user } = await setup('frozenold');
    const id = await createDraftInvoice(app, user.accessToken, customerId);
    await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
    const noName = await createDraftInvoice(app, user.accessToken, customerId);
    await http().post(`/invoices/${noName}/issue`).set(auth).expect(200);
    await admin.$executeRaw`UPDATE invoices SET issuer_snapshot = NULL, recipient_snapshot = NULL
      WHERE id IN (${id}::uuid, ${noName}::uuid)`;
    await admin.invoice.update({
      where: { id: noName },
      data: {
        customerNameSnapshot: null,
        customerTaxIdSnapshot: null,
        customerAddressSnapshot: null,
      },
    });

    // El relleno de la migración: el emisor, con los datos de ese momento.
    const sql = readFileSync(
      join(
        __dirname,
        '../../../packages/database/prisma/migrations/20270701100000_invoice_frozen_parties/migration.sql',
      ),
      'utf8',
    );
    for (const statement of sql.split(';')) {
      const clean = statement.replace(/^\s*--.*$/gm, '').trim();
      if (clean.startsWith('UPDATE')) await admin.$executeRawUnsafe(clean);
    }

    await changeEverything(tenantId, customerId);
    // Con nombre, NIF y domicilio congelados de antes: esos.
    const content = await pdfOf(tenantId, id);
    for (const text of OLD) expect(content).toContain(text);
    for (const text of NEW) expect(content).not.toContain(text);
    // Sin nada congelado: los datos del momento de la migración.
    expectOld(await pdfOf(tenantId, noName));
  });
});
