import { ServiceUnavailableException } from '@nestjs/common';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';

import { scheduleModuleOptions } from '../../../config/scheduled-tasks';
import { AccessCredentialsService } from '../../../modules/access/access-credentials.service';
import { AccessDevicesService } from '../../../modules/access/access-devices.service';
import { AccessSweepCron } from '../../../modules/access/access-sweep.cron';
import { GatewayMaintenanceService } from '../../../modules/access/gateway/gateway-maintenance.service';
import { GatewayWatchService } from '../../../modules/access/gateway/gateway-watch.service';
import { BillingSaasService } from '../../../modules/billing-saas/billing-saas.service';
import { CatalogPriceChangesService } from '../../../modules/billing-saas/catalog-price-changes.service';
import { assertStripeSubscriptionWritableInRecovery } from '../../../modules/billing-saas/stripe-subscription-guard';
import { SepaService } from '../../../modules/sepa/sepa.service';
import { isRecoveryBlockedAccessRequest } from '../recovery-access-block';
import {
  assertRecoveryStripeSubscriptionWriteAllowed,
  assertRecoveryWriteAllowed,
} from '../recovery-charge-guard';
import { isRecoveryBlockedPublicWrite } from '../recovery-public-write-block';

const RECOVERY = { RECOVERY_WORKER_MODE: 'true' } as NodeJS.ProcessEnv;
const NORMAL = {} as NodeJS.ProcessEnv;
const saved = { ...process.env };

/** Stripe no debe ser llamado nunca en estos casos. */
function stripeSpy() {
  return {
    subscriptions: { update: jest.fn(), cancel: jest.fn(), retrieve: jest.fn() },
    subscriptionItems: { update: jest.fn(), create: jest.fn(), del: jest.fn() },
  };
}

afterEach(() => {
  process.env = { ...saved };
});

