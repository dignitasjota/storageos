import { NotFoundException } from '@nestjs/common';

import { BillingSaasService } from '../billing-saas.service';
import { PlatformSepaDebitsService } from '../platform-sepa/platform-sepa-debits.service';

import type { AuditService } from '../../auth/audit.service';
import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { PrismaService } from '../../database/prisma.service';
import type { StripeGateway } from '../../payments/stripe.gateway';
import type { PlatformCouponsService } from '../platform-coupons.service';
import type { PlatformInvoicesService } from '../platform-invoices.service';
import type { PlatformSepaMandateService } from '../platform-sepa/platform-sepa-mandate.service';

const TENANT = '019e3d20-aaaa-7c2f-bf37-6511065b9fc5';
const DAY = 24 * 60 * 60 * 1000;

interface AdminMock {
  tenantSubscription: {
    findUnique: jest.Mock;
    findFirst: jest.Mock;
    update: jest.Mock;
  };
  tenantSubscriptionPayment: {
    create: jest.Mock;
    update: jest.Mock;
    findFirst: jest.Mock;
  };
  tenantSubscriptionAddon?: { count: jest.Mock; updateMany: jest.Mock };
  platformRedsysCard?: { updateMany: jest.Mock };
  tenant: {
    updateMany: jest.Mock;
    findUnique: jest.Mock;
  };
  superAdminNotification: {
    create: jest.Mock;
  };
  $transaction: jest.Mock;
}

function paymentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pay-1',
    provider: 'bank_transfer',
    status: 'paid',
    amount: 58,
    discount: null,
    currency: 'EUR',
    planSlug: 'starter',
    planName: 'Starter',
    description: null,
    periodStart: new Date('2026-08-01T00:00:00Z'),
    periodEnd: new Date('2026-10-01T00:00:00Z'),
    paidAt: new Date('2026-07-02T00:00:00Z'),
    invoiceUrl: null,
    pdfUrl: null,
    createdAt: new Date('2026-07-02T00:00:00Z'),
    ...overrides,
  };
}

type TxMock = AdminMock & { $executeRaw: jest.Mock };

function buildAdmin(): AdminMock {
  const admin: AdminMock = {
    tenantSubscription: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'sub-1' }),
    },
    tenantSubscriptionPayment: {
      create: jest.fn().mockResolvedValue(paymentRow()),
      update: jest.fn().mockResolvedValue(paymentRow()),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    tenant: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue({ status: 'active', deletedAt: null }),
    },
    tenantSubscriptionAddon: {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    platformRedsysCard: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    // Webhook Stripe sin tenant resoluble → aviso al super admin (#247).
    superAdminNotification: {
      create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    },
    $transaction: jest.fn(),
  };
  // `$transaction` soporta las DOS formas que usa el servicio: array de
  // promesas ya lanzadas (resto de métodos, sin cambios) y callback
  // interactivo (`recordManualPayment`, tras el fix del claim atómico por
  // tenant). El callback recibe un `tx` que reutiliza los MISMOS mocks de
  // `admin` (+ `$executeRaw` del advisory lock) para que las aserciones sobre
  // `admin.tenantSubscriptionPayment.create` etc. sigan viendo las llamadas.
  admin.$transaction.mockImplementation((arg: unknown) => {
    if (typeof arg === 'function') {
      const tx: TxMock = { ...admin, $executeRaw: jest.fn().mockResolvedValue(1) };
      return (arg as (tx: TxMock) => unknown)(tx);
    }
    return Promise.all(arg as Promise<unknown>[]);
  });
  return admin;
}

