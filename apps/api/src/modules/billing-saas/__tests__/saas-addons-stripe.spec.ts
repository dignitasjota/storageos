import { BadGatewayException } from '@nestjs/common';

import { SaasAddonsService } from '../saas-addons.service';

/**
 * Extras cobrados por Stripe, con Stripe simulado (nada sale a la red):
 * M12 (extra mensual en una suscripción anual), M13 («Volver a manual» sin
 * prorrateo) y la cantidad que solo se guarda si Stripe la acepta.
 */
describe('SaasAddonsService · extras en Stripe', () => {
  const periodEnd = new Date(Date.now() + 10 * 86_400_000);
  function setup(row: Record<string, unknown>, sub: Record<string, unknown>) {
    const stripe = {
      subscriptionItems: {
        del: jest.fn().mockResolvedValue({}),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
    const admin = {
      tenantSubscriptionAddon: {
        findFirst: jest.fn().mockResolvedValue(row),
        update: jest.fn().mockResolvedValue({}),
      },
      tenantSubscription: { findUnique: jest.fn().mockResolvedValue(sub) },
    };
    const gateway = { getClient: () => stripe, isConfigured: () => true };
    const service = new SaasAddonsService(
      admin as never,
      {} as never,
      gateway as never,
      {} as never,
      { emit: jest.fn() } as never,
      {
        sync: jest.fn().mockResolvedValue(false),
        status: jest.fn().mockResolvedValue(null),
        startApplying: jest.fn(),
      } as never,
    );
    jest.spyOn(service, 'billingSummary').mockResolvedValue({} as never);
    return { service, stripe, admin };
  }
  const addon = {
    id: 'ad1',
    slug: 'x',
    name: 'Extra',
    feature: null,
    isSystem: false,
    priceMonthly: 10,
    stripePriceId: 'price_1',
    stripeProductId: 'prod_1',
    priceTiers: null,
    planSlugs: [],
    maxQuantity: null,
  };

  it('«Volver a manual» quita la línea sin prorrateo y cobra desde el fin del periodo', async () => {
    const { service, stripe, admin } = setup(
      {
        id: 'ta1',
        addonId: 'ad1',
        billingMode: 'stripe',
        stripeSubscriptionItemId: 'si_1',
        suspendedAt: null,
        priceMonthly: 10,
        quantity: 1,
        addon,
      },
      { currentPeriodEnd: periodEnd },
    );
    await service.setBillingMode('t1', 'ta1', 'manual');
    expect(stripe.subscriptionItems.del).toHaveBeenCalledWith('si_1', {
      proration_behavior: 'none',
    });
    expect(admin.tenantSubscriptionAddon.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ billingMode: 'manual', nextChargeAt: periodEnd }),
      }),
    );
  });

  it('no pasa a Stripe un extra mensual si la suscripción es anual', async () => {
    const { service, stripe } = setup(
      {
        id: 'ta1',
        addonId: 'ad1',
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
        suspendedAt: null,
        priceMonthly: 10,
        quantity: 1,
        addon,
      },
      { stripeSubscriptionId: 'sub_1', billingCycle: 'yearly' },
    );
    await expect(service.setBillingMode('t1', 'ta1', 'stripe')).rejects.toMatchObject({
      response: { code: 'addon_yearly_subscription' },
    });
    expect(stripe.subscriptionItems.create).not.toHaveBeenCalled();
  });

  it('si Stripe rechaza la línea nueva: 502 y sigue en cobro manual', async () => {
    const { service, stripe, admin } = setup(
      {
        id: 'ta1',
        addonId: 'ad1',
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
        suspendedAt: null,
        priceMonthly: 10,
        quantity: 1,
        addon,
      },
      { stripeSubscriptionId: 'sub_1', billingCycle: 'monthly' },
    );
    jest
      .spyOn(service as unknown as { addonDues: () => Promise<Map<string, unknown>> }, 'addonDues')
      .mockResolvedValue(new Map());
    stripe.subscriptionItems.create.mockRejectedValue(new Error('No such price'));
    await expect(service.setBillingMode('t1', 'ta1', 'stripe')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(admin.tenantSubscriptionAddon.update).not.toHaveBeenCalled();
  });

  it('cambiar la cantidad en Stripe: si Stripe falla, no se guarda nada', async () => {
    const { service, stripe, admin } = setup(
      {
        id: 'ta1',
        addonId: 'ad1',
        billingMode: 'stripe',
        stripeSubscriptionItemId: 'si_1',
        suspendedAt: null,
        cancelledAt: null,
        priceMonthly: 10,
        quantity: 1,
        addon,
      },
      { plan: { slug: 'pro', tenantFeatures: [] } },
    );
    jest
      .spyOn(service as unknown as { planContext: () => Promise<unknown> }, 'planContext')
      .mockResolvedValue({ planSlug: 'pro' });
    stripe.subscriptionItems.update.mockRejectedValue(new Error('Stripe caído'));
    await expect(service.updateAssignment('t1', 'ta1', { quantity: 2 })).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(admin.tenantSubscriptionAddon.update).not.toHaveBeenCalled();
  });

  it('con cobros vencidos no se pasa a Stripe (la deuda no se borra)', async () => {
    const { service, stripe } = setup(
      {
        id: 'ta1',
        addonId: 'ad1',
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
        suspendedAt: null,
        priceMonthly: 10,
        quantity: 1,
        addon,
      },
      { stripeSubscriptionId: 'sub_1', billingCycle: 'monthly' },
    );
    jest
      .spyOn(service as unknown as { addonDues: () => Promise<Map<string, unknown>> }, 'addonDues')
      .mockResolvedValue(new Map([['ta1', { overdue: { amount: 20, periods: 2 } }]]));
    await expect(service.setBillingMode('t1', 'ta1', 'stripe')).rejects.toMatchObject({
      response: { code: 'addon_payment_due' },
    });
    expect(stripe.subscriptionItems.create).not.toHaveBeenCalled();
  });
});
