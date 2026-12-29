import { getQueueToken } from '@nestjs/bullmq';
import request from 'supertest';

import { AccessIntegrationsService } from '../src/modules/access/access-integrations.service';
import {
  type AutomationJobData,
  AutomationsService,
} from '../src/modules/automations/automations.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { DunningService } from '../src/modules/dunning/dunning.service';
import { PaymentRetryService } from '../src/modules/payments/payment-retry.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { JOB_DUNNING_EXECUTE_ACTION, QUEUE_AUTOMATIONS } from '../src/modules/queues/queues.module';
import { SepaAutomationService } from '../src/modules/sepa/sepa-automation.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { buildN43 } from './helpers/n43';
import { futureCollectionDate } from './helpers/platform-sepa';
import { reachCollectionDate } from './helpers/sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { BankStatementDetailDto } from '@storageos/shared';
import type { Queue } from 'bullmq';

const DAY = 86_400_000;

/**
 * El banco cobró un adeudo que no se pudo aplicar a su factura: mientras no se
 * aplique o se resuelva, no se le reclama al inquilino.
 */
describe('Adeudo cobrado sin aplicar: no se reclama (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let dunning: DunningService;
  let token: string;
  let tenantId: string;

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  interface Case {
    customerId: string;
    contractId: string;
    invoice: string;
    rem: string;
    item: string;
  }

  /** Factura vencida de un contrato con su adeudo cobrado sin aplicar. */
  async function unappliedCase(name: string): Promise<Case> {
    const customerId = await createCustomer(app, token, {
      email: `unapplied-${name}-${Date.now()}@e2e.local`,
    });
    await http()
      .post('/sepa/mandates')
      .set(auth())
      .send({
        customerId,
        iban: 'ES7921000813610123456789',
        signedOutside: true,
        signedAt: '2026-01-15',
      })
      .expect(201);
    const { contractId } = await signedContractFor(app, token, { id: customerId });
    const invoice = await overdueInvoice(customerId, contractId);
    const r = await http()
      .post('/sepa/remittances')
      .set(auth())
      .send({
        name: `Remesa ${name}`,
        collectionDate: futureCollectionDate(20),
        invoiceIds: [invoice],
      })
      .expect(201);
    const rem = r.body.id as string;
    await reachCollectionDate(app, rem);
    await admin.sepaRemittance.update({
      where: { id: rem },
      data: { status: 'confirmed', confirmedAt: new Date() },
    });
    const row = await admin.sepaRemittanceItem.findFirstOrThrow({ where: { remittanceId: rem } });
    await admin.sepaRemittanceItem.update({ where: { id: row.id }, data: { status: 'unapplied' } });
    return { customerId, contractId, invoice, rem, item: row.id };
  }

  async function overdueInvoice(customerId: string, contractId: string): Promise<string> {
    const id = await createDraftInvoice(app, token, customerId, { unitPrice: 100 });
    await http().post(`/invoices/${id}/issue`).set(auth()).expect(200);
    await admin.invoice.update({
      where: { id },
      data: { contractId, status: 'overdue', dueDate: new Date(Date.now() - 10 * DAY) },
    });
    return id;
  }

  const resolve = (c: Case) =>
    http()
      .post(`/sepa/remittances/${c.rem}/items/${c.item}/resolve`)
      .set(auth())
      .expect((r) => expect([200, 201]).toContain(r.status));

  const schedule = (
    invoiceId: string,
    actionType: 'email_reminder' | 'access_block' | 'late_fee',
  ) =>
    admin.dunningAction.create({
      data: { tenantId, invoiceId, actionType, scheduledFor: new Date(Date.now() - 1000) },
    });

  const run = (actionId: string) =>
    dunning.handleJob(JOB_DUNNING_EXECUTE_ACTION, { tenantId, actionId });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    dunning = app.get(DunningService);
    const owner = await registerVerifiedUser(app, 'unapplied');
    await setTenantPlan(owner.slug, 'pro');
    token = owner.accessToken;
    tenantId = owner.tenantId;
    await ensureDefaultSeries(app, token);
    await admin.tenant.update({
      where: { id: tenantId },
      data: {
        lateFeeEnabled: true,
        lateFeeType: 'percentage',
        lateFeeValue: 5,
        collectionsEnabled: true,
        autoChargeOnIssue: true,
        autoChargeRetryEnabled: true,
      },
    });
    await http()
      .put('/sepa/settings')
      .set(auth())
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: 'ES9121000418450200051332',
        creditorAddress: 'Calle Mayor 1',
        creditorPostalCode: '28001',
        creditorCity: 'Madrid',
        enabled: true,
      })
      .expect(200);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('el escalado se aplaza sin perderse y sigue cuando se resuelve', async () => {
    const c = await unappliedCase('escalado');
    const cut = jest.spyOn(app.get(AccessIntegrationsService), 'suspendForDunning');
    const actions = [
      await schedule(c.invoice, 'email_reminder'),
      await schedule(c.invoice, 'late_fee'),
      await schedule(c.invoice, 'access_block'),
    ];
    for (const a of actions) await run(a.id);
    const after = await admin.dunningAction.findMany({ where: { invoiceId: c.invoice } });
    expect(after).toHaveLength(3);
    for (const a of after) {
      expect(a.status).toBe('scheduled');
      expect(a.scheduledFor.getTime()).toBeGreaterThan(Date.now());
    }
    expect(cut).not.toHaveBeenCalled();
    expect(await admin.invoice.count({ where: { lateFeeForInvoiceId: c.invoice } })).toBe(0);

    await resolve(c);
    for (const a of actions) await run(a.id);
    const done = await admin.dunningAction.findMany({ where: { invoiceId: c.invoice } });
    expect(done.map((a) => a.status)).toEqual(['executed', 'executed', 'executed']);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(await admin.invoice.count({ where: { lateFeeForInvoiceId: c.invoice } })).toBe(1);
  });

  it('una factura emitida no pasa a vencida mientras tanto', async () => {
    const c = await unappliedCase('vencida');
    await admin.invoice.update({ where: { id: c.invoice }, data: { status: 'issued' } });
    await dunning.dailyTick();
    const status = async () =>
      (await admin.invoice.findUniqueOrThrow({ where: { id: c.invoice } })).status;
    expect(await status()).toBe('issued');
    await resolve(c);
    await dunning.dailyTick();
    expect(await status()).toBe('overdue');
  });

  it('a mano: ni recordar, ni recargo, ni expediente, ni cobrar otra vez, y dice por qué', async () => {
    const c = await unappliedCase('manual');
    const remind = () =>
      http()
        .post('/invoices/bulk/remind')
        .set(auth())
        .send({ ids: [c.invoice] })
        .expect(200);
    const lateFee = () => http().post(`/invoices/${c.invoice}/late-fee`).set(auth());
    const openCase = () =>
      http().post('/collections').set(auth()).send({ contractId: c.contractId });
    const reminded = await remind();
    expect(reminded.body.succeeded).toEqual([]);
    expect(reminded.body.failed[0]).toMatchObject({ error: 'sepa_debit_unapplied' });
    expect(reminded.body.failed[0].message).toContain('Remesa manual');
    expect((await lateFee().expect(409)).body.code).toBe('sepa_debit_unapplied');
    expect((await openCase().expect(409)).body.code).toBe('sepa_debit_unapplied');
    const charge = await http()
      .post(`/payments/invoices/${c.invoice}/charge`)
      .set(auth())
      .send({})
      .expect(409);
    expect(charge.body.code).toBe('sepa_debit_unapplied');

    // Las pantallas lo explican: la factura, Deudores y «Hoy».
    const invoice = await http().get(`/invoices/${c.invoice}`).set(auth()).expect(200);
    expect(invoice.body.collection).toMatchObject({ unappliedDebit: true, inRemittance: false });
    const arrears = await http().get('/arrears').set(auth()).expect(200);
    const row = (arrears.body.rows as { customerId: string }[]).find(
      (x) => x.customerId === c.customerId,
    );
    expect(row).toMatchObject({
      paymentInFlight: 'unapplied',
      invoices: [{ id: c.invoice, unappliedDebit: true }],
    });
    const today = await http().get('/dashboard/today').set(auth()).expect(200);
    const item = (today.body.invoicesOverdue.items as { id: string; note: string }[]).find(
      (x) => x.id === c.invoice,
    );
    expect(item?.note).toBe('Adeudo cobrado sin aplicar');

    // Con otra factura vencida sí se le reclama, pero solo esa.
    await overdueInvoice(c.customerId, c.contractId);
    const again = await http().get('/arrears').set(auth()).expect(200);
    expect(
      (again.body.rows as { customerId: string; paymentInFlight: string | null }[]).find(
        (x) => x.customerId === c.customerId,
      )?.paymentInFlight,
    ).toBeNull();
    const opened = await openCase().expect(201);
    expect(
      await admin.delinquencyCase.findUniqueOrThrow({ where: { id: opened.body.id } }),
    ).toMatchObject({ debtSnapshot: 12_100 });

    // Registrar un cobro a mano sigue pudiéndose: es una forma de resolverlo.
    await resolve(c);
    expect((await remind()).body.succeeded).toEqual([c.invoice]);
    await lateFee().expect(200);
  });

  it('un expediente ya abierto no avanza ni se cierra solo', async () => {
    const c = await unappliedCase('expediente');
    await admin.sepaRemittanceItem.update({ where: { id: c.item }, data: { status: 'failed' } });
    const opened = await http()
      .post('/collections')
      .set(auth())
      .send({ contractId: c.contractId })
      .expect(201);
    await admin.sepaRemittanceItem.update({ where: { id: c.item }, data: { status: 'unapplied' } });
    const overlock = () =>
      http()
        .post(`/collections/${opened.body.id}/overlock`)
        .set(auth())
        .send({ priorNotice: 'Se le llamó por teléfono' });
    expect((await overlock().expect(409)).body.code).toBe('sepa_debit_unapplied');
    const detail = await http().get(`/collections/${opened.body.id}`).set(auth()).expect(200);
    expect(detail.body.status).toBe('open');
    await resolve(c);
    await overlock().expect((r) => expect([200, 201]).toContain(r.status));
  });

  it('el reintento de cobro automático ni lo intenta', async () => {
    const c = await unappliedCase('reintento');
    await admin.paymentMethod.create({
      data: {
        tenantId,
        customerId: c.customerId,
        type: 'card',
        gateway: 'stripe',
        gatewayTokenEncrypted: 'x',
        last4: '4242',
        isDefault: true,
      },
    });
    const charge = jest
      .spyOn(app.get(PaymentsService), 'chargeInvoice')
      .mockRejectedValue(new Error('sin pasarela'));
    const tried = () => charge.mock.calls.some(([a]) => a.invoiceId === c.invoice);
    await app.get(PaymentRetryService).runRetries();
    expect(tried()).toBe(false);
    await resolve(c);
    await app.get(PaymentRetryService).runRetries();
    expect(tried()).toBe(true);
  });

  it.each([
    ['sin retraso', 0],
    ['con retraso', 60],
  ])(
    'una automatización de impago %s espera y al resolverse escribe una vez',
    async (_, delayMinutes) => {
      const c = await unappliedCase(`regla${delayMinutes}`);
      const templates = await http().get('/message-templates').set(auth()).expect(200);
      const rule = await admin.automationRule.create({
        data: {
          tenantId,
          name: 'Impago',
          trigger: 'invoice_overdue',
          actionType: 'send_email',
          delayMinutes,
          templateId: (templates.body as { id: string; code: string }[]).find(
            (t) => t.code === 'invoice_overdue_email',
          )!.id,
        },
      });
      const service = app.get(AutomationsService);
      const queue = app.get<Queue>(getQueueToken(QUEUE_AUTOMATIONS));
      const add = jest.spyOn(queue, 'add').mockResolvedValue(undefined as never);
      const event = {
        tenantId,
        entityType: 'invoice' as const,
        entityId: c.invoice,
        customerId: c.customerId,
        scope: {},
      };
      // Los trabajos de esta regla, en el orden en que se encolan.
      const jobs = () =>
        add.mock.calls
          .map(([, data, opts]) => ({ data: data as AutomationJobData, opts }))
          .filter((j) => j.data.ruleId === rule.id);
      const runs = () => admin.automationRun.findMany({ where: { ruleId: rule.id } });
      const sent = () =>
        admin.communication.count({ where: { tenantId, source: `automation:${rule.id}` } });
      const waitingUntilTomorrow = async () => {
        const [row, ...others] = await runs();
        expect(others).toEqual([]);
        expect(row).toMatchObject({ status: 'pending', errorMessage: null, finishedAt: null });
        expect(row!.scheduledFor!.getTime() - Date.now()).toBeGreaterThan(DAY - 60_000);
        expect(row!.scheduledFor!.getTime() - Date.now()).toBeLessThanOrEqual(DAY);
      };

      await service.onInvoiceOverdue(event);
      // Tres días seguidos sin resolver.
      for (let day = 1; day <= 3; day += 1) {
        await service.runJob(jobs().at(-1)!.data);
        expect(jobs()).toHaveLength(day + 1);
        expect(jobs().at(-1)!.opts).toEqual({ delay: DAY });
        await waitingUntilTomorrow();
        expect(await sent()).toBe(0);
      }
      // El aviso repetido mientras espera no añade otro trabajo ni otra fila.
      await service.onInvoiceOverdue(event);
      expect(jobs()).toHaveLength(4);

      await resolve(c);
      await service.runJob(jobs().at(-1)!.data);
      await service.runJob(jobs().at(-1)!.data);
      expect(await sent()).toBe(1);
      expect(await runs()).toEqual([
        expect.objectContaining({ status: 'succeeded', scheduledFor: null }),
      ]);
      await admin.automationRule.delete({ where: { id: rule.id } });
    },
  );

  it('el ingreso del banco no la da por cobrada solo; a mano sí, y dice por qué', async () => {
    const c = await unappliedCase('conciliar');
    const { invoiceNumber } = await admin.invoice.findUniqueOrThrow({ where: { id: c.invoice } });
    // Otra factura del mismo importe y sin adeudo: esa sí se concilia sola.
    const other = await overdueInvoice(c.customerId, c.contractId);
    const otherNumber = (await admin.invoice.findUniqueOrThrow({ where: { id: other } }))
      .invoiceNumber;
    await http()
      .put('/bank-statements/settings')
      .set(auth())
      .send({ autoReconcile: true })
      .expect(200);
    const importFile = async (reference: string) => {
      const r = await http()
        .post('/bank-statements/import')
        .set(auth())
        .send({ filename: `${reference}.n43`, content: buildN43('00000000012100', reference) })
        .expect(201);
      return r.body as { autoMatchedCount: number; statements: { id: string }[] };
    };
    const detail = async (id: string) =>
      (await http().get(`/bank-statements/${id}`).set(auth()).expect(200))
        .body as BankStatementDetailDto;

    const mine = await importFile(invoiceNumber);
    expect(mine.autoMatchedCount).toBe(0);
    const statement = await detail(mine.statements[0]!.id);
    const credit = statement.transactions.find((t) => t.type === 'credit')!;
    expect(credit.status).toBe('pending');
    // Ni sola ni sumada con otras.
    expect(
      credit.suggestions.flatMap((s) => s.invoiceIds ?? [s.invoiceId]).includes(c.invoice),
    ).toBe(false);
    expect(statement.unappliedDebits).toContainEqual({
      invoiceId: c.invoice,
      invoiceNumber,
      customerName: expect.any(String),
      amountPending: 121,
      remittanceId: c.rem,
      remittanceName: 'Remesa conciliar',
    });
    expect((await importFile(otherNumber)).autoMatchedCount).toBe(1);

    // A mano se puede: queda cobrada y el adeudo sigue por resolver.
    await http()
      .post(`/bank-statements/transactions/${credit.id}/match`)
      .set(auth())
      .send({ invoiceId: c.invoice })
      .expect((r) => expect([200, 201]).toContain(r.status));
    expect((await admin.invoice.findUniqueOrThrow({ where: { id: c.invoice } })).status).toBe(
      'paid',
    );
    expect(
      await admin.sepaRemittanceItem.findUniqueOrThrow({ where: { id: c.item } }),
    ).toMatchObject({ status: 'unapplied', unappliedResolvedAt: null });

    // Resuelto el adeudo, su factura vuelve a conciliarse sola.
    const d = await unappliedCase('conciliar-resuelto');
    await resolve(d);
    const number = (await admin.invoice.findUniqueOrThrow({ where: { id: d.invoice } }))
      .invoiceNumber;
    expect((await importFile(number)).autoMatchedCount).toBe(1);
  });

  it('se recuerda al equipo cada 7 días, agrupado, hasta que se resuelven', async () => {
    const automation = app.get(SepaAutomationService);
    const resolveAll = () =>
      admin.sepaRemittanceItem.updateMany({
        where: { tenantId, status: 'unapplied', unappliedResolvedAt: null },
        data: { unappliedResolvedAt: new Date() },
      });
    await resolveAll();
    const notices = () =>
      admin.notification.findMany({
        where: { tenantId, type: 'sepa.item_unapplied' },
        orderBy: { createdAt: 'asc' },
      });
    const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
    const confirmedAt = (rem: string, n: number) =>
      admin.sepaRemittance.update({ where: { id: rem }, data: { confirmedAt: daysAgo(n) } });
    const lastSent = (n: number) =>
      admin.securityAlertState.update({
        where: { kind_identifier: { kind: 'sepa_unapplied', identifier: tenantId } },
        data: { lastSentAt: daysAgo(n) },
      });
    const a = await unappliedCase('aviso-uno');
    const b = await unappliedCase('aviso-dos');

    // Recién registrada ya salió su aviso: aún no se recuerda.
    await automation.notifyUnapplied();
    expect(await notices()).toHaveLength(0);

    // Pasados 7 días, uno solo con los dos, aunque lo repasen dos réplicas.
    await confirmedAt(a.rem, 7);
    await Promise.all([automation.notifyUnapplied(), automation.notifyUnapplied()]);
    await automation.notifyUnapplied();
    const first = await notices();
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toContain('2 adeudos SEPA cobrados siguen sin aplicar');
    expect(first[0]!.body).toContain('«Remesa aviso-uno», «Remesa aviso-dos»');
    expect(first[0]!.link).toBe('/sepa-remittances');

    await lastSent(6);
    await automation.notifyUnapplied();
    expect(await notices()).toHaveLength(1);

    // Resuelto uno, el siguiente recordatorio solo cuenta el que queda.
    await resolve(b);
    await lastSent(7);
    await automation.notifyUnapplied();
    const second = await notices();
    expect(second).toHaveLength(2);
    expect(second[1]!.title).toContain('1 adeudo SEPA cobrado sigue sin aplicar');
    expect(second[1]!.link).toBe(`/sepa-remittances/${a.rem}`);

    // Resueltos todos, deja de salir.
    await resolve(a);
    await lastSent(30);
    await automation.notifyUnapplied();
    expect(await notices()).toHaveLength(2);
  });

  it('un corte de acceso ya hecho no se deshace', async () => {
    const c = await unappliedCase('corte');
    const action = await admin.dunningAction.create({
      data: {
        tenantId,
        invoiceId: c.invoice,
        actionType: 'access_block',
        status: 'executed',
        scheduledFor: new Date(),
        executedAt: new Date(),
        result: { accessBlocked: true },
      },
    });
    await dunning.dailyTick();
    const after = await admin.dunningAction.findUniqueOrThrow({ where: { id: action.id } });
    expect(after).toMatchObject({
      status: 'executed',
      supersededAt: null,
      result: { accessBlocked: true },
    });
  });
});
