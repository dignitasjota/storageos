import { PrismaClient } from '@storageos/database';
import StripeSDK from 'stripe';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** CIF válido distinto para cada tenant (el NIF no se repite entre empresas). */
let cifSeq = 3000000 + Math.floor(Math.random() * 900000);
function nextCif(): string {
  const digits = String((cifSeq += 1))
    .padStart(7, '0')
    .slice(-7);
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    const d = Number(digits[i]);
    if (i % 2 === 0) {
      const x = d * 2;
      sum += Math.floor(x / 10) + (x % 10);
    } else sum += d;
  }
  return `B${digits}${(10 - (sum % 10)) % 10}`;
}

/**
 * Webhook de Stripe de las suscripciones con la forma de la API actual: la
 * factura ya no trae `subscription` (vive en `parent.subscription_details`).
 */
describe('Webhook de Stripe de la suscripción (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  const stripe = new StripeSDK('sk_test_dummy');

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await admin.superAdminNotification.deleteMany({
      where: { type: 'saas_billing.duplicate_subscription' },
    });
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  function signed(event: Record<string, unknown>) {
    const payload = JSON.stringify(event);
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_dummy',
    });
    return { payload, header };
  }

  it('registra el cobro fallido de la cuota aunque la factura no traiga subscription', async () => {
    const owner = await registerVerifiedUser(app, 'stripewh');
    const stamp = Date.now();
    const cus = `cus_wh_${stamp}`;
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { stripeCustomerId: cus },
    });
    const invoiceId = `in_wh_${stamp}`;
    const { payload, header } = signed({
      id: `evt_wh_${stamp}`,
      object: 'event',
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: invoiceId,
          object: 'invoice',
          customer: cus,
          amount_due: 9559,
          total: 9559,
          currency: 'eur',
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: `sub_wh_${stamp}` },
          },
          lines: { data: [{ period: { start: 1760000000, end: 1762600000 } }] },
        },
      },
    });
    await request(app.getHttpServer())
      .post('/webhooks/stripe')
      .set('stripe-signature', header)
      .set('content-type', 'application/json')
      .send(payload)
      .expect(200);

    const row = await admin.tenantSubscriptionPayment.findFirst({
      where: { provider: 'stripe', externalId: invoiceId },
    });
    expect(row).toMatchObject({ tenantId: owner.tenantId, status: 'failed', failedAttempts: 1 });
    expect(Number(row!.amount)).toBe(95.59);
  });

  function subscriptionEvent(type: string, sub: Record<string, unknown>) {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return signed({
      id: `evt_sub_${stamp}`,
      object: 'event',
      type,
      data: { object: { object: 'subscription', ...sub } },
    });
  }

  async function sendEvent(e: { payload: string; header: string }) {
    await request(app.getHttpServer())
      .post('/webhooks/stripe')
      .set('stripe-signature', e.header)
      .set('content-type', 'application/json')
      .send(e.payload)
      .expect(200);
  }

  it('un cambio de plan no se deshace con el siguiente subscription.updated', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhplan');
    const stamp = Date.now();
    const subId = `sub_plan_${stamp}`;
    const cus = `cus_plan_${stamp}`;
    const [starter, pro] = await Promise.all([
      admin.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } }),
      admin.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } }),
    ]);
    const nowSec = Math.floor(Date.now() / 1000);
    const base = {
      id: subId,
      customer: cus,
      status: 'active',
      cancel_at_period_end: false,
      items: {
        data: [{ current_period_start: nowSec, current_period_end: nowSec + 30 * 86400 }],
      },
      // Metadatos del Checkout: el plan con el que se suscribió.
      metadata: { tenantId: owner.tenantId, planId: starter.id },
    };

    // Suscripción nueva (Checkout): el plan de los metadatos se aplica.
    await sendEvent(subscriptionEvent('customer.subscription.created', base));
    let sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.planId).toBe(starter.id);
    expect(sub.stripeSubscriptionId).toBe(subId);

    // El tenant (o el admin) cambia a pro; Stripe avisa con los metadatos viejos.
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { planId: pro.id },
    });
    await sendEvent(subscriptionEvent('customer.subscription.updated', base));
    sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.planId).toBe(pro.id);
  });

  it('pasar a pago manual no se deshace con el aviso de la cancelación en Stripe', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhmode');
    const stamp = Date.now();
    const subId = `sub_mode_${stamp}`;
    const nowSec = Math.floor(Date.now() / 1000);
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        stripeSubscriptionId: subId,
        stripeCustomerId: `cus_mode_${stamp}`,
        billingMode: 'stripe',
        status: 'active',
      },
    });
    // Lo que hace «Pasar a pago manual» (la cancelación en Stripe es best-effort).
    const billing = app.get(BillingSaasService, { strict: false });
    await billing.setBillingMode(owner.tenantId, 'manual');

    // Stripe avisa de la suscripción cancelada (con el tenant en sus metadatos).
    await sendEvent(
      subscriptionEvent('customer.subscription.deleted', {
        id: subId,
        customer: `cus_mode_${stamp}`,
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [{ current_period_start: nowSec, current_period_end: nowSec + 86400 }] },
        metadata: { tenantId: owner.tenantId },
      }),
    );
    const sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub).toMatchObject({
      billingMode: 'manual',
      stripeSubscriptionId: null,
      status: 'active',
    });
  });

  it('la suscripción vigente cancelada en Stripe conserva su plan en solo lectura', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhcancel');
    const stamp = Date.now();
    const subId = `sub_cancel_${stamp}`;
    const cus = `cus_cancel_${stamp}`;
    const nowSec = Math.floor(Date.now() / 1000);
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null },
    });
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        stripeSubscriptionId: subId,
        stripeCustomerId: cus,
        billingMode: 'stripe',
        status: 'active',
        cancelAtPeriodEnd: true,
      },
    });
    await sendEvent(
      subscriptionEvent('customer.subscription.deleted', {
        id: subId,
        customer: cus,
        status: 'canceled',
        cancel_at_period_end: true,
        items: { data: [{ current_period_start: nowSec, current_period_end: nowSec + 86400 }] },
        metadata: { tenantId: owner.tenantId },
      }),
    );
    const sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
      include: { plan: true },
    });
    expect(sub).toMatchObject({
      status: 'expired',
      stripeSubscriptionId: null,
      stripeCustomerId: cus,
      billingMode: 'manual',
      cancelAtPeriodEnd: false,
    });
    expect(sub.plan.slug).toBe('starter');
  });

  it('una prueba cuyo primer cobro caducó sigue en prueba con su plan', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhincomplete');
    const stamp = Date.now();
    const subId = `sub_inc_${stamp}`;
    const nowSec = Math.floor(Date.now() / 1000);
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { stripeSubscriptionId: subId, billingMode: 'stripe', status: 'expired' },
    });
    await sendEvent(
      subscriptionEvent('customer.subscription.updated', {
        id: subId,
        customer: `cus_inc_${stamp}`,
        status: 'incomplete_expired',
        cancel_at_period_end: false,
        items: { data: [{ current_period_start: nowSec, current_period_end: nowSec + 86400 }] },
        metadata: { tenantId: owner.tenantId },
      }),
    );
    const sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
      include: { plan: true },
    });
    expect(sub.status).toBe('trial');
    expect(sub.stripeSubscriptionId).toBeNull();
    expect(sub.plan.slug).toBe('starter');
  });

  // ---- orden de los avisos y suscripciones duplicadas ----

  type FakeSub = Record<string, unknown> & { id: string; status: string };

  /** Stripe simulado: guarda el estado de ahora de cada suscripción. */
  function fakeStripe() {
    const subs = new Map<string, FakeSub>();
    const gateway = app.get(StripeGateway, { strict: false });
    const client = gateway.getClient();
    jest.spyOn(gateway, 'isConfigured').mockReturnValue(true);
    const retrieve = jest.spyOn(client.subscriptions, 'retrieve').mockImplementation((async (
      id: string,
    ) => {
      const sub = subs.get(id);
      if (!sub)
        throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
      return { ...sub };
    }) as never);
    jest.spyOn(client.subscriptions, 'list').mockImplementation((async (q: {
      customer: string;
    }) => ({
      data: [...subs.values()].filter((x) => x.customer === q.customer && x.status !== 'canceled'),
    })) as never);
    return { subs, client, retrieve };
  }

  const nowSec = () => Math.floor(Date.now() / 1000);
  function stripeSub(
    tenantId: string,
    id: string,
    customer: string,
    status: string,
    startSec = nowSec(),
  ): FakeSub {
    return {
      id,
      customer,
      status,
      cancel_at_period_end: false,
      items: {
        data: [{ current_period_start: startSec, current_period_end: startSec + 30 * 86_400 }],
      },
      metadata: { tenantId },
    };
  }
  const rowOf = (tenantId: string) =>
    admin.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
  const duplicateNotices = (tenantId: string) =>
    admin.superAdminNotification.count({
      where: {
        type: 'saas_billing.duplicate_subscription',
        link: `/admin/tenants/${tenantId}`,
      },
    });

  it('dos avisos en orden inverso dejan el estado más reciente', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhorder');
    const { subs } = fakeStripe();
    const stamp = Date.now();
    const [id, cus] = [`sub_ord_${stamp}`, `cus_ord_${stamp}`];
    const before = stripeSub(owner.tenantId, id, cus, 'past_due', nowSec() - 40 * 86_400);
    const now = stripeSub(owner.tenantId, id, cus, 'active');
    subs.set(id, now);

    await sendEvent(subscriptionEvent('customer.subscription.updated', now));
    await sendEvent(subscriptionEvent('customer.subscription.updated', before));

    let row = await rowOf(owner.tenantId);
    expect(row.status).toBe('active');
    expect(row.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());

    // Al revés: un «activa» antiguo no tapa un impago de verdad.
    subs.set(id, { ...now, status: 'past_due' });
    await sendEvent(subscriptionEvent('customer.subscription.updated', now));
    row = await rowOf(owner.tenantId);
    expect(row.status).toBe('past_due');

    // Terminada: un aviso atrasado no la vuelve a enlazar.
    subs.set(id, { ...now, status: 'canceled' });
    await sendEvent(subscriptionEvent('customer.subscription.deleted', subs.get(id)!));
    await sendEvent(subscriptionEvent('customer.subscription.updated', now));
    row = await rowOf(owner.tenantId);
    expect(row).toMatchObject({ stripeSubscriptionId: null, billingMode: 'manual' });
  });

  it('dos avisos a la vez: el que leyó antes no pisa al que leyó después', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhrace');
    const { subs, retrieve } = fakeStripe();
    const stamp = Date.now();
    const [id, cus] = [`sub_race_${stamp}`, `cus_race_${stamp}`];
    const old = stripeSub(owner.tenantId, id, cus, 'past_due');
    subs.set(id, { ...old, status: 'active' });

    // El primero lee «pago pendiente» y se queda parado antes de escribir.
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let reading!: () => void;
    const hasRead = new Promise<void>((resolve) => (reading = resolve));
    retrieve.mockImplementationOnce((async () => {
      reading();
      await paused;
      return old;
    }) as never);
    const first = sendEvent(subscriptionEvent('customer.subscription.updated', old));
    await hasRead;
    await sendEvent(subscriptionEvent('customer.subscription.updated', subs.get(id)!));
    release();
    await first;

    expect(await rowOf(owner.tenantId)).toMatchObject({ status: 'active' });
  });

  it('un aviso de otra suscripción a la vez no hace perder el de la vigente', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhtwo');
    const { subs, retrieve } = fakeStripe();
    const stamp = Date.now();
    const cus = `cus_two_${stamp}`;
    const [a, b] = [`sub_twoA_${stamp}`, `sub_twoB_${stamp}`];
    subs.set(a, stripeSub(owner.tenantId, a, cus, 'active'));
    await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(a)!));

    subs.set(a, { ...subs.get(a)!, status: 'past_due' });
    subs.set(b, stripeSub(owner.tenantId, b, cus, 'incomplete'));
    // Mientras se lee la vigente entra (y termina) el aviso de la otra.
    retrieve.mockImplementationOnce((async () => {
      const read = { ...subs.get(a)! };
      await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(b)!));
      return read;
    }) as never);
    await sendEvent(subscriptionEvent('customer.subscription.updated', subs.get(a)!));
    expect(await rowOf(owner.tenantId)).toMatchObject({
      stripeSubscriptionId: a,
      status: 'past_due',
    });
  });

  it('pasar a pago manual con un aviso a medio tratar no la vuelve a enlazar', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhswitch');
    const { subs, client, retrieve } = fakeStripe();
    const stamp = Date.now();
    const [id, cus] = [`sub_sw_${stamp}`, `cus_sw_${stamp}`];
    subs.set(id, stripeSub(owner.tenantId, id, cus, 'active'));
    await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(id)!));
    jest.spyOn(client.subscriptions, 'cancel').mockImplementation((async () => {
      subs.set(id, { ...subs.get(id)!, status: 'canceled' });
      return subs.get(id)!;
    }) as never);
    retrieve.mockImplementationOnce((async () => {
      const read = { ...subs.get(id)! };
      await app.get(BillingSaasService, { strict: false }).setBillingMode(owner.tenantId, 'manual');
      return read;
    }) as never);
    await sendEvent(subscriptionEvent('customer.subscription.updated', subs.get(id)!));
    expect(await rowOf(owner.tenantId)).toMatchObject({
      stripeSubscriptionId: null,
      billingMode: 'manual',
      status: 'active',
    });
  });

  it('si Stripe no responde, el aviso falla sin tocar nada y el reintento lo aplica', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhdown');
    const { subs, retrieve } = fakeStripe();
    const stamp = Date.now();
    const [id, cus] = [`sub_down_${stamp}`, `cus_down_${stamp}`];
    subs.set(id, stripeSub(owner.tenantId, id, cus, 'active'));
    retrieve.mockRejectedValueOnce(new Error('ETIMEDOUT') as never);
    const event = subscriptionEvent('customer.subscription.created', subs.get(id)!);
    const post = () =>
      request(app.getHttpServer())
        .post('/webhooks/stripe')
        .set('stripe-signature', event.header)
        .set('content-type', 'application/json')
        .send(event.payload);

    await post().expect(500);
    expect((await rowOf(owner.tenantId)).stripeSubscriptionId).toBeNull();
    await post().expect(200);
    expect(await rowOf(owner.tenantId)).toMatchObject({
      stripeSubscriptionId: id,
      status: 'active',
    });
  });

  it('una segunda suscripción viva no pisa la primera y avisa una vez al super admin', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhdup');
    const { subs } = fakeStripe();
    const stamp = Date.now();
    const cus = `cus_dup_${stamp}`;
    const pro = await admin.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    const [a, b] = [`sub_dupA_${stamp}`, `sub_dupB_${stamp}`];
    subs.set(a, stripeSub(owner.tenantId, a, cus, 'active'));
    await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(a)!));
    const kept = await rowOf(owner.tenantId);

    // Con el primer pago a medias aún no cobra: ni la pisa ni avisa.
    const second = stripeSub(owner.tenantId, b, cus, 'incomplete');
    second.metadata = { tenantId: owner.tenantId, planId: pro.id };
    subs.set(b, second);
    await sendEvent(subscriptionEvent('customer.subscription.created', second));
    expect(await duplicateNotices(owner.tenantId)).toBe(0);

    subs.set(b, { ...second, status: 'active' });
    await sendEvent(subscriptionEvent('customer.subscription.updated', subs.get(b)!));
    await sendEvent(subscriptionEvent('customer.subscription.updated', subs.get(b)!));
    expect(await rowOf(owner.tenantId)).toMatchObject({
      stripeSubscriptionId: a,
      planId: kept.planId,
      status: 'active',
    });
    expect(await duplicateNotices(owner.tenantId)).toBe(1);

    // El super admin cancela la primera: sigue con la que paga, no en solo lectura.
    subs.set(a, { ...subs.get(a)!, status: 'canceled' });
    await sendEvent(subscriptionEvent('customer.subscription.deleted', subs.get(a)!));
    expect(await rowOf(owner.tenantId)).toMatchObject({
      stripeSubscriptionId: b,
      planId: pro.id,
      status: 'active',
      billingMode: 'stripe',
    });
  });

  it('una suscripción nueva sustituye a la guardada si esa ya terminó en Stripe', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhrepl');
    const { subs } = fakeStripe();
    const stamp = Date.now();
    const cus = `cus_repl_${stamp}`;
    const [a, b] = [`sub_replA_${stamp}`, `sub_replB_${stamp}`];
    subs.set(a, stripeSub(owner.tenantId, a, cus, 'active'));
    await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(a)!));
    // El aviso de su cancelación no ha llegado todavía.
    subs.set(a, { ...subs.get(a)!, status: 'canceled' });
    subs.set(b, stripeSub(owner.tenantId, b, cus, 'active'));
    await sendEvent(subscriptionEvent('customer.subscription.created', subs.get(b)!));
    expect((await rowOf(owner.tenantId)).stripeSubscriptionId).toBe(b);
    expect(await duplicateNotices(owner.tenantId)).toBe(0);
  });

  it('solo queda un pago abierto: el Checkout anterior se caduca', async () => {
    const owner = await registerVerifiedUser(app, 'stripewhchk');
    const { subs, client } = fakeStripe();
    const starter = await admin.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    const cus = `cus_chk_${Date.now()}`;
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: {
        billingLegalName: 'Checkout SL',
        taxId: nextCif(),
        billingAddress: 'C/ Uno 1',
        billingCity: 'Valencia',
        billingPostalCode: '46001',
      },
    });
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { stripeCustomerId: cus },
    });
    await admin.subscriptionPlan.update({
      where: { id: starter.id },
      data: { stripePriceId: starter.stripePriceId ?? 'price_e2e_chk' },
    });
    try {
      const sessions = new Map<string, { status: string; subscription: string | null }>();
      let n = 0;
      const create = jest
        .spyOn(client.checkout.sessions, 'create')
        .mockImplementation((async () => {
          const id = `cs_${cus}_${++n}`;
          sessions.set(id, { status: 'open', subscription: null });
          return { id, url: `https://checkout.stripe.test/${id}` };
        }) as never);
      jest
        .spyOn(client.checkout.sessions, 'retrieve')
        .mockImplementation((async (id: string) => ({ id, ...sessions.get(id)! })) as never);
      const expire = jest.spyOn(client.checkout.sessions, 'expire').mockImplementation((async (
        id: string,
      ) => {
        sessions.get(id)!.status = 'expired';
        return { id };
      }) as never);
      const open = () => [...sessions].filter(([, x]) => x.status === 'open').map(([id]) => id);
      const checkout = () =>
        request(app.getHttpServer())
          .post('/settings/saas-billing/checkout')
          .set({ Authorization: `Bearer ${owner.accessToken}` })
          .send({
            planId: starter.id,
            successUrl: 'http://localhost:3000/ok',
            cancelUrl: 'http://localhost:3000/ko',
          });

      await checkout().expect(200);
      await checkout().expect(200);
      expect(open()).toEqual([`cs_${cus}_2`]);

      // Dos a la vez: una sola dirección de pago y una sola sesión abierta.
      const both = await Promise.all([checkout(), checkout()]);
      expect(both.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
      expect(open().length).toBeLessThanOrEqual(1);
      expect(both.filter((r) => r.status === 200).length).toBe(open().length);

      // Si no se puede cerrar el anterior, no se abre otro.
      await admin.tenantSubscription.update({
        where: { tenantId: owner.tenantId },
        data: { stripeCheckoutSessionId: null },
      });
      await checkout().expect(200);
      const created = create.mock.calls.length;
      expire.mockRejectedValueOnce(new Error('ETIMEDOUT') as never);
      expect((await checkout().expect(502)).body.code).toBe('stripe_api_error');
      expect(create.mock.calls.length).toBe(created);

      // Pagado y con el aviso de Stripe aún por llegar: no se paga otra vez.
      const last = (await rowOf(owner.tenantId)).stripeCheckoutSessionId!;
      const subId = `sub_chk_${Date.now()}`;
      subs.set(subId, stripeSub(owner.tenantId, subId, cus, 'active'));
      sessions.set(last, { status: 'complete', subscription: subId });
      expect((await checkout().expect(400)).body.code).toBe('already_subscribed');
      // Terminada esa suscripción, puede volver a contratar.
      subs.set(subId, { ...subs.get(subId)!, status: 'canceled' });
      await checkout().expect(200);
    } finally {
      await admin.subscriptionPlan.update({
        where: { id: starter.id },
        data: { stripePriceId: starter.stripePriceId },
      });
    }
  });
});
