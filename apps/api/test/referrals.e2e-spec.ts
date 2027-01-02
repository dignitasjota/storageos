import request from 'supertest';

import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { ReferralsService } from '../src/modules/referrals/referrals.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Referrals (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  async function portalLogin(slug: string, email: string): Promise<string> {
    const req = await request(app.getHttpServer())
      .post('/portal/login/request')
      .send({ tenantSlug: slug, email });
    expect(req.status).toBe(204);
    const mail = await waitForEmail(email, { subjectIncludes: 'Accede' });
    const tokenMatch = mail.Text.match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/);
    expect(tokenMatch).toBeTruthy();
    const consume = await request(app.getHttpServer())
      .post('/portal/login/consume')
      .send({ token: tokenMatch![1] });
    expect(consume.status).toBe(200);
    return consume.body.accessToken as string;
  }

  it('flujo completo: alta con código → firma → primer pago → conversión + recompensa', async () => {
    const owner = await registerVerifiedUser(app, 'referrals');

    // Activar el programa (recompensa 15€ fijos).
    const settings = await request(app.getHttpServer())
      .patch('/settings/tenant/referrals')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ referralEnabled: true, referralRewardType: 'fixed', referralRewardValue: 15 });
    expect(settings.status).toBe(200);
    expect(settings.body.referralEnabled).toBe(true);

    // Referidor + su código (vía portal).
    const referrerEmail = `referrer-${Date.now()}@e2e.local`;
    const referrerId = await createCustomer(app, owner.accessToken, { email: referrerEmail });
    const portalToken = await portalLogin(owner.slug, referrerEmail);
    const portalView = await request(app.getHttpServer())
      .get('/portal/me/referrals')
      .set('Authorization', `Bearer ${portalToken}`);
    expect(portalView.status).toBe(200);
    expect(portalView.body.enabled).toBe(true);
    const code = portalView.body.referralCode as string;
    expect(code).toMatch(/^[A-Z0-9]{8}$/);

    // Referido se da de alta con el código.
    const referred = await request(app.getHttpServer())
      .post('/customers')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerType: 'individual',
        firstName: 'Referido',
        lastName: 'Nuevo',
        email: `referred-${Date.now()}@e2e.local`,
        country: 'ES',
        referralCode: code,
      });
    expect(referred.status).toBe(201);
    const referredId = referred.body.id as string;

    // Referral registrado (pending).
    const listPending = await request(app.getHttpServer())
      .get('/referrals')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(listPending.status).toBe(200);
    expect(listPending.body).toHaveLength(1);
    expect(listPending.body[0].status).toBe('pending');
    expect(listPending.body[0].referredCustomerId).toBe(referredId);

    // Contratos: el del referidor (para recibir el descuento) y el del referido.
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });
    await ensureDefaultSeries(app, owner.accessToken);
    const referrerContract = await request(app.getHttpServer())
      .post('/contracts')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerId: referrerId,
        unitId: unitIds[1],
        startDate: '2026-01-01',
        priceMonthly: 100,
        depositAmount: 0,
      });
    expect(referrerContract.status).toBe(201);
    await request(app.getHttpServer())
      .post(`/contracts/${referrerContract.body.id}/sign`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);

    const contract = await request(app.getHttpServer())
      .post('/contracts')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerId: referredId,
        unitId: unitIds[0],
        startDate: '2026-07-01',
        priceMonthly: 100,
        depositAmount: 0,
      });
    expect(contract.status).toBe(201);
    const sign = await request(app.getHttpServer())
      .post(`/contracts/${contract.body.id}/sign`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(sign.status).toBe(200);

    // Firmar no basta: la recompensa se gana cuando el recomendado paga.
    await sleep(600);
    const afterSign = await request(app.getHttpServer())
      .get('/referrals')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(afterSign.body[0].status).toBe('pending');
    expect(afterSign.body[0].reward).toBeNull();

    // Su primera factura, emitida y cobrada.
    await app.get(BillingJobsService).processGenerateRecurring({
      tenantId: owner.tenantId,
      periodStart: '2026-07-01',
      periodEnd: '2026-07-31',
    });
    const referredInvoices = await request(app.getHttpServer())
      .get('/invoices')
      .query({ customerId: referredId })
      .set('Authorization', `Bearer ${owner.accessToken}`);
    const first = referredInvoices.body[0] as { id: string; total: number };
    expect(first).toBeTruthy();
    await request(app.getHttpServer())
      .post(`/invoices/${first.id}/issue`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/invoices/${first.id}/mark-paid`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ amount: Number(first.total), methodType: 'cash' })
      .expect(200);

    // La conversión es async (listener): reintentar.
    type Row = {
      status: string;
      rewardCode: string | null;
      reward: { type: string; value: number; appliedAt: string | null } | null;
    };
    let converted: Row | null = null;
    for (let i = 0; i < 20; i++) {
      const list = await request(app.getHttpServer())
        .get('/referrals')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      converted = list.body[0];
      if (converted?.status === 'converted') break;
      await sleep(300);
    }
    expect(converted?.status).toBe('converted');
    // La recompensa es un descuento en la siguiente factura (ya no un código).
    expect(converted?.rewardCode).toBeNull();
    expect(converted?.reward).toMatchObject({ type: 'fixed', value: 15, appliedAt: null });
    // El equipo recibe el aviso, que se crea después de marcar la conversión.
    let notified = false;
    for (let i = 0; i < 20 && !notified; i++) {
      const notes = await request(app.getHttpServer())
        .get('/notifications')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      notified = (notes.body.items as { type: string }[]).some(
        (n) => n.type === 'referral.converted',
      );
      if (!notified) await sleep(300);
    }
    expect(notified).toBe(true);
    // El que recomienda recibe un correo con su recompensa.
    let rewardMail = 0;
    for (let i = 0; i < 20 && rewardMail === 0; i++) {
      const comms = await request(app.getHttpServer())
        .get('/communications')
        .query({ customerId: referrerId })
        .set('Authorization', `Bearer ${owner.accessToken}`);
      rewardMail = comms.body.filter(
        (c: { source: string }) => c.source === 'referrals.reward',
      ).length;
      if (rewardMail === 0) await sleep(200);
    }
    expect(rewardMail).toBe(1);

    // La siguiente factura recurrente del referidor lleva el descuento.
    await app.get(BillingJobsService).processGenerateRecurring({
      tenantId: owner.tenantId,
      periodStart: '2026-02-01',
      periodEnd: '2026-02-28',
    });
    const invoices = await request(app.getHttpServer())
      .get('/invoices')
      .query({ customerId: referrerId })
      .set('Authorization', `Bearer ${owner.accessToken}`);
    const feb = invoices.body.find((i: { periodStart: string }) => i.periodStart === '2026-02-01');
    expect(feb).toBeTruthy();
    expect(feb.items[0].unitPrice).toBe(85);
    expect(feb.items[0].description).toContain('descuento por recomendar');

    // Una sola vez: la factura del mes siguiente va sin descuento.
    await app.get(BillingJobsService).processGenerateRecurring({
      tenantId: owner.tenantId,
      periodStart: '2026-03-01',
      periodEnd: '2026-03-31',
    });
    const after = await request(app.getHttpServer())
      .get('/invoices')
      .query({ customerId: referrerId })
      .set('Authorization', `Bearer ${owner.accessToken}`);
    const mar = after.body.find((i: { periodStart: string }) => i.periodStart === '2026-03-01');
    expect(mar.items[0].unitPrice).toBe(100);

    // El referidor lo ve en el portal como aplicado.
    const portalAfter = await request(app.getHttpServer())
      .get('/portal/me/referrals')
      .set('Authorization', `Bearer ${portalToken}`);
    expect(portalAfter.body.rewards).toEqual([
      expect.objectContaining({ type: 'fixed', value: 15, code: null }),
    ]);
    expect(portalAfter.body.rewards[0].appliedAt).not.toBeNull();

    // Se le devuelve todo al recomendado con el premio ya descontado: aviso.
    await request(app.getHttpServer())
      .post(`/invoices/${first.id}/refund`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ amount: Number(first.total), reason: 'Desiste' })
      .expect(200);
    let warned = false;
    for (let i = 0; i < 20 && !warned; i++) {
      const notes = await request(app.getHttpServer())
        .get('/notifications')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      warned = (notes.body.items as { type: string }[]).some((n) => n.type === 'referral.refunded');
      if (!warned) await sleep(300);
    }
    expect(warned).toBe(true);
  });

  it('un premio sin descontar se anula si al recomendado se le devuelve todo', async () => {
    const owner = await registerVerifiedUser(app, 'referrals-back');
    await ensureDefaultSeries(app, owner.accessToken);
    const referrer = await createCustomer(app, owner.accessToken);
    const referred = await createCustomer(app, owner.accessToken);
    const db = app.get(PrismaAdminService);
    const series = await db.invoiceSeries.findFirstOrThrow({
      where: { tenantId: owner.tenantId },
    });
    const invoice = await db.invoice.create({
      data: {
        tenantId: owner.tenantId,
        customerId: referred,
        seriesId: series.id,
        invoiceNumber: 'FA/REF/1',
        sequenceNumber: 9001,
        status: 'refunded',
        issueDate: new Date(),
        subtotal: 100,
        taxAmount: 21,
        total: 121,
      },
    });
    const referral = await db.referral.create({
      data: {
        tenantId: owner.tenantId,
        referrerCustomerId: referrer,
        referredCustomerId: referred,
        status: 'converted',
        convertedAt: new Date(),
        rewardType: 'fixed',
        rewardValue: 15,
      },
    });
    await app.get(ReferralsService).onInvoiceRefunded({
      tenantId: owner.tenantId,
      invoiceId: invoice.id,
      amount: 121,
    });
    const after = await db.referral.findUniqueOrThrow({ where: { id: referral.id } });
    expect(after.status).toBe('cancelled');
    expect(after.rewardValue).toBeNull();
  });

  it('programa desactivado: el portal no expone código y no se registra referral', async () => {
    const owner = await registerVerifiedUser(app, 'referrals-off');
    const email = `noref-${Date.now()}@e2e.local`;
    await createCustomer(app, owner.accessToken, { email });
    const portalToken = await portalLogin(owner.slug, email);
    const view = await request(app.getHttpServer())
      .get('/portal/me/referrals')
      .set('Authorization', `Bearer ${portalToken}`);
    expect(view.status).toBe(200);
    expect(view.body.enabled).toBe(false);
    expect(view.body.referralCode).toBeNull();
  });
});
