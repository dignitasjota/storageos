import request from 'supertest';

import { lockFiscalClosures } from '../src/common/fiscal-closure';
import { todayInTimezone } from '../src/common/format';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { PrismaService } from '../src/modules/database/prisma.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { fakeHolded } from './helpers/fake-holded';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Último día del trimestre anterior al de hoy, y cuál es. */
function previousQuarter() {
  const [y, m] = madridToday().split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, Math.floor((m - 1) / 3) * 3, 0));
  return {
    lastDay: lastDay.toISOString().slice(0, 10),
    year: lastDay.getUTCFullYear(),
    quarter: Math.floor(lastDay.getUTCMonth() / 3) + 1,
  };
}

describe('Fecha de emisión de las facturas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let holded: Awaited<ReturnType<typeof fakeHolded>>;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    holded = await fakeHolded();
    process.env.HOLDED_API_BASE = holded.base;
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.HOLDED_API_BASE;
    holded.server.close();
    await cleanupTestTenants();
  });

  async function setup(suffix: string) {
    const o = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${o.accessToken}` };
    const seriesId = await ensureDefaultSeries(app, o.accessToken);
    const customerId = await createCustomer(app, o.accessToken);
    const { id: tenantId } = await admin.tenant.findUniqueOrThrow({
      where: { slug: o.slug },
      select: { id: true },
    });
    const body = (issueDate?: string) => ({
      customerId,
      items: [{ description: 'Cuota', quantity: 1, unitPrice: 100, taxRate: 21 }],
      ...(issueDate ? { issueDate } : {}),
    });
    const draft = async (issueDate?: string) => {
      const res = await http().post('/invoices').set(auth).send(body(issueDate)).expect(201);
      return res.body.id as string;
    };
    const issue = (id: string) => http().post(`/invoices/${id}/issue`).set(auth).send({});
    const close = (year: number, quarter: number) =>
      http().post('/fiscal/closures').set(auth).send({ year, quarter });
    return { ...o, auth, tenantId, seriesId, body, draft, issue, close };
  }

  it('no admite una fecha futura al crear, rectificar ni emitir', async () => {
    const t = await setup('issfuture');
    const tomorrow = madridToday(1);
    const created = await http().post('/invoices').set(t.auth).send(t.body(tomorrow)).expect(400);
    expect(created.body.code).toBe('issue_date_in_future');

    const id = await t.draft(madridToday());
    // Un borrador de antes de esta comprobación.
    await admin.invoice.update({ where: { id }, data: { issueDate: new Date(tomorrow) } });
    expect((await t.issue(id).expect(400)).body.code).toBe('issue_date_in_future');
    expect(await admin.invoice.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'draft',
      sequenceNumber: 0,
    });
    await admin.invoice.update({ where: { id }, data: { issueDate: new Date(madridToday()) } });
    const ok = await t.issue(id).expect(200);
    // El intento rechazado no gastó número.
    expect(ok.body.invoiceNumber).toMatch(/\/00001$/);

    const rect = await http()
      .post(`/invoices/${id}/rectify`)
      .set(t.auth)
      .send({
        rectificationType: 'R1',
        reason: 'Corrección del importe',
        issueDate: `${tomorrow}T00:00:00.000Z`,
        items: [{ description: 'Diferencia', quantity: 1, unitPrice: -10, taxRate: 21 }],
      })
      .expect(400);
    expect(rect.body.code).toBe('issue_date_in_future');
  });

  it('una emitida con el año equivocado deja de bloquear la serie al anularla, sin repetir ni saltar números', async () => {
    const t = await setup('issvoid');
    for (let i = 0; i < 2; i++) await t.issue(await t.draft()).expect(200);

    // Como quedaba antes: la serie, en el año siguiente con su número 1.
    const wrong = await t.draft();
    const nextYear = Number(madridToday().slice(0, 4)) + 1;
    await admin.invoice.update({
      where: { id: wrong },
      data: {
        status: 'issued',
        sequenceNumber: 1,
        invoiceNumber: `FA/${nextYear}/00001`,
        issueDate: new Date(`${nextYear}-12-01`),
      },
    });
    await admin.invoiceSeries.update({
      where: { id: t.seriesId },
      data: { nextNumber: 2, numberingYear: nextYear },
    });
    const blocked = await t.draft();
    expect((await t.issue(blocked).expect(400)).body.code).toBe('issue_date_before_last');

    await http()
      .post(`/invoices/${wrong}/void`)
      .set(t.auth)
      .send({ reason: 'Fecha equivocada' })
      .expect(200);
    const others = [blocked, await t.draft(), await t.draft()];
    const res = await Promise.all(others.map((id) => t.issue(id)));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    const numbers = res.map((r) => (r.body.invoiceNumber as string).slice(-5)).sort();
    expect(numbers).toEqual(['00003', '00004', '00005']);
  });

  it('en un trimestre cerrado no se emite hasta reabrirlo', async () => {
    const t = await setup('issclosed');
    const q = previousQuarter();
    const id = await t.draft(q.lastDay);
    await t.close(q.year, q.quarter).expect(201);
    const res = await t.issue(id).expect(409);
    expect(res.body.code).toBe('fiscal_period_closed');
    // La de hoy sale con normalidad.
    const today = await setup('issclosed2');
    await today.close(q.year, q.quarter).expect(201);
    await today.issue(await today.draft()).expect(200);

    await admin.fiscalPeriodClosure.updateMany({
      where: { tenantId: t.tenantId },
      data: { reopenedAt: new Date() },
    });
    const ok = await t.issue(id).expect(200);
    expect(ok.body.invoiceNumber).toMatch(/\/00001$/);
  });

  it('emitir y cerrar a la vez: o entra en la foto del cierre o no se emite', async () => {
    const t = await setup('issrace');
    const q = previousQuarter();
    const id = await t.draft(q.lastDay);
    // Un cierre a medias: con el bloqueo cogido, la emisión espera.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const ready = new Promise<void>((r) => (locked = r));
    const closing = app.get(PrismaService).withTenant(
      async (tx) => {
        await lockFiscalClosures(tx);
        locked();
        await held;
        await tx.fiscalPeriodClosure.create({
          data: { tenantId: t.tenantId, year: q.year, quarter: q.quarter, snapshot: {} },
        });
      },
      t.tenantId,
      { timeout: 20_000 },
    );
    await ready;
    const issuing = t.issue(id).then((r) => r);
    await new Promise((r) => setTimeout(r, 500));
    expect((await admin.invoice.findUniqueOrThrow({ where: { id } })).status).toBe('draft');
    release();
    await closing;
    expect((await issuing).body.code).toBe('fiscal_period_closed');

    await admin.fiscalPeriodClosure.deleteMany({ where: { tenantId: t.tenantId } });
    const [closed, issued] = await Promise.all([t.close(q.year, q.quarter), t.issue(id)]);
    expect(closed.status).toBe(201);
    expect(closed.body.snapshot.invoiceCount).toBe(issued.status === 200 ? 1 : 0);
  });

  it('con Holded: ni futura ni en un trimestre cerrado, y no llega a crearse allí', async () => {
    const t = await setup('issholded');
    await http()
      .put('/settings/holded')
      .set(t.auth)
      .send({
        apiKey: 'pat_issue_123456',
        enabled: false,
        issuingInvoiceSeriesId: 'ser-vf',
        issuingCreditNoteSeriesId: 'ser-rvf',
      })
      .expect(200);
    await http().put('/settings/invoicing-mode').set(t.auth).send({ mode: 'holded' }).expect(200);

    const created = () =>
      holded.calls.filter((c) => c.method === 'POST' && c.path === '/invoices').length;
    const q = previousQuarter();
    const old = await t.draft(q.lastDay);
    const future = await t.draft();
    await admin.invoice.update({
      where: { id: future },
      data: { issueDate: new Date(madridToday(1)) },
    });
    await t.close(q.year, q.quarter).expect(201);
    const before = created();
    expect((await t.issue(old).expect(409)).body.code).toBe('fiscal_period_closed');
    expect((await t.issue(future).expect(400)).body.code).toBe('issue_date_in_future');
    expect(created()).toBe(before);
    for (const id of [old, future]) {
      expect(await admin.invoice.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'draft',
        holdedSyncState: null,
      });
    }

    // Un intento que Holded rechaza no deja su fecha en el borrador.
    const retry = await t.draft();
    holded.faults.push({ match: (m, p) => m === 'POST' && p === '/invoices', status: 422 });
    await t.issue(retry).expect(502);
    expect(await admin.invoice.findUniqueOrThrow({ where: { id: retry } })).toMatchObject({
      issueDate: null,
      dueDate: null,
      holdedSyncState: null,
    });
    const ok = await t.issue(retry).expect(200);
    expect(ok.body.issueDate).toBe(todayInTimezone('Europe/Madrid').toISOString().slice(0, 10));
    expect(created()).toBe(before + 2);
  });
});