function buildService(admin: AdminMock): {
  service: BillingSaasService;
  audit: jest.Mock;
  issueBestEffort: jest.Mock;
} {
  const audit = jest.fn().mockResolvedValue(undefined);
  const issueBestEffort = jest.fn().mockResolvedValue(undefined);
  const service = new BillingSaasService(
    {} as unknown as PrismaService,
    admin as unknown as PrismaAdminService,
    { write: audit } as unknown as AuditService,
    { issueForPaymentBestEffort: issueBestEffort } as unknown as PlatformInvoicesService,
    {
      incrementUsage: jest.fn(),
    } as unknown as PlatformCouponsService,
    { hasActiveMandate: jest.fn() } as unknown as PlatformSepaMandateService,
    { getClient: () => ({}) } as unknown as StripeGateway,
    { reconcileAfterPlanChange: jest.fn().mockResolvedValue([]) } as never,
    {
      removePendingForTenant: jest.fn().mockResolvedValue(0),
    } as unknown as PlatformSepaDebitsService,
  );
  return { service, audit, issueBestEffort };
}

describe('BillingSaasService', () => {
  afterEach(() => jest.useRealTimers());

  // ============================== recordManualPayment =====================

  it('recordManualPayment extiende desde el fin de periodo futuro y acumula los días (con Stripe)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-02T10:00:00Z'));
    const admin = buildAdmin();
    const periodEnd = new Date('2026-08-01T00:00:00Z');
    admin.tenantSubscription.findUnique.mockResolvedValue({
      currentPeriodEnd: periodEnd,
      // Tiene Stripe → el crédito manual SÍ se acumula (el webhook lo sumará).
      stripeSubscriptionId: 'sub_x',
      plan: { slug: 'starter', name: 'Starter' },
      tenant: { status: 'active' },
    });
    const { service, issueBestEffort } = buildService(admin);

    const dto = await service.recordManualPayment({
      tenantId: TENANT,
      provider: 'bank_transfer',
      amount: 58,
      currency: 'EUR',
      durationMonths: 2,
    });

    // El pago cubre [fin actual, fin actual + 2 meses].
    const createData = admin.tenantSubscriptionPayment.create.mock.calls[0]![0].data;
    expect(createData.periodStart).toEqual(periodEnd);
    expect(createData.periodEnd).toEqual(new Date('2026-10-01T00:00:00Z'));
    expect(createData.status).toBe('paid');
    expect(createData.planSlug).toBe('starter');

    // La suscripción avanza y ACUMULA el crédito manual (61 días de ago+sep).
    const updateData = admin.tenantSubscription.update.mock.calls[0]![0].data;
    expect(updateData.currentPeriodEnd).toEqual(new Date('2026-10-01T00:00:00Z'));
    expect(updateData.status).toBe('active');
    expect(updateData.manualExtensionDays).toEqual({ increment: 61 });

    // Factura del SaaS best-effort + DTO mapeado.
    expect(issueBestEffort).toHaveBeenCalledWith('pay-1');
    expect(dto.amount).toBe(58);
    expect(dto.periodEnd).toBe('2026-10-01T00:00:00.000Z');
  });

  it('recordManualPayment SIN Stripe extiende el periodo pero NO acumula crédito', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-02T10:00:00Z'));
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue({
      currentPeriodEnd: new Date('2026-08-01T00:00:00Z'),
      stripeSubscriptionId: null, // sin Stripe → no hay webhook que pise el periodo
      plan: { slug: 'starter', name: 'Starter' },
      tenant: { status: 'active' },
    });
    const { service } = buildService(admin);

    await service.recordManualPayment({
      tenantId: TENANT,
      provider: 'cash',
      amount: 49,
      currency: 'EUR',
      durationMonths: 2,
    });

    const updateData = admin.tenantSubscription.update.mock.calls[0]![0].data;
    // El periodo se extiende (verdad absoluta), pero el acumulador NO crece
    // (si no, al vincularse a Stripe se le regalaría ese tiempo ya consumido).
    expect(updateData.currentPeriodEnd).toEqual(new Date('2026-10-01T00:00:00Z'));
    expect(updateData.manualExtensionDays).toEqual({ increment: 0 });
  });

  it('recordManualPayment con la suscripción vencida cuenta desde la fecha DEBIDA (no desde hoy); si no cubre hoy sigue past_due', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-02T10:00:00Z'));
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue({
      currentPeriodEnd: new Date('2026-06-01T00:00:00Z'), // vencida hace un mes
      plan: { slug: 'starter', name: 'Starter' },
      tenant: { status: 'active' },
    });
    const { service } = buildService(admin);

    await service.recordManualPayment({
      tenantId: TENANT,
      provider: 'cash',
      amount: 29,
      currency: 'EUR',
      durationMonths: 1,
    });

    const createData = admin.tenantSubscriptionPayment.create.mock.calls[0]![0].data;
    // base = currentPeriodEnd (1 jun): el pago cubre el mes debido [1 jun, 1 jul),
    // NO se cuenta desde hoy (no regala el mes impagado ni deja hueco).
    expect(createData.periodStart).toEqual(new Date('2026-06-01T00:00:00Z'));
    expect(createData.periodEnd).toEqual(new Date('2026-07-01T00:00:00Z'));
    // El nuevo fin (1 jul) es anterior a hoy (2 jul) → sigue past_due (pago parcial).
    const updateData = admin.tenantSubscription.update.mock.calls[0]![0].data;
    expect(updateData.status).toBe('past_due');
  });

  it('recordManualPayment ajusta el desbordamiento de fin de mes (31 ene + 1 mes → 28 feb)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-15T00:00:00Z'));
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue({
      currentPeriodEnd: new Date('2026-01-31T12:00:00Z'),
      plan: { slug: 'pro', name: 'Pro' },
      tenant: { status: 'active' },
    });
    const { service } = buildService(admin);

    await service.recordManualPayment({
      tenantId: TENANT,
      provider: 'other',
      amount: 99,
      currency: 'EUR',
      durationMonths: 1,
    });

    const createData = admin.tenantSubscriptionPayment.create.mock.calls[0]![0].data;
    const end = createData.periodEnd as Date;
    // 2026 no es bisiesto → 28 de febrero, no 3 de marzo.
    expect(end.getMonth()).toBe(1);
    expect(end.getDate()).toBe(28);
  });

  it('recordManualPayment sin suscripción lanza 404', async () => {
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue(null);
    const { service } = buildService(admin);

    await expect(
      service.recordManualPayment({
        tenantId: TENANT,
        provider: 'cash',
        amount: 10,
        currency: 'EUR',
        durationMonths: 1,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // La suscripción se busca DENTRO del claim atómico (tras el advisory
    // lock, para no decidir con datos que otra petición concurrente podría
    // haber cambiado) → $transaction sí se invoca, pero ninguna escritura.
    expect(admin.tenantSubscriptionPayment.create).not.toHaveBeenCalled();
    expect(admin.tenantSubscription.update).not.toHaveBeenCalled();
  });

  // ============================ syncSubscriptionFromStripe ================

  const stripeSyncArgs = {
    stripeSubscriptionId: 'sub_123',
    stripeCustomerId: 'cus_123',
    tenantIdHint: TENANT,
    status: 'active',
    currentPeriodStart: Math.floor(new Date('2026-07-01T00:00:00Z').getTime() / 1000),
    currentPeriodEnd: Math.floor(new Date('2026-08-01T00:00:00Z').getTime() / 1000),
    cancelAtPeriodEnd: false,
  };

  it('syncSubscriptionFromStripe SUMA el crédito manual al periodo de Stripe', async () => {
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: TENANT,
      manualExtensionDays: 30,
    });
    const { service, audit } = buildService(admin);

    await service.syncSubscriptionFromStripe(stripeSyncArgs);

    const data = admin.tenantSubscription.update.mock.calls[0]![0].data;
    // periodo efectivo = fecha de Stripe + 30 días de crédito manual.
    expect(data.currentPeriodEnd).toEqual(
      new Date(new Date('2026-08-01T00:00:00Z').getTime() + 30 * DAY),
    );
    expect(data.status).toBe('active');
    expect(audit).toHaveBeenCalled();
  });

  it('syncSubscriptionFromStripe sin crédito manual usa la fecha de Stripe tal cual y mapea el status', async () => {
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: TENANT,
      manualExtensionDays: 0,
    });
    const { service } = buildService(admin);

    await service.syncSubscriptionFromStripe({ ...stripeSyncArgs, status: 'past_due' });

    const data = admin.tenantSubscription.update.mock.calls[0]![0].data;
    expect(data.currentPeriodEnd).toEqual(new Date('2026-08-01T00:00:00Z'));
    expect(data.status).toBe('past_due');
  });

  it('syncSubscriptionFromStripe con tenant no resoluble no toca la BD', async () => {
    const admin = buildAdmin();
    admin.tenantSubscription.findUnique.mockResolvedValue(null); // lookup por subId
    admin.tenantSubscription.findFirst.mockResolvedValue(null); // lookup por customer
    const { service, audit } = buildService(admin);

    await service.syncSubscriptionFromStripe({ ...stripeSyncArgs, tenantIdHint: null });

    expect(admin.tenantSubscription.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  // ========================== recordStripeInvoiceFromWebhook ==============

  type StripeInvoiceArg = Parameters<BillingSaasService['recordStripeInvoiceFromWebhook']>[0];

  function stripeInvoice(overrides: Record<string, unknown> = {}): StripeInvoiceArg {
    return {
      id: 'in_123',
      customer: 'cus_123',
      status: 'paid',
      amount_paid: 2999,
      amount_due: 2999,
      total: 2999,
      currency: 'eur',
      description: null,
      lines: { data: [] },
      period_start: Math.floor(new Date('2026-07-01T00:00:00Z').getTime() / 1000),
      period_end: Math.floor(new Date('2026-08-01T00:00:00Z').getTime() / 1000),
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
      hosted_invoice_url: 'https://stripe.example/inv',
      invoice_pdf: null,
      ...overrides,
    } as unknown as StripeInvoiceArg;
  }

  function withResolvableTenant(admin: AdminMock): void {
    // resolveTenantId → por customer (findFirst); luego el include del plan.
    admin.tenantSubscription.findFirst.mockResolvedValue({ tenantId: TENANT });
    admin.tenantSubscription.findUnique.mockResolvedValue({
      plan: { slug: 'pro', name: 'Pro' },
      tenant: { status: 'active' },
    });
  }

  it('registra un pago de Stripe nuevo (céntimos→euros) y emite la factura del SaaS', async () => {
    const admin = buildAdmin();
    withResolvableTenant(admin);
    admin.tenantSubscriptionPayment.create.mockResolvedValue(paymentRow({ status: 'paid' }));
    const { service, issueBestEffort } = buildService(admin);

    await service.recordStripeInvoiceFromWebhook(stripeInvoice());

    const data = admin.tenantSubscriptionPayment.create.mock.calls[0]![0].data;
    expect(data.provider).toBe('stripe');
    expect(data.externalId).toBe('in_123');
    expect(data.amount).toBe(29.99);
    expect(data.currency).toBe('EUR');
    expect(data.planSlug).toBe('pro');
    expect(issueBestEffort).toHaveBeenCalledWith('pay-1');
  });

  it('es idempotente: si el external_id ya existe, actualiza en vez de crear (y no re-factura)', async () => {
    const admin = buildAdmin();
    withResolvableTenant(admin);
    admin.tenantSubscriptionPayment.findFirst.mockResolvedValue({
      id: 'pay-existing',
      status: 'paid',
    });
    const { service, issueBestEffort } = buildService(admin);

    await service.recordStripeInvoiceFromWebhook(stripeInvoice());

    expect(admin.tenantSubscriptionPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'pay-existing' } }),
    );
    expect(admin.tenantSubscriptionPayment.create).not.toHaveBeenCalled();
    expect(issueBestEffort).not.toHaveBeenCalled();
  });

  it('un cobro que había fallado y ahora se cobra sí se factura', async () => {
    const admin = buildAdmin();
    withResolvableTenant(admin);
    admin.tenantSubscriptionPayment.findFirst.mockResolvedValue({
      id: 'pay-failed',
      status: 'failed',
      firstFailedAt: new Date(),
      recoveredAt: null,
    });
    const { service, issueBestEffort } = buildService(admin);

    await service.recordStripeInvoiceFromWebhook(stripeInvoice());

    expect(issueBestEffort).toHaveBeenCalledWith('pay-failed');
  });

  it('con tenant no resoluble no registra nada', async () => {
    const admin = buildAdmin();
    admin.tenantSubscription.findFirst.mockResolvedValue(null);
    admin.tenantSubscription.findUnique.mockResolvedValue(null);
    const { service } = buildService(admin);

    await service.recordStripeInvoiceFromWebhook(stripeInvoice());

    expect(admin.tenantSubscriptionPayment.create).not.toHaveBeenCalled();
    expect(admin.tenantSubscriptionPayment.update).not.toHaveBeenCalled();
  });

  it('una race del create (índice único) se traga sin lanzar', async () => {
    const admin = buildAdmin();
    withResolvableTenant(admin);
    admin.tenantSubscriptionPayment.create.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    const { service, issueBestEffort } = buildService(admin);

    await expect(service.recordStripeInvoiceFromWebhook(stripeInvoice())).resolves.toBeUndefined();
    expect(issueBestEffort).not.toHaveBeenCalled();
  });

  it('un pago no cobrado (status open) se registra sin emitir factura del SaaS', async () => {
    const admin = buildAdmin();
    withResolvableTenant(admin);
    admin.tenantSubscriptionPayment.create.mockResolvedValue(paymentRow({ status: 'open' }));
    const { service, issueBestEffort } = buildService(admin);

    await service.recordStripeInvoiceFromWebhook(stripeInvoice({ status: 'open' }));

    expect(admin.tenantSubscriptionPayment.create).toHaveBeenCalled();
    expect(issueBestEffort).not.toHaveBeenCalled();
  });
});