describe('guardas de recuperación: suscripciones Stripe', () => {
  it('assertRecoveryStripeSubscriptionWriteAllowed corta con 503 recovery_blocked en recuperación', () => {
    expect(() => assertRecoveryStripeSubscriptionWriteAllowed('x', RECOVERY)).toThrow(
      ServiceUnavailableException,
    );
    try {
      assertRecoveryStripeSubscriptionWriteAllowed('x', RECOVERY);
    } catch (e) {
      expect((e as ServiceUnavailableException).getResponse()).toMatchObject({
        code: 'recovery_blocked',
        statusCode: 503,
      });
    }
    expect(() => assertRecoveryStripeSubscriptionWriteAllowed('x', NORMAL)).not.toThrow();
  });

  it('el guardado asíncrono bloquea solo a tenants con suscripción Stripe, antes de cualquier escritura', async () => {
    const admin = {
      tenantSubscription: {
        findUnique: jest.fn().mockResolvedValue({ stripeSubscriptionId: 'sub_1' }),
      },
    };
    await expect(
      assertStripeSubscriptionWritableInRecovery(admin as never, 't', 'x', RECOVERY),
    ).rejects.toMatchObject({ status: 503 });
    const manual = {
      tenantSubscription: {
        findUnique: jest.fn().mockResolvedValue({ stripeSubscriptionId: null }),
      },
    };
    await expect(
      assertStripeSubscriptionWritableInRecovery(manual as never, 't', 'x', RECOVERY),
    ).resolves.toBeUndefined();
    // Modo normal: ni siquiera consulta.
    const spy = { tenantSubscription: { findUnique: jest.fn() } };
    await expect(
      assertStripeSubscriptionWritableInRecovery(spy as never, 't', 'x', NORMAL),
    ).resolves.toBeUndefined();
    expect(spy.tenantSubscription.findUnique).not.toHaveBeenCalled();
  });

  it('applyCouponToSubscription no llama a Stripe ni escribe en recuperación', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const stripe = stripeSpy();
    const svc = Object.create(BillingSaasService.prototype) as BillingSaasService &
      Record<string, unknown>;
    const update = jest.fn();
    Object.assign(svc, {
      admin: {
        tenantSubscription: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ stripeSubscriptionId: 'sub_1', billingMode: 'stripe' }),
          update,
        },
      },
      stripe,
    });
    await expect(
      svc.applyCouponToSubscription({ tenantId: 't', code: 'X', source: 'self' }),
    ).rejects.toMatchObject({ status: 503 });
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('swapStripePlan y stopAllCharging cortan antes del SDK', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const stripe = stripeSpy();
    const svc = Object.create(BillingSaasService.prototype) as BillingSaasService &
      Record<string, unknown>;
    const txn = jest.fn();
    Object.assign(svc, {
      admin: {
        tenantSubscription: {
          findUnique: jest.fn().mockResolvedValue({
            stripeSubscriptionId: 'sub_1',
            billingMode: 'stripe',
            planId: 'a',
          }),
          update: txn,
        },
        $transaction: txn,
      },
      stripe,
    });
    await expect(
      svc.swapStripePlan({
        tenantId: 't',
        stripeSubscriptionId: 'sub_1',
        currentPlanId: 'a',
        plan: { id: 'b', slug: 'b', stripePriceId: 'p', stripePriceIdYearly: null },
        billingCycle: 'monthly',
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    await expect(svc.stopAllCharging('t')).rejects.toMatchObject({ status: 503 });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(txn).not.toHaveBeenCalled();
  });

  it('setBillingMode no cancela la suscripción de Stripe en recuperación', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const stripe = stripeSpy();
    const svc = Object.create(BillingSaasService.prototype) as BillingSaasService &
      Record<string, unknown>;
    const update = jest.fn();
    Object.assign(svc, {
      admin: {
        tenantSubscription: {
          findUnique: jest.fn().mockResolvedValue({
            id: 's',
            stripeSubscriptionId: 'sub_1',
            billingMode: 'stripe',
            status: 'active',
          }),
          update,
        },
      },
      stripe,
    });
    await expect(svc.setBillingMode('t', 'manual')).rejects.toMatchObject({ status: 503 });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('el cambio de precio de catálogo no toca Stripe ni la BD en recuperación', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const svc = Object.create(CatalogPriceChangesService.prototype) as CatalogPriceChangesService &
      Record<string, unknown>;
    const stripe = stripeSpy();
    Object.assign(svc, {
      stripeGateway: { isConfigured: () => true, getClient: () => stripe },
      admin: { tenantSubscription: { update: jest.fn() } },
    });
    // swapStripePlanPrice: la guarda va antes de cualquier llamada.
    await expect(
      (
        svc as unknown as { swapStripePlanPrice: (...a: unknown[]) => Promise<unknown> }
      ).swapStripePlanPrice('sub_1', {}, false),
    ).rejects.toMatchObject({ status: 503 });
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it('crear o firmar un mandato SEPA y reenviar su enlace se bloquean antes de escribir', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const svc = Object.create(SepaService.prototype) as SepaService & Record<string, unknown>;
    const create = jest.fn();
    Object.assign(svc, {
      admin: { sepaMandate: { create, updateMany: jest.fn(), findFirst: jest.fn() } },
    });
    await expect(svc.createMandate('t', {} as never)).rejects.toMatchObject({ status: 503 });
    await expect(svc.signByToken('tok', {} as never, {} as never)).rejects.toMatchObject({
      status: 503,
    });
    await expect(svc.resendSigningLink('t', 'id')).rejects.toMatchObject({ status: 503 });
    expect(create).not.toHaveBeenCalled();
    expect(() => assertRecoveryWriteAllowed('x', RECOVERY)).toThrow(ServiceUnavailableException);
  });
});

describe('guardas de recuperación: pase de visita y acceso físico', () => {
  it('createVisitorPassForCustomer responde 503 antes de crear la credencial', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const { AccessCredentialsService: Svc } =
      await import('../../../modules/access/access-credentials.service');
    const svc = Object.create(Svc.prototype) as InstanceType<typeof Svc> & Record<string, unknown>;
    const create = jest.fn();
    Object.assign(svc, { admin: { accessCredential: { create } }, serialized: jest.fn() });
    await expect(svc.createVisitorPassForCustomer('t', 'c', {} as never)).rejects.toMatchObject({
      status: 503,
    });
    expect(create).not.toHaveBeenCalled();
    expect((svc as unknown as { serialized: jest.Mock }).serialized).not.toHaveBeenCalled();
  });

  it('gateway POST, heartbeat y GET de mantenimiento se bloquean; la configuración no', () => {
    expect(isRecoveryBlockedAccessRequest('POST', '/v1/gateway/events')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('POST', '/gateway/enrol')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('POST', '/v1/gateway/maintenance/x/ready')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('POST', '/v1/access/heartbeat')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('GET', '/v1/gateway/maintenance')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('GET', '/v1/gateway/releases/1.0/arm64')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('GET', '/v1/gateway/config')).toBe(false);
    expect(isRecoveryBlockedAccessRequest('POST', '/v1/access/verify')).toBe(false);
  });

  it('access.sweep no modifica ni caduca credenciales en recuperación', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const svc = Object.create(AccessCredentialsService.prototype) as AccessCredentialsService &
      Record<string, unknown>;
    const findMany = jest.fn();
    Object.assign(svc, { admin: { accessCredential: { findMany } } });
    await expect(svc.sweep()).resolves.toEqual({ expired: 0, revoked: 0 });
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('access.sweep y DISABLE_SCHEDULED_TASKS', () => {
  it('con DISABLE_SCHEDULED_TASKS=true el @Cron access.sweep no se registra', async () => {
    const mod = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot(scheduleModuleOptions({ DISABLE_SCHEDULED_TASKS: 'true' }))],
      providers: [
        AccessSweepCron,
        { provide: AccessCredentialsService, useValue: { sweep: jest.fn() } },
        { provide: AccessDevicesService, useValue: { checkAll: jest.fn() } },
        { provide: GatewayWatchService, useValue: { checkOffline: jest.fn() } },
        { provide: GatewayMaintenanceService, useValue: { sweep: jest.fn() } },
      ],
    }).compile();
    const app = mod.createNestApplication();
    await app.init();
    const registry = app.get(SchedulerRegistry);
    expect(registry.getCronJobs().has('access.sweep')).toBe(false);
    await app.close();
  });

  it('con DISABLE_SCHEDULED_TASKS=false el access.sweep sí se registra (control)', async () => {
    const mod = await Test.createTestingModule({
      imports: [
        ScheduleModule.forRoot(scheduleModuleOptions({ DISABLE_SCHEDULED_TASKS: 'false' })),
      ],
      providers: [
        AccessSweepCron,
        { provide: AccessCredentialsService, useValue: { sweep: jest.fn() } },
        { provide: AccessDevicesService, useValue: { checkAll: jest.fn() } },
        { provide: GatewayWatchService, useValue: { checkOffline: jest.fn() } },
        { provide: GatewayMaintenanceService, useValue: { sweep: jest.fn() } },
      ],
    }).compile();
    const app = mod.createNestApplication();
    await app.init();
    expect(app.get(SchedulerRegistry).getCronJobs().has('access.sweep')).toBe(true);
    await app.close();
  });
});

