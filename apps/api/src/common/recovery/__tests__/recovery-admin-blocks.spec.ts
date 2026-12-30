/* eslint-disable @typescript-eslint/no-explicit-any -- dobles genéricos */
import { AdminCommsService } from '../../../modules/admin/admin-comms.service';
import { AdminTenantLifecycleService } from '../../../modules/admin/admin-tenant-lifecycle.service';
import { AdminTenantsService } from '../../../modules/admin/admin-tenants.service';
import { AdminTodayService } from '../../../modules/admin/admin-today.service';
import { PlatformAnnouncementsService } from '../../../modules/admin/platform-announcements.service';
import { PlatformNpsService } from '../../../modules/admin/platform-nps.service';
import { SalesDemoService } from '../../../modules/admin/sales/sales-demo.service';
import { SalesSellingService } from '../../../modules/admin/sales/sales-selling.service';
import { TenantLifecycleEmailsService } from '../../../modules/admin/tenant-lifecycle-emails.service';
import { BillingSaasService } from '../../../modules/billing-saas/billing-saas.service';
import { CatalogPriceChangesService } from '../../../modules/billing-saas/catalog-price-changes.service';
import { InstallmentPaymentService } from '../../../modules/billing-saas/installment-payment.service';
import { PlatformCouponsService } from '../../../modules/billing-saas/platform-coupons.service';
import { PlatformSepaRemittanceService } from '../../../modules/billing-saas/platform-sepa/platform-sepa-remittance.service';
import { QuoteOfferAcceptanceService } from '../../../modules/billing-saas/quote-offers/quote-offer-acceptance.service';
import { SaasAddonsService } from '../../../modules/billing-saas/saas-addons.service';
import { SaasCancelRequestService } from '../../../modules/billing-saas/saas-cancel-request.service';
import { SelfPlanChangeService } from '../../../modules/billing-saas/self-plan-change.service';
import { SepaMandateTiersService } from '../../../modules/billing-saas/sepa-mandate-tiers.service';
import { CampaignAutomationsService } from '../../../modules/campaigns/campaign-automations.service';
import { CampaignsService } from '../../../modules/campaigns/campaigns.service';
import { WinbackService } from '../../../modules/campaigns/winback.service';
import { ReviewsService } from '../../../modules/reviews/reviews.service';

/**
 * Cada bloqueo de recuperación corta antes de escribir o encolar nada. Los
 * servicios se montan con un doble que anota todas las llamadas.
 */

const WRITE =
  /(^|\.)(create|createMany|update|updateMany|upsert|delete|deleteMany|add|addBulk|enqueue|write|record|send|sendRendered|\$executeRaw)$/;

const ID = '00000000-0000-4000-8000-000000000001';

const TENANT = {
  id: ID,
  name: 'Negocio',
  slug: 'negocio',
  status: 'suspended',
  deletedAt: null,
  billingExempt: false,
  trialEndsAt: null,
};

function fake(): { root: any; calls: string[] } {
  const calls: string[] = [];
  const returns: Record<string, unknown> = {
    'tenantSubscription.findUnique': { stripeSubscriptionId: 'sub_1', status: 'active' },
    'tenant.findUnique': TENANT,
    'tenantSubscriptionAddon.findUnique': { id: ID, tenantId: ID, addon: {}, tenant: {} },
    'platformSepaRemittanceItem.findUnique': { tenantId: ID },
  };
  const node = (path: string): any =>
    new Proxy(function () {}, {
      get: (_t, prop) => {
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        return node(path ? `${path}.${String(prop)}` : String(prop));
      },
      apply: (_t, _this, args) => {
        calls.push(path);
        if (path === 'get') return 'http://localhost';
        if (path.endsWith('withTenant') || path.endsWith('$transaction')) {
          const [fn] = args;
          return typeof fn === 'function' ? Promise.resolve(fn(node(''))) : Promise.all(fn);
        }
        const key = path.split('.').slice(-2).join('.');
        return Promise.resolve(returns[key] ?? null);
      },
    });
  return { root: node(''), calls };
}