describe('BillingSaasService.setBillingMode — cancelación en Stripe', () => {
  function build(stripe: { cancel: jest.Mock; retrieve: jest.Mock }) {
    const admin = buildAdmin() as AdminMock & {
      tenantSubscriptionAddon: { updateMany: jest.Mock; count: jest.Mock };
    };
    admin.tenantSubscriptionAddon = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    admin.tenantSubscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      stripeSubscriptionId: 'sub_live',
      billingMode: 'stripe',
      status: 'active',
      currentPeriodStart: new Date('2026-06-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
      manualExtensionDays: 0,
    });
    const service = new BillingSaasService(
      {} as unknown as PrismaService,
      admin as unknown as PrismaAdminService,
      { write: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService,
      {} as unknown as PlatformInvoicesService,
      {} as unknown as PlatformCouponsService,
      {
        hasActiveMandate: jest.fn().mockResolvedValue(true),
      } as unknown as PlatformSepaMandateService,
      {
        getClient: () => ({ subscriptions: stripe }),
        isConfigured: () => true,
      } as unknown as StripeGateway,
      { reconcileAfterPlanChange: jest.fn().mockResolvedValue([]) } as never,
      {
        removePendingForTenant: jest.fn().mockResolvedValue(0),
      } as unknown as PlatformSepaDebitsService,
    );
    return { service, admin };
  }

  it('si Stripe no confirma la cancelación, no cambia el modo (evita el doble cobro)', async () => {
    const stripe = {
      cancel: jest.fn().mockRejectedValue(new Error('connection reset')),
      retrieve: jest.fn().mockResolvedValue({ status: 'active' }),
    };
    const { service, admin } = build(stripe);
    await expect(service.setBillingMode(TENANT, 'manual')).rejects.toMatchObject({
      response: { code: 'stripe_cancel_failed' },
    });
    expect(admin.tenantSubscription.update).not.toHaveBeenCalled();
    expect(admin.tenantSubscriptionAddon.updateMany).not.toHaveBeenCalled();
  });

  it('una suscripción ya cancelada o inexistente en Stripe deja seguir', async () => {
    for (const stripe of [
      {
        cancel: jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('x'), { code: 'resource_missing' })),
        retrieve: jest.fn(),
      },
      {
        cancel: jest.fn().mockRejectedValue(new Error('already canceled')),
        retrieve: jest.fn().mockResolvedValue({ status: 'canceled' }),
      },
    ]) {
      const { service, admin } = build(stripe);
      await service.setBillingMode(TENANT, 'sepa');
      const data = admin.tenantSubscription.update.mock.calls[0]![0].data;
      expect(data).toMatchObject({ stripeSubscriptionId: null, billingMode: 'sepa' });
      // El cliente de Stripe se conserva.
      expect(data).not.toHaveProperty('stripeCustomerId');
      // Los extras que cobraba Stripe pasan a manual.
      expect(admin.tenantSubscriptionAddon.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: TENANT, billingMode: 'stripe' },
          data: expect.objectContaining({ billingMode: 'manual', stripeSubscriptionItemId: null }),
        }),
      );
    }
  });
});

