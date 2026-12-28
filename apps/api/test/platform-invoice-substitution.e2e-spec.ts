import request from 'supertest';

import { InvoicesService } from '../src/modules/billing/invoices.service';
import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformInvoicesRepairCron } from '../src/modules/billing-saas/platform-invoices.cron';
import { PlatformInvoicesService } from '../src/modules/billing-saas/platform-invoices.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { fakePlatformPdfBrowser } from './helpers/fake-pdf-browser';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, enableVerifactu } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * «Corregir datos» de una factura de suscripción del negocio propio: la
 * sustitución va entera o no va. Un corte a mitad no deja la original sin cobro
 * ni sin sustituta, repetirla no emite dos y lo que falte se termina solo.
 */
describe('Sustitución de facturas de suscripción (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let invoices: InvoicesService;
  let platform: PlatformInvoicesService;
  let cron: PlatformInvoicesRepairCron;
  let auth: { Authorization: string };
  let ownId: string;
  let clientId: string;
  const http = () => request(app.getHttpServer());
  /** Importe distinto en cada cobro: dos iguales seguidos se toman por un doble clic. */
  let amountSeq = 100;
  const nextAmount = () => (amountSeq += 1);

  const pay = async (amount = nextAmount()) => {
    const { id } = (
      await http()
        .post(`/admin/tenants/${clientId}/saas-payments/manual`)
        .set(auth)
        .send({ provider: 'bank_transfer', amount, durationMonths: 1 })
        .expect(201)
    ).body as { id: string };
    return id;
  };
  const paidInvoice = async () => {
    const amount = nextAmount();
    const paymentId = await pay(amount);
    const copy = await admin.platformInvoice.findUniqueOrThrow({ where: { paymentId } });
    return { amount, paymentId, copyId: copy.id, originalId: copy.invoiceId! };
  };
  const substitute = (copyId: string) =>
    http()
      .post(`/admin/platform-invoices/${copyId}/substitute`)
      .set(auth)
      .send({ reason: 'Domicilio equivocado' });
  /** Lo que hay guardado de una factura y sus sustitutas (lo que quedaría tras un corte). */
  const stored = async (originalId: string) => {
    const original = await admin.invoice.findUniqueOrThrow({
      where: { id: originalId },
      include: { payments: true, rectifiedBy: { include: { payments: true } } },
    });
    return {
      status: original.status,
      amountPaid: Number(original.amountPaid),
      paymentId: original.platformPaymentId,
      payments: original.payments.length,
      issued: original.rectifiedBy.filter((r) => !['draft', 'cancelled'].includes(r.status)),
      drafts: original.rectifiedBy.filter((r) => r.status === 'draft'),
    };
  };
  type Paid = Awaited<ReturnType<typeof paidInvoice>>;
  const expectUntouched = async (inv: Paid) =>
    expect(await stored(inv.originalId)).toMatchObject({
      status: 'paid',
      amountPaid: inv.amount,
      paymentId: inv.paymentId,
      payments: 1,
      issued: [],
    });
  const expectSubstituted = async (inv: Paid) => {
    const s = await stored(inv.originalId);
    expect(s).toMatchObject({ status: 'rectified', amountPaid: 0, paymentId: null, payments: 0 });
    expect(s.drafts).toHaveLength(0);
    expect(s.issued).toHaveLength(1);
    const sub = s.issued[0]!;
    expect(sub).toMatchObject({ status: 'paid', platformPaymentId: inv.paymentId });
    expect([Number(sub.total), Number(sub.amountPaid)]).toEqual([inv.amount, inv.amount]);
    expect(sub.payments).toHaveLength(1);
    const copies = await admin.platformInvoice.findMany({
      where: { rectifiesInvoiceId: inv.copyId },
    });
    expect(copies).toHaveLength(1);
    expect(copies[0]!.invoiceId).toBe(sub.id);
    expect(
      (await admin.platformInvoice.findUniqueOrThrow({ where: { id: inv.copyId } })).status,
    ).toBe('rectified');
    return sub;
  };

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    invoices = app.get(InvoicesService);
    platform = app.get(PlatformInvoicesService);
    cron = app.get(PlatformInvoicesRepairCron);
    fakePlatformPdfBrowser(app);
    const sa = await seedSuperAdmin('psubst');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
    const own = await registerVerifiedUser(app, 'psubown');
    ownId = own.tenantId;
    await enableVerifactu(own.slug);
    await ensureDefaultSeries(app, own.accessToken);
    await admin.tenant.update({ where: { id: ownId }, data: { taxId: 'B12345674' } });
    const client = await registerVerifiedUser(app, 'psubcli');
    clientId = client.tenantId;
    await http()
      .post('/settings/saas-billing/billing-details')
      .set({ Authorization: `Bearer ${client.accessToken}` })
      .send({
        legalName: 'Trasteros Cliente SL',
        taxId: 'B76543214',
        address: 'C/ Dos 2',
        city: 'Valencia',
        postalCode: '46001',
      })
      .expect(200);
    await http()
      .put('/admin/platform-billing/settings')
      .set(auth)
      .send({
        legalName: 'TrasterOS SL',
        taxId: 'B12345674',
        address: 'Calle Mayor 1',
        city: 'Madrid',
        postalCode: '28001',
        country: 'ES',
        taxRate: 21,
        seriesPrefix: 'SAAS',
        pricesIncludeVat: true,
        enabled: true,
        ownTenantSlug: own.slug,
      })
      .expect(200);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await admin.platformBillingSettings.updateMany({ data: { ownTenantId: null } });
    await admin.superAdminNotification.deleteMany({
      where: { type: { startsWith: 'platform_invoice.' } },
    });
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('un corte justo antes de emitir deja la original como estaba, y se puede repetir', async () => {
    const inv = await paidInvoice();
    // Lo guardado en el momento de emitir es lo que quedaría si el proceso cayera ahí.
    let atCut: Awaited<ReturnType<typeof stored>> | undefined;
    jest.spyOn(invoices, 'issue').mockImplementationOnce(async () => {
      atCut = await stored(inv.originalId);
      throw new Error('corte');
    });
    await substitute(inv.copyId).expect(500);
    expect(atCut).toMatchObject({
      status: 'paid',
      amountPaid: inv.amount,
      payments: 1,
      issued: [],
    });
    await expectUntouched(inv);
    expect((await stored(inv.originalId)).drafts).toHaveLength(0);

    await substitute(inv.copyId).expect(200);
    await expectSubstituted(inv);
  });

  it('el borrador que deja un corte no estorba: lo retira la repetición o la tarea', async () => {
    const inv = await paidInvoice();
    const orphan = async (minutesAgo: number) => {
      const o = await admin.invoice.findUniqueOrThrow({ where: { id: inv.originalId } });
      return admin.invoice.create({
        data: {
          tenantId: ownId,
          customerId: o.customerId,
          seriesId: o.seriesId,
          sequenceNumber: 0,
          invoiceNumber: `DRAFT-corte-${minutesAgo}`,
          status: 'draft',
          invoiceType: 'R4',
          rectifiesInvoiceId: o.id,
          correctionMethod: 'by_substitution',
          subtotal: o.subtotal,
          taxAmount: o.taxAmount,
          total: o.total,
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
        },
      });
    };
    const old = await orphan(30);
    await cron.run();
    expect((await admin.invoice.findUniqueOrThrow({ where: { id: old.id } })).status).toBe(
      'cancelled',
    );
    // Uno reciente puede ser de otra corrección en marcha: no se toca.
    const recent = await orphan(0);
    await cron.run();
    expect((await substitute(inv.copyId).expect(409)).body.code).toBe('substitution_in_progress');
    await admin.invoice.update({
      where: { id: recent.id },
      data: { createdAt: new Date(Date.now() - 5 * 60_000) },
    });
    await substitute(inv.copyId).expect(200);
    await expectSubstituted(inv);
  });

  it('un fallo dentro de la emisión lo deshace todo, también el traspaso del cobro', async () => {
    const inv = await paidInvoice();
    const real = invoices.issue.bind(invoices);
    jest.spyOn(invoices, 'issue').mockImplementationOnce((args) =>
      real({
        ...args,
        beforeIssue: async (tx) => {
          await args.beforeIssue?.(tx);
          throw new Error('corte tras mover el cobro');
        },
      }),
    );
    await substitute(inv.copyId).expect(500);
    await expectUntouched(inv);
    await substitute(inv.copyId).expect(200);
    await expectSubstituted(inv);
  });

  it('emitida pero con un fallo después: se da por hecha, sin deshacer ni repetir', async () => {
    const inv = await paidInvoice();
    const real = invoices.issue.bind(invoices);
    jest.spyOn(invoices, 'issue').mockImplementationOnce(async (args) => {
      await real(args);
      throw new Error('la cola no responde');
    });
    await substitute(inv.copyId).expect(200);
    await expectSubstituted(inv);
  });

  it('dos correcciones a la vez: una sola sustitutiva', async () => {
    const inv = await paidInvoice();
    const res = await Promise.all([substitute(inv.copyId), substitute(inv.copyId)]);
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    await expectSubstituted(inv);
    // Y una tercera, ya sustituida, se rechaza.
    expect((await substitute(inv.copyId).expect(400)).body.code).toBe('invoice_not_substitutable');
  });

  describe('sustitutiva emitida que no llegó a copiarse', () => {
    const issuedWithoutCopy = async () => {
      const inv = await paidInvoice();
      const spy = jest
        .spyOn(platform, 'mirrorOwnTenantRectification')
        .mockRejectedValue(new Error('corte'));
      await substitute(inv.copyId).expect(500);
      // El aviso de emisión también intenta copiarla: se espera a que acabe.
      await new Promise((r) => setTimeout(r, 200));
      spy.mockRestore();
      expect((await stored(inv.originalId)).status).toBe('rectified');
      expect(await admin.platformInvoice.count({ where: { rectifiesInvoiceId: inv.copyId } })).toBe(
        0,
      );
      return inv;
    };

    it('la tarea de reparación la copia', async () => {
      const inv = await issuedWithoutCopy();
      expect((await cron.run()).copies).toBe(1);
      await expectSubstituted(inv);
      expect((await cron.run()).copies).toBe(0);
    });

    it('repetir «Corregir datos» la termina en vez de emitir otra', async () => {
      const inv = await issuedWithoutCopy();
      const res = await substitute(inv.copyId).expect(200);
      const sub = await expectSubstituted(inv);
      expect(res.body.ownTenantInvoiceId).toBe(sub.id);
    });

    it('una devolución que llega entonces se abona en la sustitutiva', async () => {
      const inv = await issuedWithoutCopy();
      await app.get(BillingSaasService).syncSubscriptionRefund(inv.paymentId, inv.amount);
      const sub = await admin.invoice.findUniqueOrThrow({
        where: { platformPaymentId: inv.paymentId },
      });
      expect(Number(sub.amountRefunded)).toBe(inv.amount);
      expect(
        Number(
          (await admin.platformInvoice.findUniqueOrThrow({ where: { id: inv.copyId } }))
            .creditPendingAmount,
        ),
      ).toBe(0);
    });

    it('si tampoco se puede copiar después, avisa al super admin una vez', async () => {
      const inv = await issuedWithoutCopy();
      const spy = jest
        .spyOn(platform, 'mirrorOwnTenantRectification')
        .mockRejectedValue(new Error('sin copiar'));
      await cron.run();
      await cron.run();
      spy.mockRestore();
      expect(
        await admin.superAdminNotification.count({
          where: { type: 'platform_invoice.copy_failed' },
        }),
      ).toBe(1);
      await cron.run();
      await expectSubstituted(inv);
    });
  });

  it('una devolución que entra mientras se corrige impide la sustitución', async () => {
    const inv = await paidInvoice();
    const real = invoices.issue.bind(invoices);
    jest.spyOn(invoices, 'issue').mockImplementationOnce(async (args) => {
      await admin.invoice.update({
        where: { id: inv.originalId },
        data: { amountRefunded: inv.amount, status: 'refunded' },
      });
      return real(args);
    });
    expect((await substitute(inv.copyId).expect(400)).body.code).toBe('invoice_not_substitutable');
    const s = await stored(inv.originalId);
    expect(s).toMatchObject({
      status: 'refunded',
      amountPaid: inv.amount,
      payments: 1,
      issued: [],
    });
    expect(s.drafts).toHaveLength(0);
  });
});
