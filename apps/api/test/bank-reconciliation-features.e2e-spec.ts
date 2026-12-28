import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridToday } from './helpers/madrid-date';
import { buildN43File } from './helpers/n43';
import { futureCollectionDate } from './helpers/platform-sepa';
import { reachCollectionDate } from './helpers/sepa';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type {
  BankMatchRuleDto,
  BankStatementDetailDto,
  BankTransactionDto,
  ImportN43ResultDto,
} from '@storageos/shared';

const CREDITOR_IBAN = 'ES9121000418450200051332';
const DEBTOR_IBAN = 'ES7921000813610123456789';

/** `dd/mm/aaaa` de hoy menos `n` días (hora de España). */
function esDay(n = 0): string {
  const iso = madridToday(-n);
  return iso.split('-').reverse().join('/');
}

/** Un CSV como el de la banca online: títulos, lo más reciente primero. */
function csv(rows: { day: string; concept: string; amount: string }[], tag: string): string {
  return [
    `Movimientos ${tag};;;`,
    'Fecha;Concepto;Importe;Saldo',
    ...rows.map((r) => `${r.day};${r.concept};${r.amount};`),
  ].join('\n');
}

/**
 * Mejoras de la conciliación bancaria: importar el CSV de la banca online,
 * sugerencias por el ordenante y por la suma de sus facturas, reglas
 * aprendidas, el abono de una remesa SEPA de una vez y los cargos como gastos.
 */
