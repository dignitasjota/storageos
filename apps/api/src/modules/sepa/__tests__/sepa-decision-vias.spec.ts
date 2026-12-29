/**
 * Qué hace hoy cada vía de remesas SEPA (la de los negocios y la de la
 * plataforma) con la respuesta del banco (pain.002) y al reanudar una
 * confirmación. Las dos se prueban por sus servicios, con la base simulada.
 */
import { PlatformSepaRemittanceService } from '../../billing-saas/platform-sepa/platform-sepa-remittance.service';
import { SepaService } from '../sepa.service';

const tx = (endToEndId: string, status: string) =>
  `<TxInfAndSts><OrgnlEndToEndId>${endToEndId}</OrgnlEndToEndId><TxSts>${status}</TxSts>` +
  `<StsRsnInf><Rsn><Cd>AM04</Cd></Rsn></StsRsnInf></TxInfAndSts>`;

const report = (body: string, groupStatus = '') =>
  `<Document><CstmrPmtStsRpt><OrgnlGrpInfAndSts><OrgnlMsgId>MSG-1</OrgnlMsgId>` +
  `${groupStatus ? `<GrpSts>${groupStatus}</GrpSts>` : ''}</OrgnlGrpInfAndSts>` +
  `<OrgnlPmtInfAndSts>${body}</OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;

interface Item {
  id: string;
  endToEndId: string;
  sequenceType: string;
  remittanceId: string;
  status: string;
  unappliedResolvedAt: Date | null;
}

const item = (status: string, extra: Partial<Item> = {}): Item => ({
  id: 'i1',
  endToEndId: 'E2E-1',
  sequenceType: 'RCUR',
  remittanceId: 'r1',
  status,
  unappliedResolvedAt: null,
  ...extra,
});

function tenantService(items: Item[]) {
  const db = {
    tenant: { findUnique: async () => ({ timezone: 'Europe/Madrid' }) },
    sepaRemittance: {
      findFirst: async () => ({ id: 'r1', name: 'Remesa' }),
      updateMany: async () => ({ count: 1 }),
    },
    sepaRemittanceItem: {
      findMany: async ({ where }: { where: { status?: { in: string[] } } }) =>
        where.status ? items.filter((i) => where.status!.in.includes(i.status)) : items,
      findFirst: async ({ where }: { where: { endToEndId: string } }) =>
        items.find((i) => i.endToEndId === where.endToEndId) ?? null,
      updateMany: async () => ({ count: 1 }),
    },
  };
  const service = new SepaService(
    { withTenant: async (fn: (t: unknown) => unknown) => fn(db) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(service, 'markItemReturned').mockResolvedValue({} as never);
  return service;
}

async function tenantResponse(items: Item[], content: string) {
  const r = await tenantService(items).importBankResponse('t1', 'u1', content);
  return {
    rejected: r.rejected,
    returned: r.returned,
    accepted: r.accepted,
    already: r.alreadyProcessed,
    unmatched: r.unmatched.length,
  };
}

function platformService(items: Item[], remittanceStatus = 'generated') {
  const rows = items.map((i) => ({
    ...i,
    itemStatus: i.status,
    tenantId: 't1',
    amount: 1000,
    tenant: { name: 'T' },
    remittance: { id: 'r1', name: 'Remesa', status: remittanceStatus },
  }));
  return new PlatformSepaRemittanceService(
    {
      platformSepaRemittance: {
        findFirst: async () => ({
          id: 'r1',
          name: 'Remesa',
          status: remittanceStatus,
          collectionDate: new Date('2020-01-02T00:00:00Z'),
        }),
      },
      platformSepaRemittanceItem: {
        findMany: async ({ where }: { where: { itemStatus?: { in: string[] } } }) =>
          where.itemStatus ? rows.filter((r) => where.itemStatus!.in.includes(r.itemStatus)) : rows,
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

async function platformActions(items: Item[], content: string, remittanceStatus?: string) {
  const plan = await platformService(items, remittanceStatus).previewBankResponse(content);
  return plan.rows.map((r) => r.action);
}

describe('Respuesta del banco a una remesa de un negocio', () => {
  // [estado del adeudo, respuesta, rechazados, devueltos, aceptados, ya tratados]
  const cases: [string, string, number, number, number, number][] = [
    ['pending', 'RJCT', 1, 0, 0, 0],
    ['pending', 'CANC', 1, 0, 0, 0],
    ['collected', 'RJCT', 0, 1, 0, 0],
    ['unapplied', 'RJCT', 0, 1, 0, 0],
    ['failed', 'RJCT', 0, 0, 0, 1],
    ['returned', 'RJCT', 0, 0, 0, 1],
    ['cancelled', 'RJCT', 0, 0, 0, 1],
    ['pending', 'ACCP', 0, 0, 1, 0],
    ['collected', 'ACCP', 0, 0, 0, 1],
    ['cancelled', 'ACCP', 0, 0, 0, 1],
  ];
  it.each(cases)('%s + %s', async (status, bank, rejected, returned, accepted, already) => {
    expect(await tenantResponse([item(status)], report(tx('E2E-1', bank)))).toEqual({
      rejected,
      returned,
      accepted,
      already,
      unmatched: 0,
    });
  });

  it('cobrado sin aplicar y ya resuelto: nada que hacer', async () => {
    const resolved = item('unapplied', { unappliedResolvedAt: new Date() });
    expect(await tenantResponse([resolved], report(tx('E2E-1', 'RJCT')))).toMatchObject({
      already: 1,
      returned: 0,
    });
  });

  it.each(['RJCT', 'ACCP'])('una referencia desconocida (%s) queda sin casar', async (bank) => {
    expect(await tenantResponse([], report(tx('OTRA', bank)))).toMatchObject({
      unmatched: 1,
      accepted: 0,
    });
  });

  it('remesa rechazada entera sin listar adeudos: solo los vivos', async () => {
    const items = [
      item('pending'),
      item('cancelled', { id: 'i2', endToEndId: 'E2E-2' }),
      item('unapplied', { id: 'i3', endToEndId: 'E2E-3' }),
    ];
    expect(await tenantResponse(items, report('', 'RJCT'))).toMatchObject({
      rejected: 1,
      returned: 1,
      already: 0,
    });
  });
});

describe('Respuesta del banco a una remesa de la plataforma', () => {
  // [estado del adeudo, respuesta, acción]
  const cases: [string, string, string][] = [
    ['pending', 'RJCT', 'reject'],
    ['pending', 'CANC', 'reject'],
    ['collected', 'RJCT', 'return'],
    ['bounced', 'RJCT', 'already'],
    ['cancelled', 'RJCT', 'already'],
    ['pending', 'ACCP', 'accept'],
    ['collected', 'ACCP', 'already'],
    ['bounced', 'ACCP', 'already'],
    ['cancelled', 'ACCP', 'already'],
  ];
  it.each(cases)('%s + %s → %s', async (status, bank, action) => {
    expect(await platformActions([item(status)], report(tx('E2E-1', bank)))).toEqual([action]);
  });

  it('remesa cancelada: ya tratado; referencia desconocida: sin casar', async () => {
    const content = report(tx('E2E-1', 'RJCT'));
    expect(await platformActions([item('pending')], content, 'cancelled')).toEqual(['already']);
    expect(await platformActions([], content)).toEqual(['unmatched']);
  });

  it('remesa rechazada entera sin listar adeudos: solo los pendientes y cobrados', async () => {
    const items = [item('pending'), item('cancelled', { id: 'i2', endToEndId: 'E2E-2' })];
    expect(await platformActions(items, report('', 'RJCT'))).toEqual(['reject']);
  });
});

describe('Reanudar la confirmación de una remesa (las dos vías)', () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  // [estado, confirmada hace (ms) o null, pendientes, resultado]
  const cases: [string, number | null, number, string][] = [
    ['generated', null, 1, 'claimed'],
    ['confirmed', 10 * 60_000, 1, 'claimed'],
    ['confirmed', 60_000, 1, 'remittance_confirming'],
    ['confirmed', 10 * 60_000, 0, 'remittance_not_confirmable'],
    ['confirmed', 60_000, 0, 'remittance_not_confirmable'],
    ['confirmed', null, 1, 'remittance_not_confirmable'],
    ['cancelled', null, 1, 'remittance_not_confirmable'],
  ];

  async function outcome(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
      return 'claimed';
    } catch (err) {
      return (err as { getResponse: () => { code: string } }).getResponse().code;
    }
  }

  it.each(cases)('%s, hace %s ms, %s pendientes → %s', async (status, since, pending, expected) => {
    const remittance = { id: 'r1', status, confirmedAt: since === null ? null : ago(since) };
    const updateMany = async ({ where }: { where: { status: string } }) => ({
      count: where.status === status ? 1 : 0,
    });
    const tenant = new SepaService(
      {
        withTenant: async (fn: (t: unknown) => unknown) =>
          fn({
            sepaRemittance: { updateMany },
            sepaRemittanceItem: { count: async () => pending, updateMany: async () => ({}) },
          }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as { claimConfirmation: (...a: unknown[]) => Promise<unknown> };
    const platform = new PlatformSepaRemittanceService(
      {
        platformSepaRemittance: { updateMany },
        platformSepaRemittanceItem: { count: async () => pending },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as { claimConfirmation: (...a: unknown[]) => Promise<unknown> };

    expect(await outcome(() => tenant.claimConfirmation('t1', remittance, []))).toBe(expected);
    expect(await outcome(() => platform.claimConfirmation(remittance))).toBe(expected);
  });
});

describe('Confirmar la remesa de un negocio con rechazados que no tocan', () => {
  it('un id que no es un adeudo pendiente de la remesa: 400 sin reclamarla', async () => {
    const updateMany = jest.fn();
    const service = new SepaService(
      {
        withTenant: async (fn: (t: unknown) => unknown) =>
          fn({
            tenant: { findUnique: async () => ({ timezone: 'Europe/Madrid' }) },
            sepaRemittance: {
              findFirst: async () => ({
                id: 'r1',
                status: 'generated',
                collectionDate: new Date('2020-01-02T00:00:00Z'),
              }),
              updateMany,
            },
            sepaRemittanceItem: { count: async () => 0 },
          }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      service.confirmRemittance('t1', 'u1', 'r1', { rejectedItemIds: ['otro'] }),
    ).rejects.toMatchObject({ response: { code: 'invalid_rejected_items' } });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