type Ctor = new (...args: any[]) => any;
type Case = [string, Ctor, string, unknown[]];

const meta = { superAdminId: ID, reason: 'x' };

/** Deben responder 503 `recovery_blocked`. */
const BLOCKED: Case[] = [
  ['crear la demo', SalesDemoService, 'create', [ID]],
  ['reiniciar la demo', SalesDemoService, 'resetNow', [ID]],
  ['reiniciar la demo (noche)', SalesDemoService, 'resetNow', [null]],
  ['reenviar valoración', ReviewsService, 'resend', [ID, ID]],
  ['pedir reseña en Google', ReviewsService, 'requestGoogleReview', [ID, ID]],
  ['crear y enviar valoración', ReviewsService, 'createAndSend', [{ tenantId: ID }]],
  ['enviar anuncio', PlatformAnnouncementsService, 'send', [ID, null, meta]],
  ['reanudar anuncio', PlatformAnnouncementsService, 'resume', [ID, meta]],
  ['reenviar anuncio', PlatformAnnouncementsService, 'resendMissing', [ID, meta]],
  ['prueba de anuncio', PlatformAnnouncementsService, 'testSend', [ID, meta]],
  ['anuncio directo', AdminCommsService, 'broadcast', [{}, meta]],
  ['entregar anuncio', AdminCommsService, 'deliverAnnouncement', [ID, meta]],
  ['reenviar fallidos', AdminCommsService, 'resendFailed', [ID, meta]],
  ['reanudar pendientes', AdminCommsService, 'resumePending', [ID, meta]],
  ['prueba (comms)', AdminCommsService, 'sendAnnouncementTest', [{}]],
  ['reactivar', AdminTenantsService, 'reactivate', [ID, meta]],
  ['eximir', AdminTenantsService, 'setBillingExempt', [ID, true, meta]],
  ['finalizar prueba', AdminTenantsService, 'endTrial', [ID, meta]],
  ['ampliar prueba', AdminTenantsService, 'extendTrial', [ID, { ...meta, days: 7 }]],
  ['cambiar plan', AdminTenantsService, 'changePlan', [ID, { ...meta, planSlug: 'pro' }]],
  ['deshacer baja', AdminTenantLifecycleService, 'undoCancel', [ID, 'x', meta]],
  ['corregir incoherencia', AdminTenantLifecycleService, 'fixConsistency', [ID, 'x', meta]],
  ['cobrar extra', AdminTodayService, 'chargeAddon', [ID, 'cash', meta]],
  ['pago por plazos', InstallmentPaymentService, 'record', [ID, {}, meta]],
  ['pago manual', BillingSaasService, 'recordManualPayment', [{ tenantId: ID }]],
  ['anular pago', BillingSaasService, 'voidManualPayment', [{ tenantId: ID }]],
  ['devolución TPV', BillingSaasService, 'recordGatewayRefund', [{ tenantId: ID }]],
  ['asignar cupón', PlatformCouponsService, 'assignToTenant', [ID, 'X', { source: 'manual' }]],
  ['cambio de precio', CatalogPriceChangesService, 'applyTarget', [{}, { tenantId: ID }, true]],
  ['reincluir en remesas', PlatformSepaRemittanceService, 'reinclude', [ID]],
  ['adeudo devuelto', PlatformSepaRemittanceService, 'markBounced', [ID]],
  ['aceptar propuesta', QuoteOfferAcceptanceService, 'accept', [ID, ID, {}]],
  ['retirar baja', SaasCancelRequestService, 'withdraw', [ID, ID, {}]],
  ['anular cambio de plan', SelfPlanChangeService, 'cancelScheduled', [{ tenantId: ID }]],
];