describe('BillingSaasService.swapStripePlan', () => {
  it('cambia solo la línea del plan, con prorrateo, y mantiene la periodicidad que paga', async () => {
    const admin = buildAdmin() as AdminMock & { subscriptionPlan: { findUnique: jest.Mock } };
    admin.subscriptionPlan = {
      findUnique: jest.fn().mockResolvedValue({
        stripePriceId: 'price_starter_m',
        stripePriceIdYearly: 'price_starter_y',
      }),
    };
    // El ciclo que paga es el guardado en la suscripción (anual).
    admin.tenantSubscription.findUnique.mockResolvedValue({ billingCycle: 'yearly' });
    const update = jest.fn().mockResolvedValue({});
    // La línea del plan lleva un Price antiguo (se cambió el del plan): antes
    // se deducía «mensual» y el anual pasaba a mensual sin pedirlo.
    const retrieve = jest.fn().mockResolvedValue({
      items: {
        data: [
          { id: 'si_addon', price: { id: 'price_addon' }, metadata: { kind: 'addon' } },
          { id: 'si_plan', price: { id: 'price_starter_y_ANTIGUO' }, metadata: {} },
        ],
      },
    });
    const service = new BillingSaasService(
      {} as unknown as PrismaService,
      admin as unknown as PrismaAdminService,
      { write: jest.fn() } as unknown as AuditService,
      {} as unknown as PlatformInvoicesService,
      {} as unknown as PlatformCouponsService,
      {} as unknown as PlatformSepaMandateService,
      {
        getClient: () => ({ subscriptions: { retrieve, update } }),
        isConfigured: () => true,
      } as unknown as StripeGateway,
      { reconcileAfterPlanChange: jest.fn().mockResolvedValue([]) } as never,
      {
        removePendingForTenant: jest.fn().mockResolvedValue(0),
      } as unknown as PlatformSepaDebitsService,
    );
    await service.swapStripePlan({
      tenantId: TENANT,
      stripeSubscriptionId: 'sub_1',
      currentPlanId: 'plan-starter',
      plan: {
        id: 'plan-pro',
        slug: 'pro',
        stripePriceId: 'price_pro_m',
        stripePriceIdYearly: 'price_pro_y',
      },
      billingCycle: 'current',
    });
    expect(update).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        items: [{ id: 'si_plan', price: 'price_pro_y' }],
        proration_behavior: 'create_prorations',
        metadata: expect.objectContaining({ planId: 'plan-pro', billingCycle: 'yearly' }),
      }),
    );
  });
});

