import { randomUUID } from 'node:crypto';

import request from 'supertest';

import { AEAT_CLIENT, type AeatClient } from '../src/modules/billing/aeat-client';
import { VerifactuService } from '../src/modules/billing/verifactu.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import {
  createDraftInvoice,
  quiesceVerifactuQueue,
  recordsOf,
  waitForAeatStatus,
} from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, enableVerifactu } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type {
  SendBatchArgs,
  SendBatchResult,
} from '../src/modules/billing/aeat-client/aeat-client';
import type { INestApplication } from '@nestjs/common';

const FAULT = 'aeat_fault: Codigo[4102].El XML no cumple el esquema.';

/**
 * La AEAT devuelve el envío entero (SoapFault) si un registro está mal formado:
 * se busca por mitades, se aparta y lo demás sigue saliendo. La AEAT se
 * simula con su espera de 60 segundos; el reloj se adelanta a mano.
 */
describe('Veri*Factu: apartar el registro que tumba el lote (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let aeat: AeatClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    aeat = app.get(AEAT_CLIENT);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await quiesceVerifactuQueue(app);
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());

  function failed(args: SendBatchArgs, message: string, contentFault: boolean): SendBatchResult {
    return {
      outcome: 'failed',
      emitterTaxId: 'B12345674',
      recordCount: args.recordIds.length,
      message,
      ...(contentFault ? { contentFault: true } : {}),
      results: Object.fromEntries(
        args.recordIds.map((id) => [id, { status: 'error' as const, message }]),
      ),
    };
  }

  /**
   * Un negocio con `count` facturas esperando su turno y una AEAT simulada:
   * `bad` son las que tumban el envío que las lleva; `mode`, un fallo de todo.
   */
  async function scenario(suffix: string, count: number) {
    const owner = await registerVerifiedUser(app, suffix);
    await enableVerifactu(owner.slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    const names = new Map<string, string>();
    const sim = {
      bad: new Set<string>(),
      mode: 'ok' as 'ok' | 'fault' | 'timeout',
      calls: [] as string[],
    };
    jest.spyOn(aeat, 'sendBatch').mockImplementation(async (args) => {
      const rows = await admin.verifactuRecord.findMany({
        where: { id: { in: [...args.recordIds] } },
        select: { id: true, invoiceId: true, subsanacion: true },
      });
      const labels = args.recordIds.map((id) => {
        const r = rows.find((x) => x.id === id)!;
        return `${names.get(r.invoiceId) ?? '-'}${r.subsanacion ? "'" : ''}`;
      });
      sim.calls.push(labels.join(''));
      if (sim.mode === 'timeout') return failed(args, 'timeout', false);
      if (sim.mode === 'fault' || labels.some((l) => sim.bad.has(l))) {
        return failed(args, FAULT, true);
      }
      return {
        outcome: 'sent',
        emitterTaxId: 'B12345674',
        recordCount: args.recordIds.length,
        status: 'accepted',
        csv: `CSV-${sim.calls.length}`,
        waitSeconds: 60,
        results: Object.fromEntries(
          args.recordIds.map((id) => [id, { status: 'accepted' as const, csv: 'CSV' }]),
        ),
      };
    });
    const issue = async (): Promise<string> => {
      const id = await createDraftInvoice(app, owner.accessToken, customerId);
      await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
      return id;
    };
    // La primera sale en el momento y abre la espera de 60 segundos.
    expect(await waitForAeatStatus(app, owner.accessToken, await issue())).toBe('accepted');
    const ids: Record<string, string> = {};
    for (const name of 'ABCDE'.slice(0, count)) {
      ids[name] = await issue();
      names.set(ids[name]!, name);
    }
    sim.calls.length = 0;

    const where = {
      tenantId_emitterKey: { tenantId: owner.tenantId, emitterKey: 'self' },
    };
    const emitter = () => admin.verifactuEmitter.findUniqueOrThrow({ where });
    /** Pasa la espera (de la AEAT o del reintento) y sale el siguiente envío. */
    const next = async (): Promise<string> => {
      const before = await emitter();
      const waits = [before.nextSendAt, before.retryAt].map((d) => d?.getTime() ?? 0);
      // Nunca antes de lo que pide la AEAT.
      expect(Math.max(...waits)).toBeGreaterThan(before.updatedAt.getTime() + 50_000);
      const sent = sim.calls.length;
      expect(await app.get(VerifactuService).sendPending(owner.tenantId, null)).toMatchObject({
        submissions: 0,
      });
      expect(sim.calls).toHaveLength(sent);

      const past = new Date(Date.now() - 1_000);
      await admin.verifactuEmitter.update({
        where,
        data: { nextSendAt: past, ...(before.retryAt ? { retryAt: past } : {}) },
      });
      const run = await app.get(VerifactuService).sendPending(owner.tenantId, null);
      expect(run.submissions).toBe(1);
      return sim.calls.at(-1)!;
    };
    const statuses = async () => {
      const rows = await admin.invoice.findMany({
        where: { id: { in: Object.values(ids) } },
        select: { id: true, aeatStatus: true },
      });
      return Object.fromEntries(
        Object.entries(ids).map(([n, id]) => [n, rows.find((r) => r.id === id)!.aeatStatus]),
      );
    };
    const chain = () =>
      admin.verifactuRecord.findMany({
        where: { tenantId: owner.tenantId },
        orderBy: { chainSeq: 'asc' },
        select: { chainSeq: true, hash: true, previousHash: true, xml: true, invoiceId: true },
      });
    return { owner, auth, ids, sim, emitter, next, statuses, chain };
  }

  it('aparta los registros mal formados y el resto llega a la AEAT', async () => {
    const s = await scenario('vfisoa', 5);
    s.sim.bad = new Set(['A', 'D']);
    const chain = await s.chain();

    expect(await s.next()).toBe('ABCDE');
    expect(await s.emitter()).toMatchObject({ isolationSpan: 5 });
    // Se parte por la mitad.
    expect(await s.next()).toBe('ABC');
    expect(await s.next()).toBe('AB');
    // A falla sola tras otro fallo: aún podría ser cosa del emisor.
    expect(await s.next()).toBe('A');
    expect((await s.statuses()).A).toBe('error');
    expect(await s.next()).toBe('B');
    // Un corte no aparta a nadie, y después hay que ver que la AEAT procesa…
    s.sim.mode = 'timeout';
    expect(await s.next()).toBe('A');
    s.sim.mode = 'ok';
    expect(await s.next()).toBe('C');
    expect((await s.statuses()).A).toBe('error');
    // …para que, si la vuelve a devolver sola, se aparte.
    expect(await s.next()).toBe('A');
    expect(await s.statuses()).toMatchObject({ A: 'rejected', B: 'accepted', C: 'accepted' });
    expect(await s.emitter()).toMatchObject({
      isolatingSince: null,
      isolationOkAt: null,
      isolationSpan: null,
      consecutiveFailures: 0,
      lastError: null,
    });
    // De vuelta a los lotes, hasta el siguiente que falle.
    expect(await s.next()).toBe('DE');
    expect(await s.next()).toBe('D');
    expect(await s.next()).toBe('E');
    expect(await s.next()).toBe('D');
    expect(await s.statuses()).toEqual({
      A: 'rejected',
      B: 'accepted',
      C: 'accepted',
      D: 'rejected',
      E: 'accepted',
    });

    // Los registros y su cadena no cambian.
    expect(await s.chain()).toEqual(chain);
    const [record] = await recordsOf(app, s.ids.A!);
    expect(record!.response).toMatchObject({ message: '[4102] El XML no cumple el esquema.' });

    // «Corregir y volver a enviar»: la AEAT no tiene la factura.
    const resent = await http()
      .post(`/billing/invoices/${s.ids.A}/resend-aeat`)
      .set(s.auth)
      .send({ reason: 'Corregido el nombre del cliente' })
      .expect(202);
    expect(resent.body.subsanacion).toBe(true);
    expect((await recordsOf(app, s.ids.A!))[1]).toMatchObject({
      subsanacion: true,
      rechazoPrevio: 'X',
    });
    expect(await s.next()).toBe("A'");
    expect((await s.statuses()).A).toBe('accepted');
  });

  it('si la AEAT devuelve también los envíos sueltos, no se rechaza ninguno', async () => {
    const s = await scenario('vfisob', 3);
    s.sim.mode = 'fault';
    expect(await s.next()).toBe('ABC');
    expect(await s.next()).toBe('AB');
    expect(await s.next()).toBe('A');
    expect(await s.next()).toBe('B');
    expect(await s.next()).toBe('C');
    // Probados todos, se repite el lote sin volver a probarlos sueltos.
    expect(await s.next()).toBe('ABC');
    expect((await s.emitter()).isolatingSince).toBeNull();
    expect(await s.next()).toBe('ABC');
    expect(await s.statuses()).toEqual({ A: 'error', B: 'error', C: 'error' });
    s.sim.mode = 'ok';
    expect(await s.next()).toBe('ABC');
    expect(await s.statuses()).toEqual({ A: 'accepted', B: 'accepted', C: 'accepted' });
  });

  it('un fallo general que se arregla a mitad no rechaza al que falló solo', async () => {
    const s = await scenario('vfisoc', 4);
    s.sim.mode = 'fault';
    expect(await s.next()).toBe('ABCD');
    expect(await s.next()).toBe('AB');
    expect(await s.next()).toBe('A');
    s.sim.mode = 'ok';
    expect(await s.next()).toBe('B');
    expect(await s.next()).toBe('A');
    // El sospechoso ha pasado: lo que queda vuelve a ir junto.
    expect(await s.next()).toBe('CD');
    expect(await s.statuses()).toEqual({
      A: 'accepted',
      B: 'accepted',
      C: 'accepted',
      D: 'accepted',
    });
  });

  it('un fallo general que empieza en plena búsqueda no rechaza a nadie', async () => {
    const s = await scenario('vfisoe', 4);
    s.sim.bad = new Set(['D']);
    expect(await s.next()).toBe('ABCD');
    expect(await s.next()).toBe('AB');
    s.sim.mode = 'timeout';
    expect(await s.next()).toBe('C');
    s.sim.mode = 'fault';
    expect(await s.next()).toBe('C');
    expect(await s.next()).toBe('D');
    expect(await s.next()).toBe('CD');
    expect(await s.statuses()).toEqual({
      A: 'accepted',
      B: 'accepted',
      C: 'error',
      D: 'error',
    });
  });

  it('una búsqueda de uno en uno empezada antes de la actualización termina bien', async () => {
    const s = await scenario('vfisof', 4);
    s.sim.bad = new Set(['B']);
    expect(await s.next()).toBe('ABCD');
    // Como la dejaba la versión anterior: sin tramo; B ya falló sola.
    const { id, tenantId, isolatingSince } = await s.emitter();
    await admin.verifactuEmitter.update({ where: { id }, data: { isolationSpan: null } });
    await admin.verifactuRecord.updateMany({
      where: { tenantId, invoiceId: s.ids.B! },
      data: { aloneFaultAt: new Date(isolatingSince!.getTime() + 1) },
    });
    expect(await s.next()).toBe('A');
    expect(await s.next()).toBe('B');
    expect((await s.statuses()).B).toBe('rejected');
    expect(await s.next()).toBe('CD');
    expect((await s.statuses()).D).toBe('accepted');
  });

  it('…y también si aún no había fallado ninguno solo', async () => {
    const s = await scenario('vfisog', 4);
    s.sim.bad = new Set(['D']);
    expect(await s.next()).toBe('ABCD');
    const { id } = await s.emitter();
    await admin.verifactuEmitter.update({
      where: { id },
      data: { isolationSpan: null, isolationOkAt: new Date() },
    });
    expect(await s.next()).toBe('AB');
    expect(await s.next()).toBe('C');
    expect(await s.next()).toBe('D');
    expect((await s.statuses()).D).toBe('rejected');
  });

  // Peor caso con 200 registros: el primero (12 envíos) y el primero y el tercero (23).
  it.each([
    [[1], 12],
    [[200], 9],
    [[1, 3], 23],
    [[100, 137], 19],
  ])('en un lote de 200 con %j mal formados, los encuentra', async (bad, sends) => {
    const s = await scenario(`vfisoh${bad.join('x')}`, 1);
    const { id, tenantId, invoiceId, kind, chainSeq, hash, recordTimestamp } =
      await admin.verifactuRecord.findFirstOrThrow({ where: { invoiceId: s.ids.A! } });
    const base = { tenantId, invoiceId, kind, chainSeq, hash, recordTimestamp };
    const ids = [id];
    for (let i = 1; i < 200; i++) ids.push(randomUUID());
    await admin.verifactuRecord.createMany({
      data: ids
        .slice(1)
        .map((recordId, i) => ({ ...base, id: recordId, chainSeq: base.chainSeq + 1 + i })),
    });
    const culprits = bad.map((n) => ids[n - 1]!);
    const order: string[] = [];
    let count = 0;
    jest.spyOn(aeat, 'sendBatch').mockImplementation(async (args) => {
      count += 1;
      const seqs = args.recordIds.map((r) => ids.indexOf(r));
      expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
      if (args.recordIds.some((r) => culprits.includes(r))) return failed(args, FAULT, true);
      order.push(...args.recordIds);
      return {
        outcome: 'sent',
        emitterTaxId: 'B12345674',
        recordCount: args.recordIds.length,
        status: 'accepted',
        csv: 'CSV',
        waitSeconds: 60,
        results: Object.fromEntries(
          args.recordIds.map((id) => [id, { status: 'accepted' as const, csv: 'CSV' }]),
        ),
      };
    });
    const where = {
      tenantId: base.tenantId,
      status: { in: ['pending' as const, 'error' as const] },
    };
    while (count < 40 && (await admin.verifactuRecord.count({ where })) > 0) {
      const past = new Date(Date.now() - 1_000);
      await admin.verifactuEmitter.updateMany({
        where: { tenantId: base.tenantId },
        data: { nextSendAt: past, retryAt: past },
      });
      await app.get(VerifactuService).sendPending(base.tenantId, null);
    }
    const rejected = await admin.verifactuRecord.findMany({
      where: { tenantId: base.tenantId, status: 'rejected' },
      select: { id: true },
    });
    expect(rejected.map((r) => r.id).sort()).toEqual([...culprits].sort());
    expect(order).toHaveLength(200 - bad.length);
    expect(count).toBe(sends);
  });

  it('un corte de conexión del lote no abre la búsqueda', async () => {
    const s = await scenario('vfisod', 2);
    s.sim.mode = 'timeout';
    expect(await s.next()).toBe('AB');
    expect((await s.emitter()).isolatingSince).toBeNull();
    expect(await s.next()).toBe('AB');
  });
});
