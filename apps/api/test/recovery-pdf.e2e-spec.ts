import { createHash } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import request from 'supertest';

import {
  buildInvoiceDownloadToken,
  invoiceDownloadKey,
} from '../src/common/invoice-download-token';
import { InvoicePdfService, invoicePdfKey } from '../src/modules/billing/invoice-pdf.service';
import { InvoicingModeService } from '../src/modules/billing/invoicing-mode.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { FilesService } from '../src/modules/files/files.service';
import { PortalInvoiceExportService } from '../src/modules/portal/portal-invoice-export.service';
import { PortalService } from '../src/modules/portal/portal.service';
import { linkInvoicePdf, type LinkInvoicePdfInput } from '../src/scripts/link-invoice-pdf';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ORIGINAL = Buffer.from('%PDF-1.4\n% original de la factura\n%%EOF\n');
const SHA = createHash('sha256').update(ORIGINAL).digest('hex');
const VARS = ['RECOVERY_READ_ONLY', 'RECOVERY_WORKER_MODE'] as const;

/**
 * En recuperación una lectura no genera ni sobrescribe PDF, y rehacer uno
 * conserva el anterior. `link-invoice-pdf` vuelve a vincular el que ya existe.
 */
describe('Recuperación: PDF de facturas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let files: FilesService;
  let auth: { Authorization: string };
  let tenantId: string;
  let customerId: string;
  const http = () => request(app.getHttpServer());

  const clear = () => VARS.forEach((v) => delete process.env[v]);

  beforeAll(async () => {
    clear();
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    files = app.get(FilesService);
    const owner = await registerVerifiedUser(app, 'rcpdf');
    auth = { Authorization: `Bearer ${owner.accessToken}` };
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    customerId = await createCustomer(app, owner.accessToken, {
      email: `rcpdf-${Date.now()}@e2e.local`,
    });
    await ensureDefaultSeries(app, owner.accessToken);
  });

  afterEach(clear);

  afterAll(async () => {
    clear();
    await app.close();
    await cleanupTestTenants();
  });

  async function issue(): Promise<{ id: string; number: string; key: string }> {
    const inv = await http()
      .post('/invoices')
      .set(auth)
      .send({
        customerId,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    const res = await http().post(`/invoices/${inv.body.id}/issue`).set(auth).send({}).expect(200);
    const id = inv.body.id as string;
    const number = res.body.invoiceNumber as string;
    return { id, number, key: invoicePdfKey(tenantId, id, number) };
  }

  /** Factura emitida con su PDF en el almacén y `pdf_url` a NULL. */
  async function unlinked() {
    const inv = await issue();
    await files.putObject({
      bucket: 'invoices',
      key: inv.key,
      body: ORIGINAL,
      contentType: 'application/pdf',
    });
    return inv;
  }

  const row = (id: string) => admin.invoice.findUniqueOrThrow({ where: { id } });
  const object = (key: string) => files.getObject({ bucket: 'invoices', key });
  const previous = async (id: string) =>
    (await files.sizeByPrefix('invoices', `${tenantId}/invoices-previos/${id}`)).objects;

  function publicPdf(id: string) {
    const master = app.get(ConfigService).get('MASTER_ENCRYPTION_KEY') as string;
    const token = buildInvoiceDownloadToken(invoiceDownloadKey(master), tenantId, id);
    return http().get(`/public/invoices/${token}/pdf`);
  }

  describe.each(VARS)('con %s=true', (variable) => {
    it('ningún GET de PDF cambia el objeto ni la fila', async () => {
      const inv = await unlinked();
      const before = await row(inv.id);
      process.env[variable] = 'true';

      const res = await publicPdf(inv.id);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('pdf_not_available');
      await expect(
        app.get(PortalService).getMyInvoicePdf(tenantId, customerId, inv.id),
      ).rejects.toMatchObject({ response: { code: 'pdf_not_available' } });
      await expect(
        app
          .get(PortalInvoiceExportService)
          .annual(tenantId, customerId, before.issueDate!.getUTCFullYear()),
      ).rejects.toMatchObject({ response: { code: 'recovery_blocked' } });

      expect((await object(inv.key)).equals(ORIGINAL)).toBe(true);
      expect(await row(inv.id)).toEqual(before);
    });

    it('generar (panel o worker) no pisa un PDF guardado sin vincular', async () => {
      const inv = await unlinked();
      process.env[variable] = 'true';
      const pdf = app.get(InvoicePdfService);
      for (const run of [
        () => pdf.generate(tenantId, inv.id),
        () => pdf.ensure(tenantId, inv.id),
      ]) {
        await expect(run()).rejects.toMatchObject({ response: { code: 'invoice_pdf_unlinked' } });
      }
      expect((await object(inv.key)).equals(ORIGINAL)).toBe(true);
      expect((await row(inv.id)).pdfUrl).toBeNull();
    });

    it('la consulta del modo de emisión no aplica el cambio programado', async () => {
      await admin.tenant.update({
        where: { id: tenantId },
        data: { invoicingModePending: 'app', invoicingModePendingFrom: new Date('2026-01-01') },
      });
      process.env[variable] = 'true';
      await app.get(InvoicingModeService).get(tenantId);
      const t = await admin.tenant.findUniqueOrThrow({ where: { id: tenantId } });
      expect(t.invoicingModePending).toBe('app');
      await admin.tenant.update({
        where: { id: tenantId },
        data: { invoicingModePending: null, invoicingModePendingFrom: null },
      });
    });
  });

  it('en recuperación se generan los PDF nuevos y rehacer uno conserva el anterior', async () => {
    const inv = await issue();
    process.env.RECOVERY_WORKER_MODE = 'true';
    const pdf = app.get(InvoicePdfService);
    await pdf.ensure(tenantId, inv.id);
    expect((await row(inv.id)).pdfUrl).toBe(files.buildPublicUrl('invoices', inv.key));
    expect(await previous(inv.id)).toBe(0);
    await http()
      .post(`/invoices/${inv.id}/mark-paid`)
      .set(auth)
      .send({ amount: 121, methodType: 'cash' })
      .expect(200);
    await pdf.generate(tenantId, inv.id);
    expect(await previous(inv.id)).toBe(1);
  });

  it('si no se puede conservar el anterior, no se sobrescribe', async () => {
    const inv = await unlinked();
    await admin.invoice.update({
      where: { id: inv.id },
      data: { pdfUrl: files.buildPublicUrl('invoices', inv.key) },
    });
    process.env.RECOVERY_WORKER_MODE = 'true';
    const copy = jest.spyOn(files, 'copyObject').mockRejectedValueOnce(new Error('sin espacio'));
    await expect(app.get(InvoicePdfService).generate(tenantId, inv.id)).rejects.toThrow(
      'sin espacio',
    );
    copy.mockRestore();
    expect((await object(inv.key)).equals(ORIGINAL)).toBe(true);
  });

  describe('link-invoice-pdf', () => {
    const run = (input: LinkInvoicePdfInput, apply = true) =>
      linkInvoicePdf(
        {
          prisma: admin,
          files,
          readObject: async (key) =>
            (await files.objectExists('invoices', key))
              ? { body: await object(key), lastModified: new Date() }
              : null,
        },
        input,
        apply,
      );

    it('vincula sin cambiar nada más y la descarga devuelve el original', async () => {
      const inv = await unlinked();
      const before = await row(inv.id);
      const input = { tenantId, invoiceId: inv.id, invoiceNumber: inv.number, sha256: SHA };

      expect(await run(input, false)).toMatchObject({ ok: true, outcome: 'would_link' });
      expect(await row(inv.id)).toEqual(before);

      expect(await run(input)).toMatchObject({ ok: true, outcome: 'linked' });
      const url = files.buildPublicUrl('invoices', inv.key);
      const after = await row(inv.id);
      expect(after).toEqual({ ...before, pdfUrl: url });

      expect(await run(input)).toMatchObject({ ok: true, outcome: 'already_linked' });
      expect(await row(inv.id)).toEqual(after);

      process.env.RECOVERY_WORKER_MODE = 'true';
      const res = await publicPdf(inv.id).expect(302);
      const file = await fetch(res.headers.location as string);
      expect(Buffer.from(await file.arrayBuffer()).equals(ORIGINAL)).toBe(true);
    });

    it('rechaza cualquier diferencia sin escribir', async () => {
      const inv = await unlinked();
      const input = { tenantId, invoiceId: inv.id, invoiceNumber: inv.number, sha256: SHA };
      const without = await issue();
      const broken = await unlinked();
      const bad = Buffer.from('esto no es un PDF');
      await files.putObject({
        bucket: 'invoices',
        key: broken.key,
        body: bad,
        contentType: 'application/pdf',
      });
      const cases: [LinkInvoicePdfInput, string][] = [
        [{ ...input, tenantId: customerId }, 'no existe en ese negocio'],
        [{ ...input, invoiceNumber: 'OTRA-1' }, 'número'],
        [{ ...input, sha256: '0'.repeat(64) }, 'SHA256'],
        [{ ...input, invoiceId: without.id, invoiceNumber: without.number }, 'almacén'],
        [
          {
            ...input,
            invoiceId: broken.id,
            invoiceNumber: broken.number,
            sha256: createHash('sha256').update(bad).digest('hex'),
          },
          'no es un PDF',
        ],
      ];
      for (const [bad, reason] of cases) {
        expect(await run(bad)).toEqual({ ok: false, reason: expect.stringContaining(reason) });
      }
      for (const i of [inv, without, broken]) expect((await row(i.id)).pdfUrl).toBeNull();

      await admin.invoice.update({ where: { id: inv.id }, data: { pdfUrl: 'https://otra/x.pdf' } });
      expect(await run(input)).toMatchObject({ ok: false });
      expect((await row(inv.id)).pdfUrl).toBe('https://otra/x.pdf');
      await admin.invoice.update({ where: { id: inv.id }, data: { pdfUrl: null } });
    });

    it('un PDF anterior a la retirada del QR simulado exige revisión', async () => {
      const inv = await unlinked();
      const input = { tenantId, invoiceId: inv.id, invoiceNumber: inv.number, sha256: SHA };
      const old = (i: LinkInvoicePdfInput) =>
        linkInvoicePdf(
          {
            prisma: admin,
            files,
            readObject: () =>
              Promise.resolve({ body: ORIGINAL, lastModified: new Date('2020-01-01') }),
          },
          i,
          false,
        );
      expect(await old(input)).toMatchObject({ ok: false });
      expect(await old({ ...input, reviewedWithoutQr: true })).toMatchObject({ ok: true });
    });
  });
});