describe('Conciliación bancaria: mejoras (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let owner: { slug: string; accessToken: string; tenantId: string };
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${owner.accessToken}` });

  async function issued(customerId: string, unitPrice: number): Promise<string> {
    const id = await createDraftInvoice(app, owner.accessToken, customerId, { unitPrice });
    await http().post(`/invoices/${id}/issue`).set(auth()).expect(200);
    return id;
  }

  async function importCsv(content: string, filename = 'movimientos.csv') {
    const res = await http()
      .post('/bank-statements/import-csv')
      .set(auth())
      .send({ filename, content, account: 'Cuenta principal' })
      .expect(201);
    const result = res.body as ImportN43ResultDto;
    const detail = (
      await http().get(`/bank-statements/${result.statements[0]!.id}`).set(auth()).expect(200)
    ).body as BankStatementDetailDto;
    return { result, detail };
  }

  const tx = (d: BankStatementDetailDto, concept: string): BankTransactionDto =>
    d.transactions.find((t) => t.description === concept)!;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    owner = await registerVerifiedUser(app, 'bankfeat');
    await setTenantPlan(owner.slug, 'pro');
    await ensureDefaultSeries(app, owner.accessToken);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('importa el CSV de la banca online: columnas reconocidas o elegidas a mano', async () => {
    const content = csv(
      [
        { day: esDay(1), concept: 'COMISION MANTENIMIENTO', amount: '-5,00' },
        { day: esDay(2), concept: 'INGRESO EN EFECTIVO', amount: '200,00' },
      ],
      'csv-auto',
    );
    const { result, detail } = await importCsv(content);
    expect(result.statements[0]).toEqual(
      // Sin saldos en el fichero: no se enseñan ni se toma por un fichero que no cuadra.
      expect.objectContaining({
        source: 'csv',
        transactionCount: 2,
        balancesKnown: false,
        warnings: [],
      }),
    );
    expect(detail.transactions.map((t) => t.amount)).toEqual([200, -5]);
    const again = await http()
      .post('/bank-statements/import-csv')
      .set(auth())
      .send({ filename: 'movimientos.csv', content, account: 'Cuenta principal' });
    expect(again.status).toBe(409);

    const odd = 'Dia;Texto;Euros\n05/11/2026;PAGO RARO;10,00\n';
    const unknown = await http()
      .post('/bank-statements/import-csv')
      .set(auth())
      .send({ filename: 'raro.csv', content: odd });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('csv_columns_unknown');
    expect(unknown.body.details.headers).toEqual(['Dia', 'Texto', 'Euros']);
    await http()
      .post('/bank-statements/import-csv')
      .set(auth())
      .send({
        filename: 'raro.csv',
        content: odd,
        mapping: { date: 0, description: 1, amount: 2 },
        account: 'Cuenta principal',
      })
      .expect(201);
  });

  it('sugiere por el ordenante y por la suma de sus facturas, y recuerda la regla', async () => {
    const jose = await createCustomer(app, owner.accessToken, {
      firstName: 'José',
      lastName: 'García López',
    });
    const ana = await createCustomer(app, owner.accessToken, {
      firstName: 'Ana',
      lastName: 'Pérez',
    });
    const j121 = await issued(jose, 100);
    const j60 = await issued(jose, 50);
    const a121 = await issued(ana, 100);

    const { detail } = await importCsv(
      csv(
        [
          { day: esDay(3), concept: 'TRANSFERENCIA DE GARCIA LOPEZ JOSE', amount: '121,00' },
          {
            day: esDay(3),
            concept: 'TRANSFERENCIA DE GARCIA LOPEZ JOSE PENDIENTE',
            amount: '181,50',
          },
        ],
        'payer',
      ),
    );
    const single = tx(detail, 'TRANSFERENCIA DE GARCIA LOPEZ JOSE');
    expect(single.suggestions[0]).toEqual(
      expect.objectContaining({ invoiceId: j121, reason: 'payer' }),
    );
    expect(single.suggestions.find((s) => s.invoiceId === a121)?.reason).toBe('amount');
    expect(single.payerPattern).toBe('GARCIA LOPEZ JOSE');
    const sum = tx(detail, 'TRANSFERENCIA DE GARCIA LOPEZ JOSE PENDIENTE');
    const pair = sum.suggestions.find((s) => s.reason === 'sum')!;
    expect(pair.invoiceIds).toEqual([j121, j60]);

    await http()
      .post(`/bank-statements/transactions/${sum.id}/match`)
      .set(auth())
      .send({ invoiceIds: pair.invoiceIds, rememberPattern: 'García López José' })
      .expect(200);
    for (const id of [j121, j60]) {
      expect((await http().get(`/invoices/${id}`).set(auth())).body.status).toBe('paid');
    }
    const rules = (await http().get('/bank-statements/rules').set(auth()).expect(200))
      .body as BankMatchRuleDto[];
    expect(rules).toEqual([
      expect.objectContaining({
        pattern: 'GARCIA LOPEZ JOSE',
        kind: 'customer',
        customerId: jose,
        customerName: 'José García López',
        hits: 1,
      }),
    ]);

    // La regla manda sobre el importe: otra factura igual de otro inquilino.
    const j36 = await issued(jose, 30);
    await issued(ana, 30);
    const next = await importCsv(
      csv([{ day: esDay(1), concept: 'TRF INMEDIATA GARCIA LOPEZ JOSE', amount: '36,30' }], 'rule'),
    );
    expect(tx(next.detail, 'TRF INMEDIATA GARCIA LOPEZ JOSE').suggestions[0]).toEqual(
      expect.objectContaining({ invoiceId: j36, reason: 'rule' }),
    );
    await http().delete(`/bank-statements/rules/${rules[0]!.id}`).set(auth()).expect(204);
    expect((await http().get('/bank-statements/rules').set(auth())).body).toEqual([]);

    // Anonimizar a un inquilino borra sus reglas (llevan su nombre).
    await http()
      .post('/bank-statements/rules')
      .set(auth())
      .send({ pattern: 'Pérez Ana', kind: 'customer', customerId: ana })
      .expect(201);
    await http()
      .post('/bank-statements/rules')
      .set(auth())
      .send({ pattern: 'Endesa Energía', kind: 'expense', expenseCategory: 'utilities' })
      .expect(201);
    // Ana debe dinero: anonimizar con deuda hay que confirmarlo.
    await http().post(`/rgpd/customers/${ana}/anonymize?confirmDebt=1`).set(auth()).expect(204);
    const left = (await http().get('/bank-statements/rules').set(auth()).expect(200))
      .body as BankMatchRuleDto[];
    expect(left.map((r) => r.pattern)).toEqual(['ENDESA ENERGIA']);
    await http().delete(`/bank-statements/rules/${left[0]!.id}`).set(auth()).expect(204);
  });

  it('concilia el abono de una remesa SEPA de una vez', async () => {
    await http()
      .put('/sepa/settings')
      .set(auth())
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: CREDITOR_IBAN,
        creditorAddress: 'Calle Mayor 1',
        creditorPostalCode: '28001',
        creditorCity: 'Madrid',
        enabled: true,
      })
      .expect(200);
    const invoices: string[] = [];
    for (const price of [100, 50]) {
      const customerId = await createCustomer(app, owner.accessToken);
      await http()
        .post('/sepa/mandates')
        .set(auth())
        .send({ customerId, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2026-01-15' })
        .expect(201);
      invoices.push(await issued(customerId, price));
    }
    const remittance = await http()
      .post('/sepa/remittances')
      .set(auth())
      .send({
        name: 'Remesa bloque',
        collectionDate: futureCollectionDate(20),
        invoiceIds: invoices,
      })
      .expect(201);
    const remittanceId = remittance.body.id as string;
    await reachCollectionDate(app, remittanceId);

    const { detail } = await importCsv(
      csv(
        [
          { day: esDay(1), concept: 'ABONO REMESA ADEUDOS SEPA', amount: '181,50' },
          { day: esDay(1), concept: 'OTRO INGRESO', amount: '10,00' },
          { day: esDay(1), concept: 'INGRESO DEL MISMO IMPORTE', amount: '181,50' },
        ],
        'remesa',
      ),
    );
    const credit = tx(detail, 'ABONO REMESA ADEUDOS SEPA');
    expect(credit.remittanceSuggestions).toEqual([
      expect.objectContaining({ remittanceId, amount: 181.5, status: 'generated' }),
    ]);
    const mismatch = await http()
      .post(`/bank-statements/transactions/${tx(detail, 'OTRO INGRESO').id}/match-remittance`)
      .set(auth())
      .send({ remittanceId });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.code).toBe('remittance_amount_mismatch');

    const matched = (
      await http()
        .post(`/bank-statements/transactions/${credit.id}/match-remittance`)
        .set(auth())
        .send({ remittanceId })
        .expect(200)
    ).body as BankStatementDetailDto;
    expect(tx(matched, 'ABONO REMESA ADEUDOS SEPA')).toEqual(
      expect.objectContaining({
        status: 'matched',
        matchedRemittance: { id: remittanceId, name: 'Remesa bloque' },
        canUndo: true,
      }),
    );
    const r = await http().get(`/sepa/remittances/${remittanceId}`).set(auth()).expect(200);
    expect(r.body).toEqual(expect.objectContaining({ status: 'confirmed', collectedCount: 2 }));
    for (const id of invoices) {
      expect((await http().get(`/invoices/${id}`).set(auth())).body.status).toBe('paid');
    }
    // El abono de una remesa solo se concilia una vez.
    const twice = await http()
      .post(
        `/bank-statements/transactions/${tx(detail, 'INGRESO DEL MISMO IMPORTE').id}/match-remittance`,
      )
      .set(auth())
      .send({ remittanceId });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('remittance_already_matched');
    expect(tx(matched, 'INGRESO DEL MISMO IMPORTE').remittanceSuggestions).toEqual([]);
    // Deshacer solo quita el enlace: la remesa sigue registrada.
    await http().post(`/bank-statements/transactions/${credit.id}/undo`).set(auth()).expect(200);
    expect((await http().get(`/sepa/remittances/${remittanceId}`).set(auth())).body.status).toBe(
      'confirmed',
    );
  });

  it('el abono de una remesa cuenta también los adeudos cobrados sin aplicar', async () => {
    const invoices: string[] = [];
    for (const price of [70, 30]) {
      const customerId = await createCustomer(app, owner.accessToken);
      await http()
        .post('/sepa/mandates')
        .set(auth())
        .send({ customerId, iban: DEBTOR_IBAN, signedOutside: true, signedAt: '2026-01-15' })
        .expect(201);
      invoices.push(await issued(customerId, price));
    }
    const remittance = await http()
      .post('/sepa/remittances')
      .set(auth())
      .send({
        name: 'Remesa con uno sin aplicar',
        collectionDate: futureCollectionDate(20),
        invoiceIds: invoices,
      })
      .expect(201);
    const remittanceId = remittance.body.id as string;
    await reachCollectionDate(app, remittanceId);
    // Se pagó por otra vía sin quitarla de la remesa: el banco la cobra igual.
    await admin.invoice.update({
      where: { id: invoices[1]! },
      data: { status: 'paid', amountPaid: 36.3 },
    });
    const confirmed = await http()
      .post(`/sepa/remittances/${remittanceId}/confirm`)
      .set(auth())
      .send({})
      .expect(200);
    expect(confirmed.body).toMatchObject({ collectedCount: 1, unappliedCount: 1 });

    const { detail } = await importCsv(
      csv([{ day: esDay(1), concept: 'ABONO REMESA ENTERA', amount: '121,00' }], 'sin-aplicar'),
    );
    const credit = tx(detail, 'ABONO REMESA ENTERA');
    const suggested = expect.arrayContaining([
      expect.objectContaining({ remittanceId, amount: 121, status: 'confirmed' }),
    ]);
    expect(credit.remittanceSuggestions).toEqual(suggested);
    // Resolverlo (devolver el dinero al inquilino) no cambia lo que ingresó el banco.
    const item = await admin.sepaRemittanceItem.findFirstOrThrow({
      where: { remittanceId, status: 'unapplied' },
    });
    await http()
      .post(`/sepa/remittances/${remittanceId}/items/${item.id}/resolve`)
      .set(auth())
      .expect((r) => expect([200, 201]).toContain(r.status));
    await http()
      .post(`/bank-statements/transactions/${credit.id}/match-remittance`)
      .set(auth())
      .send({ remittanceId })
      .expect(200);
  });

  it('un cargo es un gasto, y la regla lo propone la próxima vez', async () => {
    const { detail } = await importCsv(
      csv(
        [
          { day: esDay(4), concept: 'RECIBO IBERDROLA CLIENTES SAU', amount: '-50,00' },
          { day: esDay(4), concept: 'INGRESO VARIOS', amount: '15,00' },
        ],
        'gasto',
      ),
    );
    const notDebit = await http()
      .post(`/bank-statements/transactions/${tx(detail, 'INGRESO VARIOS').id}/expense`)
      .set(auth())
      .send({ category: 'utilities' });
    expect(notDebit.status).toBe(400);
    expect(notDebit.body.code).toBe('not_a_debit');

    const debit = tx(detail, 'RECIBO IBERDROLA CLIENTES SAU');
    expect(debit.payerPattern).toBe('IBERDROLA CLIENTES SAU');
    // Un texto que no sirve como regla no deja el gasto a medias.
    const shortRule = await http()
      .post(`/bank-statements/transactions/${debit.id}/expense`)
      .set(auth())
      .send({ category: 'utilities', rememberPattern: '--x' });
    expect(shortRule.status).toBe(400);
    expect(shortRule.body.code).toBe('rule_pattern_too_short');
    expect(await admin.expense.count({ where: { tenantId: owner.tenantId } })).toBe(0);
    const after = (
      await http()
        .post(`/bank-statements/transactions/${debit.id}/expense`)
        .set(auth())
        .send({ category: 'utilities', rememberPattern: 'Iberdrola' })
        .expect(200)
    ).body as BankStatementDetailDto;
    const done = tx(after, 'RECIBO IBERDROLA CLIENTES SAU');
    expect(done.status).toBe('expense');
    expect(done.expense?.category).toBe('utilities');
    const expense = await admin.expense.findUniqueOrThrow({ where: { id: done.expense!.id } });
    expect(Number(expense.amount)).toBe(50);
    expect(expense.description).toBe('RECIBO IBERDROLA CLIENTES SAU');

    const next = await importCsv(
      csv(
        [{ day: esDay(1), concept: 'RECIBO IBERDROLA CLIENTES SAU NOV', amount: '-48,00' }],
        'gasto2',
      ),
    );
    expect(tx(next.detail, 'RECIBO IBERDROLA CLIENTES SAU NOV').expenseSuggestion).toEqual({
      category: 'utilities',
      pattern: 'IBERDROLA',
    });

    // Deshacer borra el gasto creado.
    await http().post(`/bank-statements/transactions/${debit.id}/undo`).set(auth()).expect(200);
    expect(await admin.expense.findUnique({ where: { id: done.expense!.id } })).toBeNull();
  });

  describe('huella y cuenta de los CSV', () => {
    const post = (filename: string, content: string, account?: string) =>
      http()
        .post('/bank-statements/import-csv')
        .set(auth())
        .send({ filename, content, ...(account ? { account } : {}) });
    const row = (ago: number, concept: string, amount = '77,00') => ({
      day: esDay(ago),
      concept,
      amount,
    });
    const rows = (concept: string) =>
      admin.bankStatementTransaction.count({
        where: { tenantId: owner.tenantId, description: concept },
      });

    it('dos descargas solapadas con otro nombre no repiten; los iguales legítimos entran', async () => {
      const shared = row(46, 'SOLAPE CUOTA');
      const first = await post(
        'movimientos.csv',
        csv([shared, shared, row(47, 'SOLAPE PRIMERO', '11,00')], 'a'),
        'Caja Uno',
      ).expect(201);
      // Dos ingresos idénticos del mismo extracto: los dos entran.
      expect(first.body.statements[0].transactionCount).toBe(3);
      expect(first.body.warnings).toEqual([]);

      const second = await post(
        'movimientos (1).csv',
        csv([row(45, 'SOLAPE NUEVO', '22,00'), shared, shared, shared], 'b'),
        // La misma cuenta escrita de otra forma.
        'caja uno',
      ).expect(201);
      const result = second.body as ImportN43ResultDto;
      expect(result.duplicatesSkipped).toBe(2);
      // El nuevo y un tercer ingreso igual que antes no estaba.
      expect(result.statements[0]).toEqual(
        expect.objectContaining({ transactionCount: 2, accountLabel: 'Caja Uno' }),
      );
      expect(await rows('SOLAPE CUOTA')).toBe(3);
      expect(result.warnings).toEqual([expect.stringContaining('movimientos.csv')]);
    });

    it('sin IBAN pide la cuenta cuando ya hay alguna', async () => {
      const content = csv([row(50, 'CUENTA SIN ELEGIR')], 'c');
      const res = await post('otro.csv', content);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('csv_account_required');
      expect(res.body.details.accounts).toContain('Caja Uno');
      // Lo mismo en otra cuenta distinta es otro movimiento.
      await post('otro.csv', content, 'Caja Uno').expect(201);
      await post('otro2.csv', csv([row(50, 'CUENTA SIN ELEGIR')], 'd\n'), 'Caja Dos').expect(201);
      expect(await rows('CUENTA SIN ELEGIR')).toBe(2);
    });

    it('lo importado con el nombre del fichero como cuenta no vuelve a entrar', async () => {
      const old = row(60, 'HEREDADO', '33,00');
      const first = await post('viejo.csv', csv([old, old], 'e'), 'Caja Uno').expect(201);
      const statementId = first.body.statements[0].id as string;
      // Como lo dejaba la versión anterior.
      await admin.bankStatement.update({
        where: { id: statementId },
        data: { accountLabel: 'viejo.csv' },
      });
      await admin.$executeRaw`UPDATE bank_statement_transactions SET fingerprint = md5(id::text) WHERE statement_id = ${statementId}::uuid`;

      const again = await post('nuevo.csv', csv([old, old], 'f'), 'Caja Dos');
      expect(again.status).toBe(409);
      const more = await post(
        'nuevo.csv',
        csv([old, old, row(59, 'HEREDADO NUEVO')], 'g'),
        'Caja Dos',
      ).expect(201);
      expect(more.body.duplicatesSkipped).toBe(2);
      expect(await rows('HEREDADO')).toBe(2);
    });

    it('borrar un extracto no deja huecos que hagan perder movimientos', async () => {
      const same = row(70, 'HUECO', '44,00');
      const first = await post('h1.csv', csv([same], 'h'), 'Caja Uno').expect(201);
      await post('h2.csv', csv([same, same], 'i'), 'Caja Uno').expect(201);
      await http()
        .delete(`/bank-statements/${first.body.statements[0].id}`)
        .set(auth())
        .expect(204);
      await post('h3.csv', csv([same, same], 'j'), 'Caja Uno').expect(201);
      expect(await rows('HUECO')).toBe(2);
    });

    it('dos descargas solapadas a la vez no duplican', async () => {
      const shared = row(80, 'A LA VEZ', '55,00');
      const results = await Promise.all(
        [0, 1, 2].map((n) =>
          post(`p${n}.csv`, csv([shared, row(81 + n, `A LA VEZ ${n}`)], `p${n}`), 'Caja Uno'),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(await rows('A LA VEZ')).toBe(1);
    });

    it('avisa al entrar por Norma 43 fechas que ya cubre un CSV', async () => {
      await post(
        'abril.csv',
        csv([row(90, 'FORMATO CSV', '66,00'), row(95, 'FORMATO CSV INICIO')], 'n'),
        'Caja Uno',
      ).expect(201);
      const yymmdd = (ago: number) => madridToday(-ago).slice(2).replace(/-/g, '');
      const res = await http()
        .post('/bank-statements/import')
        .set(auth())
        .send({
          filename: 'extracto.n43',
          content: buildN43File({
            start: yymmdd(95),
            end: yymmdd(90),
            movements: [{ amountCents: 6600, date: yymmdd(90), concept: 'FORMATO N43' }],
          }),
        })
        .expect(201);
      expect(res.body.warnings).toContainEqual(expect.stringContaining('abril.csv'));
    });
  });
});