/** Procesos que se saltan el envío o el negocio sin fallar. */
const SKIPPED: Array<[...Case, unknown]> = [
  ['demo nocturna', SalesDemoService, 'nightlyReset', [], false],
  ['recordatorios de reseñas', ReviewsService, 'sendReminders', [], { reminded: 0 }],
  ['reseñas anuales', ReviewsService, 'requestYearly', [], { requested: 0 }],
  ['campañas programadas', CampaignsService, 'dispatchScheduled', [], 0],
  ['campañas atascadas', CampaignsService, 'resumeStale', [], 0],
  ['entrega de campaña', CampaignsService, 'deliver', [ID, ID], undefined],
  ['win-back', WinbackService, 'runForTenant', [ID], { sent: 0, secondSent: 0 }],
  ['campañas automáticas', CampaignAutomationsService, 'runForTenant', [ID, 'anniversary'], 0],
  ['recordatorio NPS', PlatformNpsService, 'sendReminders', [], 0],
  ['NPS continua', PlatformNpsService, 'runContinuous', [], 0],
  ['anuncios programados', PlatformAnnouncementsService, 'runScheduled', [], 0],
  ['anuncios atascados', PlatformAnnouncementsService, 'resumeStuck', [], 0],
  ['tramos SEPA', SepaMandateTiersService, 'sync', [ID], false],
  ['tramos SEPA programados', SepaMandateTiersService, 'applyScheduled', [ID, {}], false],
  ['inicio de tramos', SepaMandateTiersService, 'startApplying', [ID], undefined],
  ['trasteros de más', SaasAddonsService, 'syncExtraUnits', [ID], false],
  ['cambio programado', SelfPlanChangeService, 'applyOne', [{ tenantId: ID }], 'skipped'],
  ['prueba vencida', TenantLifecycleEmailsService, 'expireOneTrial', [{ id: ID }, false, 0], 0],
];

function build(Service: Ctor) {
  const { root, calls } = fake();
  return { service: new Service(...Array(30).fill(root)), calls };
}

const writes = (calls: string[]) => calls.filter((c) => WRITE.test(c));

describe('bloqueos de administración en recuperación', () => {
  const previous = process.env.RECOVERY_WORKER_MODE;
  afterEach(() => {
    if (previous === undefined) delete process.env.RECOVERY_WORKER_MODE;
    else process.env.RECOVERY_WORKER_MODE = previous;
  });

  it.each(BLOCKED)('%s: 503 sin escribir', async (_n, Service, method, args) => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    const { service, calls } = build(Service);
    await expect(service[method](...args)).rejects.toMatchObject({
      status: 503,
      response: { code: 'recovery_blocked' },
    });
    expect(writes(calls)).toEqual([]);
  });

  it.each(BLOCKED)('%s: en modo normal no se bloquea', async (_n, Service, method, args) => {
    process.env.RECOVERY_WORKER_MODE = 'false';
    const { service } = build(Service);
    const error = await service[method](...args).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as any)?.response?.code).not.toBe('recovery_blocked');
  });

  it.each(SKIPPED)('%s: se salta sin escribir', async (_n, Service, method, args, expected) => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    const { service, calls } = build(Service);
    await expect(service[method](...args)).resolves.toEqual(expected);
    expect(writes(calls)).toEqual([]);
  });

  it.each(SKIPPED)('%s: en modo normal se ejecuta', async (_n, Service, method, args) => {
    process.env.RECOVERY_WORKER_MODE = 'false';
    const { service, calls } = build(Service);
    await service[method](...args).catch(() => undefined);
    expect(calls.filter((c) => c !== 'get').length).toBeGreaterThan(0);
  });

  it('el comercial no gasta el tope de ampliación de una cuenta con Stripe', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    const { root, calls } = fake();
    const service = new (SalesSellingService as unknown as Ctor)(...Array(30).fill(root));
    await expect(service.extendTrial(ID, ID, { days: 7 }, {})).rejects.toMatchObject({
      status: 503,
    });
    expect(writes(calls)).toEqual([]);
  });
});
