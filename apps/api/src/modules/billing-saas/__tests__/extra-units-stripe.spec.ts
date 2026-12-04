import { Prisma } from '@storageos/database';

import { SaasAddonsService } from '../saas-addons.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { StripeGateway } from '../../payments/stripe.gateway';
import type { PlanLimitsService } from '../../plan-limits/plan-limits.service';
import type { CatalogPriceHistoryService } from '../catalog-price-history.service';

const TENANT = '019e3d20-bbbb-7c2f-bf37-6511065b9fc5';
const dec = (n: number) => new Prisma.Decimal(n);

/**
 * «Trasteros de más» del plan Basic con la cuota por Stripe (revisión de
 * Planes, G2): tras subir el precio por trastero, la línea ya enlazada lleva el
 * Price antiguo. Antes se buscaba por el Price de hoy, no se encontraba y se
 * creaba otra: se cobraban las dos.
 */
describe('SaasAddonsService.syncExtraUnits con Stripe', () => {
  function build(opts: {
    linkedItem: string | null;
    rowPrice: number;
    catalogPrice: number;
    /** `tenant_subscriptions.extra_unit_price` (decisión 14); por defecto el de la fila. */
    frozen?: number | null;
    /** Importe que lleva hoy la línea enlazada en Stripe (céntimos). */
    linkedCents?: number;
  }) {
    const addon = {
      id: 'addon-units',
      slug: 'addon-extra-units',
      name: 'Trasteros de más',
      priceMonthly: dec(opts.catalogPrice),
      stripePriceId: 'price_NUEVO',
      stripeProductId: 'prod_units',
    };
    const row = {
      id: 'row-1',
      tenantId: TENANT,
      addonId: addon.id,
      quantity: 10,
      priceMonthly: dec(opts.rowPrice),
      billingMode: opts.linkedItem ? 'stripe' : 'manual',
      stripeSubscriptionItemId: opts.linkedItem,
      suspendedAt: null,
      nextChargeAt: null,
    };
    const admin = {
      tenantSubscription: {
        findUnique: jest.fn().mockResolvedValue({
          billingMode: 'stripe',
          stripeSubscriptionId: 'sub_1',
          extraUnitPrice:
            opts.frozen === undefined
              ? dec(opts.rowPrice)
              : opts.frozen === null
                ? null
                : dec(opts.frozen),
          plan: { includedUnits: 19 },
          tenant: { billingExempt: false, deletedAt: null },
        }),
      },
      subscriptionAddon: {
        findUnique: jest
          .fn()
          .mockImplementation(({ where }: { where: { id?: string } }) =>
            Promise.resolve(where.id ? { stripeProductId: addon.stripeProductId } : addon),
          ),
      },
      tenantSubscriptionAddon: {
        findUnique: jest.fn().mockImplementation(() => Promise.resolve({ ...row })),
        update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          Object.assign(row, data);
          return Promise.resolve({ ...row });
        }),
        create: jest.fn(),
      },
      // 30 trasteros con 19 incluidos → 11 de más.
      unit: { count: jest.fn().mockResolvedValue(30) },
    };
    const stripe = {
      subscriptionItems: {
        list: jest.fn().mockResolvedValue({
          data: opts.linkedItem
            ? [
                { id: 'si_plan', price: { id: 'price_plan' }, metadata: {} },
                {
                  id: opts.linkedItem,
                  price: {
                    id: 'price_VIEJO',
                    product: 'prod_units',
                    unit_amount: opts.linkedCents ?? Math.round(opts.rowPrice * 100),
                  },
                  metadata: { kind: 'addon', tenantAddonId: 'row-1' },
                },
              ]
            : [{ id: 'si_plan', price: { id: 'price_plan' }, metadata: {} }],
        }),
        update: jest.fn().mockResolvedValue({ id: opts.linkedItem }),
        create: jest.fn().mockResolvedValue({ id: 'si_new' }),
        del: jest.fn(),
      },
      prices: { create: jest.fn() },
      products: { create: jest.fn() },
    };
    const gateway = {
      getClient: () => stripe,
      isConfigured: () => true,
    } as unknown as StripeGateway;
    const service = new SaasAddonsService(
      admin as unknown as PrismaAdminService,
      {} as PlanLimitsService,
      gateway,
      {} as CatalogPriceHistoryService,
      { emit: jest.fn() } as never,
      {
        sync: jest.fn().mockResolvedValue(false),
        status: jest.fn().mockResolvedValue(null),
        startApplying: jest.fn(),
      } as never,
    );
    return { service, stripe, admin };
  }

  it('cambia la cantidad de la línea enlazada aunque lleve el Price anterior', async () => {
    const { service, stripe } = build({
      linkedItem: 'si_units_VIEJO',
      rowPrice: 1,
      catalogPrice: 1.2,
    });
    await service.syncExtraUnits(TENANT);
    expect(stripe.subscriptionItems.update).toHaveBeenCalledWith(
      'si_units_VIEJO',
      expect.objectContaining({ quantity: 11 }),
    );
    expect(stripe.subscriptionItems.create).not.toHaveBeenCalled();
  });

  it('una línea nueva lleva el precio congelado de la fila, no el del catálogo', async () => {
    const { service, stripe } = build({ linkedItem: null, rowPrice: 1, catalogPrice: 1.2 });
    await service.syncExtraUnits(TENANT);
    expect(stripe.subscriptionItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        quantity: 11,
        price_data: expect.objectContaining({ unit_amount: 100, product: 'prod_units' }),
      }),
    );
  });

  it('con el precio del catálogo usa su Price', async () => {
    const { service, stripe } = build({ linkedItem: null, rowPrice: 1.2, catalogPrice: 1.2 });
    await service.syncExtraUnits(TENANT);
    expect(stripe.subscriptionItems.create).toHaveBeenCalledWith(
      expect.objectContaining({ price: 'price_NUEVO', quantity: 11 }),
    );
  });

  it('decisión 14: la fila y la línea toman el precio congelado en la suscripción', async () => {
    // La fila se recreó al precio de hoy (1,20) pero la suscripción conserva 1 €.
    const { service, stripe, admin } = build({
      linkedItem: 'si_units',
      rowPrice: 1.2,
      catalogPrice: 1.2,
      frozen: 1,
      linkedCents: 120,
    });
    await service.syncExtraUnits(TENANT);
    expect(admin.tenantSubscriptionAddon.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { priceMonthly: dec(1) } }),
    );
    expect(stripe.subscriptionItems.update).toHaveBeenCalledWith(
      'si_units',
      expect.objectContaining({
        quantity: 11,
        price_data: expect.objectContaining({ unit_amount: 100, product: 'prod_units' }),
      }),
    );
  });

  it('sin precio congelado en la suscripción vale el del catálogo', async () => {
    const { service, stripe } = build({
      linkedItem: null,
      rowPrice: 1,
      catalogPrice: 1.2,
      frozen: null,
    });
    await service.syncExtraUnits(TENANT);
    expect(stripe.subscriptionItems.create).toHaveBeenCalledWith(
      expect.objectContaining({ price: 'price_NUEVO', quantity: 11 }),
    );
  });
});