describe('BillingSaasService.changePlanSelfService (solo la periodicidad)', () => {
  function build(sub: Record<string, unknown>) {
    const plan = {
      id: 'plan-pro',
      slug: 'pro',
      isActive: true,
      isPublic: true,
      includedUnits: null,
      maxUnits: null,
      maxFacilities: null,
      maxUsers: null,
      stripePriceId: 'price_pro_m',
      stripePriceIdYearly: 'price_pro_y',
    };
    const admin = {
      tenantSubscription: { findUnique: jest.fn().mockResolvedValue(sub), update: jest.fn() },
      subscriptionPlan: { findUnique: jest.fn().mockResolvedValue(plan) },
    };
    const audit = { write: jest.fn().mockResolvedValue(undefined) };
    const service = new BillingSaasService(
      {} as unknown as PrismaService,
      admin as unknown as PrismaAdminService,
      audit as unknown as AuditService,
      {} as unknown as PlatformInvoicesService,
      {} as unknown as PlatformCouponsService,
      {} as unknown as PlatformSepaMandateService,
      { getClient: () => ({}), isConfigured: () => true } as unknown as StripeGateway,
      { reconcileAfterPlanChange: jest.fn() } as never,
      {
        removePendingForTenant: jest.fn().mockResolvedValue(0),
      } as unknown as PlatformSepaDebitsService,
    );
    jest.spyOn(service as never, 'assertNotExempt' as never).mockResolvedValue(undefined as never);
    const swap = jest.spyOn(service, 'swapStripePlan').mockResolvedValue(undefined);
    jest
      .spyOn(service, 'getCurrentSubscription')
      .mockResolvedValue({ billingCycle: 'monthly' } as never);
    return { service, swap, audit, admin };
  }
  const monthly = {
    id: 'sub-1',
    planId: 'plan-pro',
    stripeSubscriptionId: 'sub_stripe',
    currentPeriodStart: new Date('2026-11-01T00:00:00Z'),
    currentPeriodEnd: new Date('2026-12-01T00:00:00Z'),
  };
  const meta = { ipAddress: null, userAgent: null } as never;

  it('pasa de mensual a anual en el mismo plan sin tocar el plan en la base de datos', async () => {
    const { service, swap, audit, admin } = build(monthly);
    const res = await service.changePlanSelfService({
      tenantId: TENANT,
      userId: 'user-1',
      planId: 'plan-pro',
      billingCycle: 'yearly',
      meta,
    });
    expect(swap).toHaveBeenCalledWith(
      expect.objectContaining({ billingCycle: 'yearly', currentPlanId: 'plan-pro' }),
    );
    // Solo se guarda el ciclo (el plan no cambia).
    expect(admin.tenantSubscription.update).toHaveBeenCalledWith({
      where: { tenantId: expect.any(String) },
      data: { billingCycle: 'yearly' },
    });
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'saas_billing.billing_cycle_changed',
        changes: expect.objectContaining({ from: 'monthly', to: 'yearly' }),
      }),
    );
    expect(res.billingCycle).toBe('yearly');
  });

  it('mismo plan y misma periodicidad: «ya estás en ese plan»', async () => {
    const { service, swap } = build(monthly);
    await expect(
      service.changePlanSelfService({
        tenantId: TENANT,
        userId: 'user-1',
        planId: 'plan-pro',
        billingCycle: 'monthly',
        meta,
      }),
    ).rejects.toMatchObject({ response: { code: 'already_on_plan' } });
    expect(swap).not.toHaveBeenCalled();
  });

  it('sin Stripe: lo gestiona soporte', async () => {
    const { service } = build({ ...monthly, stripeSubscriptionId: null });
    await expect(
      service.changePlanSelfService({
        tenantId: TENANT,
        userId: 'user-1',
        planId: 'plan-pro',
        billingCycle: 'yearly',
        meta,
      }),
    ).rejects.toMatchObject({ response: { code: 'manual_plan_change' } });
  });
});