describe('endpoints públicos de escritura', () => {
  it('bloquea valoraciones, NPS, clics, aperturas de propuesta y firma de mandato', () => {
    expect(isRecoveryBlockedPublicWrite('POST', '/v1/public/reviews/abc')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('POST', '/v1/public/platform-nps/abc')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('POST', '/v1/public/support-rating/abc')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('GET', '/v1/public/campaign-click/abc')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('GET', '/v1/public/offers/1/open')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('GET', '/v1/public/sales/1/open')).toBe(true);
    expect(isRecoveryBlockedPublicWrite('POST', '/v1/public/sepa-mandates/abc/sign')).toBe(true);
    // Lecturas y baja de comunicaciones: no se cortan.
    expect(isRecoveryBlockedPublicWrite('GET', '/v1/public/reviews/abc')).toBe(false);
    expect(isRecoveryBlockedPublicWrite('POST', '/v1/public/unsubscribe/abc')).toBe(false);
  });
});

describe('envíos de campañas, reseñas y NPS en recuperación', () => {
  it('no envían campañas, win-back, reseñas ni encuestas NPS (503 antes de escribir)', async () => {
    process.env = { ...saved, RECOVERY_WORKER_MODE: 'true' };
    const { CampaignsService } = await import('../../../modules/campaigns/campaigns.service');
    const { WinbackService } = await import('../../../modules/campaigns/winback.service');
    const { ReviewsService } = await import('../../../modules/reviews/reviews.service');
    const { PlatformNpsService } = await import('../../../modules/admin/platform-nps.service');
    const write = jest.fn();
    const camp = Object.create(CampaignsService.prototype) as Record<string, unknown>;
    Object.assign(camp, { prisma: { campaign: { updateMany: write } } });
    await expect(
      (camp as unknown as { send: (...a: unknown[]) => Promise<unknown> }).send('t', 'c', {
        userId: 'u',
      }),
    ).rejects.toMatchObject({ status: 503 });
    const win = Object.create(WinbackService.prototype) as Record<string, unknown>;
    await expect(
      (win as unknown as { runNow: (...a: unknown[]) => Promise<unknown> }).runNow('t', {
        userId: 'u',
      }),
    ).rejects.toMatchObject({ status: 503 });
    const rev = Object.create(ReviewsService.prototype) as Record<string, unknown>;
    await expect(
      (rev as unknown as { request: (...a: unknown[]) => Promise<unknown> }).request({}),
    ).rejects.toMatchObject({ status: 503 });
    const nps = Object.create(PlatformNpsService.prototype) as Record<string, unknown>;
    await expect(
      (nps as unknown as { send: (...a: unknown[]) => Promise<unknown> }).send('id'),
    ).rejects.toMatchObject({ status: 503 });
    expect(write).not.toHaveBeenCalled();
  });
});
