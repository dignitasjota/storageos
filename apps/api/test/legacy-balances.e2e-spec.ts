import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { InvoicePdfService } from '../src/modules/billing/invoice-pdf.service';
import { DunningService } from '../src/modules/dunning/dunning.service';
import { SepaAutomationService } from '../src/modules/sepa/sepa-automation.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridToday } from './helpers/madrid-date';
import { futureCollectionDate } from './helpers/platform-sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const CREDITOR_IBAN = 'ES9121000418450200051332';
const DEBTOR_IBAN = 'ES7921000813610123456789';

interface InvoiceRow {
  id: string;
  invoiceNumber: string;
  kind: string;
  status: string;
  total: number;
  amountPending: number;
  dunningPaused: boolean;
  customerId: string | null;
  contractId: string | null;
  legacy: { number: string | null; issueDate: string | null; source: string | null } | null;
}

describe('Saldos pendientes del sistema anterior (e2e)', () => {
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

  it('importa deudas y saldos a favor, los cobra como deuda y los deja fuera de la facturación', async () => {
    const owner = await registerVerifiedUser(app, 'saldosa');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const http = () => request(app.getHttpServer());
    await ensureDefaultSeries(app, owner.accessToken);

    const ana = await createCustomer(app, owner.accessToken, { email: 'ana@saldos.local' });
    const anaContract = await signedContractFor(app, owner.accessToken, { id: ana });
    await createCustomer(app, owner.accessToken, {
      email: 'luis@saldos.local',
      documentNumber: '12345678Z',
    });

    const csv = [
      'Email,DNI,Nº factura,Fecha factura,Vencimiento,Concepto,Importe pendiente,Tipo',
      'ana@saldos.local,,F-2024-0001,01/10/2024,15/10/2024,Alquiler octubre,"60,50",',
      'ana@saldos.local,,F-2024-0002,01/11/2024,15/11/2024,Alquiler noviembre,30,deuda',
      ',12345678Z,,,,,"1.000,00",',
      'ana@saldos.local,,,,,,-20,',
      'nadie@saldos.local,,F-2024-0003,,,,10,',
      'ana@saldos.local,,F-2024-0001,,,,5,',
      'ana@saldos.local,,F-2024-0004,,,,abc,',
    ].join('\n');

    const preview = await http().post('/imports/legacy-balances/preview').set(auth).send({ csv });
    expect(preview.status).toBe(201);
    // 4 válidas (3 deudas y el saldo a favor) y 3 con error (inquilino, número repetido, importe).
    expect(preview.body.summary).toEqual({ total: 7, valid: 4, invalid: 3, duplicates: 0 });

    const commit = await http()
      .post('/imports/legacy-balances/commit')
      .set(auth)
      .send({ csv, source: 'SpaceManager' });
    expect(commit.status).toBe(201);
    expect(commit.body.summary.created).toBe(4);
    const importId = commit.body.importId as string;
    expect(importId).toBeTruthy();

    // El saldo a favor va al contrato (descuenta la siguiente factura).
    const contract = await admin.contract.findUniqueOrThrow({
      where: { id: anaContract.contractId },
    });
    expect(Number(contract.creditBalance)).toBe(20);

    // En Facturas, con su filtro: documentos «saldo anterior», vencidos y sin recordatorios.
    const list = await http().get('/invoices').set(auth).query({ type: 'legacy' }).expect(200);
    const rows = (Array.isArray(list.body) ? list.body : list.body.items) as InvoiceRow[];
    expect(rows).toHaveLength(3);
    const f1 = rows.find((r) => r.legacy?.number === 'F-2024-0001')!;
    const f2 = rows.find((r) => r.legacy?.number === 'F-2024-0002')!;
    const luis = rows.find((r) => r.legacy?.number === null)!;
    expect(f1).toMatchObject({
      kind: 'legacy_balance',
      invoiceNumber: 'SA-F-2024-0001',
      status: 'overdue',
      total: 60.5,
      dunningPaused: true,
      contractId: anaContract.contractId,
      legacy: { number: 'F-2024-0001', issueDate: '2024-10-01', source: 'SpaceManager' },
    });
    expect(luis.total).toBe(1000);
    expect(luis.contractId).toBeNull();

    // Es deuda: sale en Deudores.
    const arrears = await http().get('/arrears').set(auth).expect(200);
    expect(arrears.body.totalAmount).toBe(1090.5);

    // No es una factura nuestra: ni se emite, ni se rectifica, ni lleva recargo, ni se anula por error.
    const issue = await http().post(`/invoices/${f1.id}/issue`).set(auth);
    expect(issue.status).toBe(400);
    expect(issue.body.code).toBe('legacy_balance_not_issuable');
    const rectify = await http()
      .post(`/invoices/${f1.id}/rectify`)
      .set(auth)
      .send({
        rectificationType: 'R4',
        reason: 'Error',
        correctionMethod: 'by_differences',
        items: [{ description: 'x', quantity: 1, unitPrice: -10, taxRate: 21 }],
      });
    expect(rectify.status).toBe(400);
    expect(rectify.body.code).toBe('invoice_not_rectifiable');
    const lateFee = await http().post(`/invoices/${f1.id}/late-fee`).set(auth);
    expect(lateFee.status).toBe(400);
    expect(lateFee.body.code).toBe('invoice_not_chargeable');
    const voided = await http()
      .post(`/invoices/${f1.id}/void`)
      .set(auth)
      .send({ reason: 'Emitida por error' });
    expect(voided.status).toBe(400);
    expect(voided.body.code).toBe('not_an_invoice');

    // El escalado no los toca mientras estén pausados.
    const dunning = app.get(DunningService, { strict: false });
    await admin.invoice.update({ where: { id: f2.id }, data: { status: 'issued' } });
    await dunning.dailyTick();
    expect(await admin.dunningAction.count({ where: { invoiceId: { in: [f1.id, f2.id] } } })).toBe(
      0,
    );
    expect((await admin.invoice.findUniqueOrThrow({ where: { id: f2.id } })).status).toBe('issued');

    // Al activarlos a mano, se programan desde hoy (no desde el vencimiento original).
    await http().post(`/invoices/${f2.id}/reminders`).set(auth).send({ enabled: true }).expect(200);
    let actions: { scheduledFor: Date; actionType: string }[] = [];
    for (let i = 0; i < 40 && actions.length === 0; i++) {
      actions = await admin.dunningAction.findMany({ where: { invoiceId: f2.id } });
      if (actions.length === 0) await new Promise((r) => setTimeout(r, 150));
    }
    expect(actions.length).toBeGreaterThan(0);
    const today = new Date(`${madridToday()}T00:00:00Z`);
    expect(actions.every((a) => a.scheduledFor >= today)).toBe(true);
    // Sin recargo por mora: no es una factura nuestra.
    expect(actions.some((a) => a.actionType === 'late_fee')).toBe(false);
    const f2Now = await admin.invoice.findUniqueOrThrow({ where: { id: f2.id } });
    expect(f2Now).toMatchObject({ status: 'overdue', dunningPaused: false });

    // Se cobra como cualquier deuda.
    await http()
      .post(`/invoices/${f1.id}/mark-paid`)
      .set(auth)
      .send({ amount: 60.5, methodType: 'cash' })
      .expect(200);
    const paid = await http().get(`/invoices/${f1.id}`).set(auth).expect(200);
    expect(paid.body.status).toBe('paid');

    // Fuera del libro de IVA y del 303, aunque se cobre hoy.
    const year = Number(madridToday().slice(0, 4));
    const book = await http()
      .get('/fiscal/vat-book')
      .set(auth)
      .query({ from: '2024-01-01', to: madridToday() })
      .expect(200);
    const bookNumbers = JSON.stringify(book.body);
    expect(bookNumbers).not.toContain('SA-F-2024');
    expect(bookNumbers).not.toContain('F-2024-0001');
    expect(year).toBeGreaterThan(2000);

    // Exportación para la asesoría: el cobro con el número original y su hoja aparte.
    const exp = await http()
      .get('/fiscal/accountant-export')
      .set(auth)
      .query({ from: madridToday(), to: madridToday() })
      .expect(200);
    expect(
      exp.body.invoices.some((r: { invoiceNumber: string }) => r.invoiceNumber.startsWith('SA-')),
    ).toBe(false);
    expect(exp.body.payments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ invoiceNumber: 'F-2024-0001 (sistema anterior)', amount: 60.5 }),
      ]),
    );
    const sheet = exp.body.legacyBalances as {
      legacyNumber: string | null;
      collected: number;
      pending: number;
      status: string;
    }[];
    expect(sheet).toHaveLength(3);
    expect(sheet.find((r) => r.legacyNumber === 'F-2024-0001')).toMatchObject({
      collected: 60.5,
      pending: 0,
      status: 'Cobrado',
    });

    // «Anular saldo»: siempre con motivo; sin cobros, queda anulado.
    const noReason = await http().post(`/invoices/${luis.id}/cancel`).set(auth).send({});
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('reason_required');
    const cancelled = await http()
      .post(`/invoices/${luis.id}/cancel`)
      .set(auth)
      .send({ reason: 'Lo pagó en efectivo al anterior gestor' })
      .expect(200);
    expect(cancelled.body.status).toBe('cancelled');

    // Volver a importar lo mismo: las facturas ya importadas salen repetidas.
    const again = await http().post('/imports/legacy-balances/preview').set(auth).send({ csv });
    expect(again.body.summary.duplicates).toBe(2);
  });

  it('domicilia un saldo con su número original y deshace la importación sin tocar lo cobrado', async () => {
    const owner = await registerVerifiedUser(app, 'saldosb');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const http = () => request(app.getHttpServer());
    await ensureDefaultSeries(app, owner.accessToken);

    const marta = await createCustomer(app, owner.accessToken, { email: 'marta@saldos.local' });
    const contract = await signedContractFor(app, owner.accessToken, { id: marta });
    await http()
      .put('/sepa/settings')
      .set(auth)
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: CREDITOR_IBAN,
        enabled: true,
      })
      .expect(200);
    await http()
      .post('/sepa/mandates')
      .set(auth)
      .send({ customerId: marta, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2025-01-15' })
      .expect(201);

    const csv = [
      'Email,Factura,Fecha,Importe,Tipo',
      'marta@saldos.local,SM-000777,2025-09-01,45,',
      'marta@saldos.local,SM-000778,2025-10-01,55,',
      'marta@saldos.local,,,15,a favor',
    ].join('\n');
    const commit = await http().post('/imports/legacy-balances/commit').set(auth).send({ csv });
    expect(commit.body.summary.created).toBe(3);
    const importId = commit.body.importId as string;

    const legacy = await admin.invoice.findMany({
      where: { legacyImportId: importId },
      orderBy: { legacyNumber: 'asc' },
    });
    expect(legacy).toHaveLength(2);
    const [a, b] = legacy as [(typeof legacy)[number], (typeof legacy)[number]];

    // En pausa no se domicilian: ni en la remesa manual (que dice cuáles y por
    // qué) ni en la automática.
    const previewPaused = await http().post('/sepa/remittances/preview').set(auth).expect(200);
    expect(previewPaused.body.eligible).toEqual([]);
    expect(previewPaused.body.paused).toEqual([
      expect.objectContaining({ invoiceId: a.id, customerId: marta, amount: 45 }),
      expect.objectContaining({ invoiceId: b.id, customerId: marta, amount: 55 }),
    ]);
    for (const invoiceIds of [undefined, [a.id]]) {
      const refused = await http()
        .post('/sepa/remittances')
        .set(auth)
        .send({ name: 'Pausados', collectionDate: futureCollectionDate(20), invoiceIds })
        .expect(400);
      expect(refused.body.code).toBe('no_eligible_invoices');
    }
    await admin.sepaSettings.update({
      where: { tenantId: owner.tenantId },
      data: { autoPrepare: true, autoPrepareDay: 1 },
    });
    await app.get(SepaAutomationService).autoPrepareAll();
    expect(await admin.sepaRemittance.count({ where: { tenantId: owner.tenantId } })).toBe(0);
    await admin.sepaSettings.update({
      where: { tenantId: owner.tenantId },
      data: { autoPrepare: false },
    });
    // Ni se le promete al inquilino el adeudo en su recibo.
    const hint = async () => {
      const sent = await http().post(`/invoices/${a.id}/send`).set(auth).send({});
      expect(sent.status).toBeLessThan(300);
      const mail = await admin.communication.findFirstOrThrow({
        where: { invoiceId: a.id, source: 'legacy_balance.sent' },
        orderBy: { createdAt: 'desc' },
      });
      return mail.bodyText;
    };
    expect(await hint()).not.toContain('por domiciliación en tu cuenta');
    // Chromium simulado: interesa el HTML del recibo en PDF.
    let html = '';
    const pdfService = app.get(InvoicePdfService);
    jest
      .spyOn(
        (pdfService as unknown as { pdfBrowser: { openPage: () => Promise<unknown> } }).pdfBrowser,
        'openPage',
      )
      .mockResolvedValue({
        page: {
          setContent: async (content: string) => {
            html = content;
          },
          pdf: async () => Buffer.from('%PDF-1.4\n%%EOF\n'),
        },
        release: async () => undefined,
      });
    await pdfService.ensure(owner.tenantId, a.id);
    expect(html).toContain('Recibo pendiente');
    expect(html).not.toContain('por domiciliación');
    // Y en «Cobros del mes» cuentan como cobro a mano.
    const byVia = async () =>
      (await http().get('/collections-month?month=2025-09').set(auth).expect(200)).body.expected;
    expect(await byVia()).toMatchObject({ manual: { amount: 45 }, remittance: { amount: 0 } });

    // Remesa SEPA de los activados: el concepto del adeudo es la factura original.
    await http().post(`/invoices/${a.id}/reminders`).set(auth).send({ enabled: true }).expect(200);
    expect(await hint()).toContain('por domiciliación en tu cuenta');
    // El recibo guardado decía otra cosa: se rehace.
    await pdfService.ensure(owner.tenantId, a.id);
    expect(html).toContain('por domiciliación en la cuenta');
    expect(await byVia()).toMatchObject({ manual: { amount: 0 }, remittance: { amount: 45 } });
    const mixed = await http().post('/sepa/remittances/preview').set(auth).expect(200);
    expect(mixed.body.eligible.map((e: { invoiceId: string }) => e.invoiceId)).toEqual([a.id]);
    expect(mixed.body.paused.map((e: { invoiceId: string }) => e.invoiceId)).toEqual([b.id]);
    const remittance = await http()
      .post('/sepa/remittances')
      .set(auth)
      .send({ name: 'Saldos', collectionDate: futureCollectionDate(20), invoiceIds: [a.id, b.id] });
    expect(remittance.status).toBe(201);
    expect(remittance.body.itemCount).toBe(1);
    expect(remittance.body.omitted).toEqual([
      expect.objectContaining({ invoiceId: b.id, reason: expect.stringContaining('pausada') }),
    ]);
    // Pausarlo después no lo saca de la remesa ya generada.
    await http().post(`/invoices/${a.id}/reminders`).set(auth).send({ enabled: false }).expect(200);
    expect(
      await admin.sepaRemittanceItem.count({ where: { invoiceId: a.id, status: 'pending' } }),
    ).toBe(1);
    const xml = await http()
      .get(`/sepa/remittances/${remittance.body.id}/xml`)
      .set(auth)
      .expect(200);
    expect(JSON.stringify(xml.body)).toContain('Factura SM-000777 (SpaceManager)');

    // Lista de importaciones.
    const imports = await http().get('/imports/legacy-balances').set(auth).expect(200);
    expect(imports.body[0]).toMatchObject({
      id: importId,
      debtsCount: 2,
      debtsTotal: 100,
      creditsCount: 1,
      creditsTotal: 15,
      remindersPaused: 2,
    });

    // Deshacer: el que va en la remesa se queda; el otro se borra; el saldo a favor se resta.
    const undo = await http()
      .post(`/imports/legacy-balances/${importId}/undo`)
      .set(auth)
      .expect(201);
    expect(undo.body).toEqual({ removed: 1, kept: 1, creditsReverted: 1, creditsKept: 0 });
    expect(await admin.invoice.count({ where: { id: b.id } })).toBe(0);
    expect(await admin.invoice.count({ where: { id: a.id } })).toBe(1);
    const c = await admin.contract.findUniqueOrThrow({ where: { id: contract.contractId } });
    expect(Number(c.creditBalance)).toBe(0);

    // Activar los recordatorios del lote entero.
    const enabled = await http()
      .post(`/imports/legacy-balances/${importId}/reminders`)
      .set(auth)
      .send({ enabled: true })
      .expect(201);
    expect(enabled.body.updated).toBe(1);

    await http().post('/imports/legacy-balances/preview').expect(401);
  });
});
