import webpush from 'web-push';

import { ContractEndingSoonCron } from '../src/modules/contracts/contract-ending-soon.cron';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Aviso push al inquilino cuando su contrato está a punto de vencer: lo manda
 * el listener de `domain.contract_ending_soon` (cron `contracts.ending-soon`),
 * en su idioma, una sola vez por contrato y solo si no se renueva solo.
 */
describe('Portal: push de contrato que vence pronto (e2e)', () => {
  let app: INestApplication;
  let send: jest.SpyInstance;

  beforeAll(async () => {
    // Claves VAPID solo para esta suite (en el resto de e2e el push está apagado).
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    await cleanupTestTenants();
    app = await createTestApp();
  });

  beforeEach(() => {
    send = jest.spyOn(webpush, 'sendNotification').mockResolvedValue({} as never);
  });
  afterEach(() => send.mockRestore());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  });

  /** Pushes enviados a un endpoint concreto (el cron mira todos los negocios). */
  async function pushesTo(
    endpoint: string,
    wait = 3000,
  ): Promise<{ title: string; body: string; url: string }[]> {
    const deadline = Date.now() + wait;
    for (;;) {
      const found = send.mock.calls
        .filter((c) => (c[0] as { endpoint: string }).endpoint === endpoint)
        .map((c) => JSON.parse(c[1] as string) as { title: string; body: string; url: string });
      if (found.length > 0 || Date.now() > deadline) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async function setup(suffix: string, opts: { locale: 'es' | 'en'; autoRenew: boolean }) {
    const owner = await registerVerifiedUser(app, suffix);
    const email = `${suffix}-${Date.now()}@e2e.local`;
    const customerId = await createCustomer(app, owner.accessToken, { email });
    const { contractId } = await signedContractFor(app, owner.accessToken, { id: customerId });
    const admin = app.get(PrismaAdminService);
    const endDate = new Date(Date.now() + 10 * 86_400_000);
    endDate.setUTCHours(0, 0, 0, 0);
    await admin.contract.update({
      where: { id: contractId },
      data: { endDate, autoRenew: opts.autoRenew, endingSoonNotifiedAt: null },
    });
    await admin.customer.update({ where: { id: customerId }, data: { locale: opts.locale } });
    const endpoint = `https://push.example.com/ending-${suffix}-${Date.now()}`;
    await admin.pushSubscription.create({
      data: {
        tenantId: owner.tenantId,
        customerId,
        endpoint,
        p256dh: 'p256dh',
        auth: 'auth',
      },
    });
    return { endpoint, contractId };
  }

  it('avisa una vez, en el idioma del inquilino y con enlace a sus contratos', async () => {
    const { endpoint, contractId } = await setup('cendpush', { locale: 'en', autoRenew: false });
    const cron = app.get(ContractEndingSoonCron);
    await cron.run();
    const pushes = await pushesTo(endpoint);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.title).toBe('Your contract ends soon');
    expect(pushes[0]!.body).toMatch(/^Your rental of unit C/);
    expect(pushes[0]!.url).toBe('/portal/consume?tab=contratos');

    const admin = app.get(PrismaAdminService);
    const c = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(c.endingSoonNotifiedAt).not.toBeNull();

    // Una segunda pasada no lo repite.
    send.mockClear();
    await cron.run();
    expect(await pushesTo(endpoint, 800)).toHaveLength(0);
  });

  it('no avisa si el contrato se renueva solo', async () => {
    const { endpoint } = await setup('cendauto', { locale: 'es', autoRenew: true });
    await app.get(ContractEndingSoonCron).run();
    expect(await pushesTo(endpoint, 1000)).toHaveLength(0);
  });
});
