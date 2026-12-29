import request from 'supertest';

import { AutomationsService } from '../src/modules/automations/automations.service';
import { CommunicationsService } from '../src/modules/communications/communications.service';
import { DataRetentionService } from '../src/modules/data-retention/data-retention.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { DomainEventPayload } from '../src/modules/automations/domain-events';
import type { INestApplication } from '@nestjs/common';

/**
 * Un hecho, un mensaje: el evento repetido y el trabajo repetido no vuelven a
 * escribir; lo programado se ve; el plan se comprueba también al enviar.
 */
describe('Automatizaciones: sin duplicados y con lo programado a la vista (e2e)', () => {
  let app: INestApplication;
  let automations: AutomationsService;
  let admin: PrismaAdminService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    automations = app.get(AutomationsService);
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function setup(prefix: string, delayMinutes: number) {
    const owner = await registerVerifiedUser(app, prefix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const me = await request(app.getHttpServer()).get('/auth/me').set(auth).expect(200);
    const tenantId = me.body.tenant.id as string;
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${prefix}-${Date.now()}@e2e.local`,
    });
    const tpls = (await request(app.getHttpServer()).get('/message-templates').set(auth)).body as {
      id: string;
      code: string;
    }[];
    // La regla se crea después del inquilino: su alta no la dispara.
    const rule = await request(app.getHttpServer())
      .post('/automations')
      .set(auth)
      .send({
        name: prefix,
        trigger: 'customer_created',
        actionType: 'send_email',
        templateId: tpls.find((t) => t.code === 'welcome_email')!.id,
        delayMinutes,
      })
      .expect(201);
    const ruleId = rule.body.id as string;
    const event: DomainEventPayload = {
      tenantId,
      entityType: 'customer',
      entityId: customerId,
      customerId,
      scope: {},
    };
    const job = {
      ...event,
      ruleId,
      trigger: 'customer_created' as const,
      entityType: 'customer',
      recipientEmail: null,
      recipientPhone: null,
      customerId,
      leadId: null,
    };
    return { slug: owner.slug, auth, tenantId, ruleId, event, job };
  }

  const sent = (tenantId: string, ruleId: string) =>
    admin.communication.count({ where: { tenantId, source: `automation:${ruleId}` } });
  const runs = (tenantId: string, ruleId: string) =>
    admin.automationRun.findMany({ where: { tenantId, ruleId } });

  async function until(check: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('no llegó a cumplirse');
  }

  it('el mismo trabajo repetido, también a la vez, escribe una sola vez', async () => {
    const s = await setup('autodupjob', 60);
    await automations.runJob(s.job);
    await automations.runJob(s.job);
    expect(await sent(s.tenantId, s.ruleId)).toBe(1);

    const other = await setup('autodupjob2', 60);
    await Promise.all([automations.runJob(other.job), automations.runJob(other.job)]);
    expect(await sent(other.tenantId, other.ruleId)).toBe(1);
  });

  it('el mismo hecho emitido dos veces escribe una sola vez', async () => {
    const s = await setup('autodupevt', 0);
    await automations.onCustomerCreated(s.event);
    await automations.onCustomerCreated(s.event);
    await until(async () => (await runs(s.tenantId, s.ruleId)).some((r) => r.finishedAt));
    await new Promise((r) => setTimeout(r, 1000));
    expect(await sent(s.tenantId, s.ruleId)).toBe(1);
    expect(await runs(s.tenantId, s.ruleId)).toHaveLength(1);
  });

  it('un fallo después de crear el mensaje no lo repite al reintentar', async () => {
    const s = await setup('autoretry', 60);
    const communications = app.get(CommunicationsService);
    const real = communications.enqueue.bind(communications);
    const spy = jest.spyOn(communications, 'enqueue').mockImplementationOnce(async (args) => {
      await real(args);
      throw new Error('corte');
    });
    // El mensaje quedó creado: cuenta como enviado y no se repite.
    await automations.runJob(s.job);
    await automations.runJob(s.job);
    spy.mockRestore();
    expect(await sent(s.tenantId, s.ruleId)).toBe(1);
    expect(await runs(s.tenantId, s.ruleId)).toEqual([
      expect.objectContaining({ status: 'succeeded', errorMessage: null }),
    ]);
  });

  it('si el proceso muere tras crear el mensaje, la repetición lo da por enviado', async () => {
    const s = await setup('autocrash', 60);
    await automations.runJob(s.job);
    await admin.automationRun.updateMany({
      where: { tenantId: s.tenantId, ruleId: s.ruleId },
      data: { status: 'pending', communicationId: null, finishedAt: null },
    });
    await automations.runJob(s.job);
    expect(await sent(s.tenantId, s.ruleId)).toBe(1);
    expect(await runs(s.tenantId, s.ruleId)).toEqual([
      expect.objectContaining({ status: 'succeeded' }),
    ]);
  });

  it('un fallo antes de crear el mensaje no lo pierde', async () => {
    const s = await setup('autolost', 60);
    const communications = app.get(CommunicationsService);
    const spy = jest.spyOn(communications, 'enqueue').mockRejectedValueOnce(new Error('caído'));
    await expect(automations.runJob(s.job)).rejects.toThrow('caído');
    spy.mockRestore();
    await automations.runJob(s.job);
    expect(await sent(s.tenantId, s.ruleId)).toBe(1);
    expect(await runs(s.tenantId, s.ruleId)).toHaveLength(1);
  });

  it('lo programado se ve, y al llegar su hora es la misma fila', async () => {
    const s = await setup('autosched', 60);
    await automations.onCustomerCreated(s.event);
    const list = await request(app.getHttpServer()).get('/automations/runs').set(s.auth);
    expect(list.body).toEqual([
      expect.objectContaining({ status: 'pending', scheduledFor: expect.any(String) }),
    ]);
    expect(new Date(list.body[0].scheduledFor).getTime()).toBeGreaterThan(Date.now() + 3_000_000);

    await automations.runJob({ ...s.job, runId: list.body[0].id });
    expect(await runs(s.tenantId, s.ruleId)).toEqual([
      expect.objectContaining({ id: list.body[0].id, status: 'succeeded', scheduledFor: null }),
    ]);
  });

  it('si al enviar el plan ya no incluye las automatizaciones, se descarta', async () => {
    const s = await setup('autoplan', 60);
    await automations.onCustomerCreated(s.event);
    await setTenantPlan(s.slug, 'free');
    await automations.runJob(s.job);
    expect(await sent(s.tenantId, s.ruleId)).toBe(0);
    expect(await runs(s.tenantId, s.ruleId)).toEqual([
      expect.objectContaining({
        status: 'skipped',
        errorMessage: 'el plan ya no incluye las automatizaciones',
      }),
    ]);
  });

  it('el historial antiguo se borra y lo programado se conserva', async () => {
    const s = await setup('autoret', 60);
    const old = new Date(Date.now() - 400 * 86_400_000);
    const base = {
      tenantId: s.tenantId,
      ruleId: s.ruleId,
      trigger: 'customer_created' as const,
      entityType: 'customer',
      entityId: s.event.entityId,
      startedAt: old,
    };
    await admin.automationRun.create({ data: { ...base, status: 'succeeded' } });
    const waiting = await admin.automationRun.create({
      data: { ...base, status: 'pending', scheduledFor: new Date(Date.now() + 86_400_000) },
    });
    await app.get(DataRetentionService).runCleanup();
    expect((await runs(s.tenantId, s.ruleId)).map((r) => r.id)).toEqual([waiting.id]);
  });
});
