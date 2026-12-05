import { createHash, randomInt } from 'node:crypto';

import {
  buildSepaMandateDocument,
  earliestCollectionDate,
  nextSepaBusinessDay,
  returnCodeLabel,
  sepaMandateText,
} from '@storageos/shared';

import { formatDateLong, formatEur, todayInTimezone } from '../../../common/format';
import {
  fingerprints,
  normalizedContent,
} from '../../bank-reconciliation/bank-reconciliation.service';
import { parseN43File } from '../../bank-reconciliation/n43-parser';
import { buildPain008, type Pain008Transaction } from '../../sepa/sepa-pain008';

import type { SeededContract } from './sales-demo-data';
import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/**
 * Cobros por banco de la cuenta de demostración: lo que un operador que viene
 * de otro programa (y de su banco) quiere ver antes de cambiarse.
 *
 * - Acreedor SEPA configurado y mandatos firmados: los migrados del programa
 *   anterior conservan su referencia (`SM-…`) y su fecha de firma; los nuevos
 *   se firmaron online.
 * - Remesas de los tres últimos meses confirmadas, la del mes pasado con dos
 *   devoluciones (AM04 y MD06): la primera vuelve a presentarse y lleva sus
 *   gastos; la segunda se anuló con su rectificativa.
 * - La remesa de este mes generada y sin confirmar, con su fichero para el banco.
 * - El extracto Norma 43 del mes pasado conciliado: el abono de la remesa, las
 *   devoluciones, transferencias (una conciliada sola) y lo que queda por hacer.
 *
 * Todo se escribe directamente (sin eventos ni correos: la demo nunca envía) y
 * el vaciado de cada noche lo borra, así que se rehace sin duplicar.
 */

const DAY = 86_400_000;

/** Identificador de acreedor de ejemplo con los dígitos de control bien. */
export const DEMO_CREDITOR_ID = 'ES97ZZZB12345678';
/** Remesa de este mes: referencias fijas para la respuesta del banco de ejemplo. */
export const DEMO_REMITTANCE_MESSAGE_ID = 'REM-DEMO-ACTUAL';
export const demoEndToEndId = (n: number) => `E2E-DEMO-${String(n).padStart(4, '0')}`;
/** Días de preaviso de los adeudos pactados en los mandatos de la demo. */
const PRENOTICE_DAYS = 7;
/** Inquilinos que pagan por domiciliación (como mínimo). */
const SEPA_CUSTOMERS = 18;
/** Gastos por recibo devuelto que el negocio repercute. */
const RETURN_FEE = 3.5;

const BANK = { entity: '0182', office: '6035', account: '0201234567', bic: 'BBVAESMMXXX' };
const DEBTOR_BANKS = [
  { entity: '0182', bic: 'BBVAESMMXXX' },
  { entity: '2100', bic: 'CAIXESBBXXX' },
  { entity: '0049', bic: 'BSCHESMMXXX' },
  { entity: '0081', bic: 'BSABESBBXXX' },
  { entity: '1465', bic: 'INGDESMMXXX' },
  { entity: '3058', bic: 'CCRIES2AXXX' },
];
const MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

// ----------------------------------------------------------------- utilidades

const round2 = (n: number) => Math.round(n * 100) / 100;
const cents = (n: unknown) => Math.round(Number(n ?? 0) * 100);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const dayDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const at = (iso: string, hour: number) =>
  new Date(`${iso}T${String(hour).padStart(2, '0')}:00:00Z`);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
const monthStart = (y: number, m: number) => new Date(Date.UTC(y, m, 1));
const monthEnd = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0));
const digits = (n: number) => Array.from({ length: n }, () => String(randomInt(0, 10))).join('');
const refChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomRef = (n: number) =>
  Array.from({ length: n }, () => refChars[randomInt(refChars.length)]).join('');

/** Dígitos de control de una cuenta española (CCC): oficina y cuenta. */
function cccControl(ten: string): number {
  const weights = [1, 2, 4, 8, 5, 10, 9, 7, 3, 6];
  const sum = [...ten].reduce((s, c, i) => s + Number(c) * weights[i]!, 0);
  const dc = 11 - (sum % 11);
  return dc === 11 ? 0 : dc === 10 ? 1 : dc;
}

/** IBAN español válido (dígitos de control de la cuenta y del IBAN). */
export function demoSpanishIban(entity: string, office: string, account: string): string {
  const dc = `${cccControl(`00${entity}${office}`)}${cccControl(account)}`;
  const ccc = `${entity}${office}${dc}${account}`;
  // E = 14, S = 28, y «00» como dígitos de control provisionales.
  const check = 98 - Number(BigInt(`${ccc}142800`) % 97n);
  return `ES${String(check).padStart(2, '0')}${ccc}`;
}

const customerLabel = (c: {
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}) => c.companyName ?? ([c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente');

// ---------------------------------------------------------- fichero Norma 43

/** Texto en mayúsculas y sin acentos, como lo escriben los bancos. */
function bankText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 .,/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const alpha = (s: string, len: number) => bankText(s).padEnd(len, ' ').slice(0, len);
const numeric = (n: number, len: number) => String(Math.abs(n)).padStart(len, '0').slice(-len);
const aammdd = (iso: string) => `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;

/** Parte un texto en líneas de como mucho `width` caracteres sin cortar palabras. */
function wrapWords(text: string, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= width) {
      line = next;
      continue;
    }
    if (line) out.push(line);
    line = word.slice(0, width);
  }
  if (line) out.push(line);
  return out;
}

export interface N43Movement {
  /** YYYY-MM-DD */
  date: string;
  /** Céntimos con signo: + abono, − cargo. */
  amount: number;
  conceptCommon: string;
  conceptOwn: string;
  documentNumber?: string;
  reference1?: string;
  reference2?: string;
  /** Concepto que da el banco (registros 23, hasta 5 × 76 caracteres). */
  description: string;
}

/**
 * Extracto Norma 43 (cuaderno 43 de la AEB) de una cuenta, con los registros de
 * 80 posiciones que lee `parseN43File`: cabecera, movimientos con su concepto,
 * final de cuenta con los totales y fin de fichero.
 */
export function buildN43File(args: {
  entity: string;
  office: string;
  account: string;
  holder: string;
  from: string;
  to: string;
  /** Céntimos. */
  initialBalance: number;
  movements: N43Movement[];
}): string {
  const lines: string[] = [];
  const sign = (n: number) => (n < 0 ? '1' : '2');
  lines.push(
    [
      '11',
      args.entity,
      args.office,
      args.account,
      aammdd(args.from),
      aammdd(args.to),
      sign(args.initialBalance),
      numeric(args.initialBalance, 14),
      '978',
      '3',
      alpha(args.holder, 26),
      '   ',
    ].join(''),
  );
  for (const m of args.movements) {
    lines.push(
      [
        '22',
        '    ',
        args.office,
        aammdd(m.date),
        aammdd(m.date),
        m.conceptCommon.padStart(2, '0'),
        m.conceptOwn.padStart(3, '0'),
        sign(m.amount),
        numeric(m.amount, 14),
        m.documentNumber ? numeric(Number(m.documentNumber), 10) : ' '.repeat(10),
        alpha(m.reference1 ?? '', 12),
        alpha(m.reference2 ?? '', 16),
      ].join(''),
    );
    // El concepto en trozos de 38 sin partir palabras (el lector une los dos
    // trozos de cada registro con un espacio): dos por registro, hasta cinco.
    const parts = wrapWords(bankText(m.description), 38).slice(0, 10);
    for (let i = 0; i * 2 < parts.length; i++) {
      lines.push(
        `23${String(i + 1).padStart(2, '0')}${alpha(parts[i * 2] ?? '', 38)}${alpha(parts[i * 2 + 1] ?? '', 38)}`,
      );
    }
  }
  const debits = args.movements.filter((m) => m.amount < 0);
  const credits = args.movements.filter((m) => m.amount >= 0);
  const final = args.initialBalance + args.movements.reduce((s, m) => s + m.amount, 0);
  lines.push(
    [
      '33',
      args.entity,
      args.office,
      args.account,
      numeric(debits.length, 5),
      numeric(-debits.reduce((s, m) => s + m.amount, 0), 14),
      numeric(credits.length, 5),
      numeric(
        credits.reduce((s, m) => s + m.amount, 0),
        14,
      ),
      sign(final),
      numeric(final, 14),
      '978',
      '    ',
    ].join(''),
  );
  lines.push(`88${'9'.repeat(18)}${numeric(lines.length, 6)}${' '.repeat(54)}`);
  return `${lines.join('\r\n')}\r\n`;
}

// ------------------------------------------------------------------ siembra

export interface DemoBankingContext {
  db: PrismaAdminService;
  tenantId: string;
  ownerId: string | null;
  contracts: SeededContract[];
  /** Cifra un IBAN como lo hace el servicio (clave del tenant). */
  encryptSecret: (plain: string) => string;
  step: (name: string, fn: () => Promise<void>) => Promise<void>;
}

interface DemoMandate {
  id: string;
  customerId: string;
  reference: string;
  signedAt: Date;
  iban: string;
  bic: string;
  debtorName: string;
  email: string | null;
  /** Ya se cobraba antes de las remesas que siembra la demo (programa anterior). */
  collectedBefore: boolean;
  /** Ha tenido algún adeudo cobrado (para FRST/RCUR). */
  collected: boolean;
  lastCollectedAt: Date | null;
}

interface ReturnedDebit {
  code: 'AM04' | 'MD06';
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  paymentId: string;
  /** Céntimos. */
  amount: number;
  date: string;
}

interface ConfirmedRemittance {
  id: string;
  name: string;
  messageId: string;
  collectionDate: string;
  /** Céntimos de todos los adeudos (el banco abona la remesa entera). */
  total: number;
  returns: ReturnedDebit[];
}

export async function seedDemoBanking(ctx: DemoBankingContext): Promise<void> {
  const { db, tenantId, step } = ctx;
  const today = todayInTimezone('Europe/Madrid');
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const lastMonthStart = monthStart(y, m - 1);
  const lastMonthEnd = monthEnd(lastMonthStart.getUTCFullYear(), lastMonthStart.getUTCMonth());
  /** Primer mes con remesa sembrada (tres meses: los dos anteriores y el pasado). */
  const earliest = monthStart(y, m - 3);

  const tenant = await db.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { billingLegalName: true, name: true },
  });
  const creditorName = tenant.billingLegalName ?? tenant.name;
  const creditorIban = demoSpanishIban(BANK.entity, BANK.office, BANK.account);

  await step('acreedor SEPA y ajustes del banco', async () => {
    const data = {
      creditorName,
      creditorId: DEMO_CREDITOR_ID,
      creditorIbanEncrypted: ctx.encryptSecret(creditorIban),
      creditorBic: BANK.bic,
      prenoticeDays: PRENOTICE_DAYS,
      enabled: true,
      creditorAddress: 'Calle de Colón, 12',
      creditorPostalCode: '46004',
      creditorCity: 'Valencia',
      creditorCountry: 'ES',
      autoPrepare: false,
      lastAutoPreparedMonth: null,
    };
    await db.sepaSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    // Las reglas de conciliación que haya creado un comercial no pasan a la siguiente demo.
    await db.bankMatchRule.deleteMany({ where: { tenantId } });
    await db.tenant.update({
      where: { id: tenantId },
      data: {
        bankAutoReconcile: true,
        returnedPaymentFee: RETURN_FEE,
        // La asesoría de la demo: un buzón que no existe y sin envío automático.
        accountantEmail: 'asesoria@example.com',
        accountantReportFrequency: 'off',
        accountantReportLastPeriod: null,
      },
    });
  });

  // ------------------------------------------- quién paga por domiciliación
  const live = ctx.contracts.filter((c) => c.status !== 'ended' && !c.portal);
  const sepa = live.filter((c) => c.method === 'sepa_debit');
  await step('inquilinos que domicilian', async () => {
    // Si el azar ha dado pocos, algunos que pagan con tarjeta pasan a domiciliar
    // (primero los que llegaron hace poco: su primer adeudo va como FRST).
    const extra = live
      .filter((c) => c.method === 'card' && c.profile === 'good')
      .sort((a, b) => b.start.getTime() - a.start.getTime());
    for (const c of extra) {
      if (sepa.length >= SEPA_CUSTOMERS) break;
      await db.payment.updateMany({
        where: {
          tenantId,
          customerId: c.customerId,
          methodType: 'card',
          invoice: { kind: 'invoice' },
        },
        data: { methodType: 'sepa_debit' },
      });
      c.method = 'sepa_debit';
      sepa.push(c);
    }
  });

  // -------------------------------------------------------------- mandatos
  const mandates = new Map<string, DemoMandate>();
  await step('mandatos SEPA', async () => {
    const ended = ctx.contracts.filter((c) => c.status === 'ended' && c.method === 'sepa_debit');
    const ids = [...sepa, ...ended].map((c) => c.customerId);
    const customers = await db.customer.findMany({
      where: { tenantId, id: { in: ids } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        companyName: true,
        email: true,
        address: true,
        city: true,
        postalCode: true,
      },
    });
    const byId = new Map(customers.map((c) => [c.id, c]));
    const imported = addDays(today, -180);
    for (const [i, c] of [...sepa, ...ended].entries()) {
      const customer = byId.get(c.customerId);
      if (!customer) continue;
      const bank = DEBTOR_BANKS[i % DEBTOR_BANKS.length]!;
      const iban = demoSpanishIban(bank.entity, digits(4), digits(10));
      const debtorName = customerLabel(customer);
      const signedAt = new Date(
        Date.UTC(c.start.getUTCFullYear(), c.start.getUTCMonth(), c.start.getUTCDate()),
      );
      // Los inquilinos de antes del cambio traen el mandato del programa
      // anterior: su referencia y su fecha de firma se conservan.
      const fromPrevious = c.start < imported && i % 4 !== 3;
      const reference = fromPrevious
        ? `SM-${String(120 + i * 3).padStart(6, '0')}`
        : `MND-${randomRef(12)}`;
      const isEnded = c.status === 'ended';
      let signature: Prisma.SepaMandateUncheckedCreateInput = {
        tenantId,
        customerId: c.customerId,
        reference,
        ibanEncrypted: ctx.encryptSecret(iban),
        ibanLast4: iban.slice(-4),
        bic: bank.bic,
        signedAt,
        sequenceType: 'FRST',
        status: isEnded ? 'cancelled' : 'active',
        signatureStatus: 'external',
        debtorName,
        prenoticeDays: PRENOTICE_DAYS,
        // Los migrados, antes de la primera remesa de la demo.
        createdAt: fromPrevious ? addDays(earliest, -10) : signedAt,
      };
      if (!fromPrevious) {
        const debtor = {
          name: debtorName,
          address: customer.address ?? 'Calle de Cuba, 1',
          postalCode: customer.postalCode ?? '46006',
          city: customer.city ?? 'Valencia',
          country: 'ES',
        };
        const doc = buildSepaMandateDocument({
          reference,
          creditor: {
            name: creditorName,
            creditorId: DEMO_CREDITOR_ID,
            address: 'Calle de Colón, 12',
            postalCode: '46004',
            city: 'Valencia',
            country: 'ES',
          },
          debtor,
          iban,
          bic: bank.bic,
          prenoticeDays: PRENOTICE_DAYS,
          place: 'Valencia',
          date: formatDateLong(signedAt),
        });
        const text = sepaMandateText(doc);
        signature = {
          ...signature,
          signatureStatus: 'signed',
          debtorAddress: debtor.address,
          debtorPostalCode: debtor.postalCode,
          debtorCity: debtor.city,
          debtorCountry: debtor.country,
          signerName: debtorName,
          signatureMethod: 'typed',
          typedSignature: debtorName,
          documentText: text,
          documentHash: createHash('sha256').update(`${text}\nIBAN: ${iban}`).digest('hex'),
          // Direcciones de documentación (RFC 5737): no son de nadie.
          signedIp: `192.0.2.${10 + (i % 200)}`,
          signedUserAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
          signedAtTs: new Date(signedAt.getTime() + 11 * 3_600_000),
        };
      }
      const created = await db.sepaMandate.create({ data: signature, select: { id: true } });
      if (isEnded) continue;
      mandates.set(c.customerId, {
        id: created.id,
        customerId: c.customerId,
        reference,
        signedAt,
        iban,
        bic: bank.bic,
        debtorName,
        email: customer.email,
        collectedBefore: c.start < earliest,
        collected: false,
        lastCollectedAt: null,
      });
    }
  });

  const prenotice = (
    amountCents: number,
    collectionDate: string,
    invoiceNumber: string,
    md: DemoMandate,
  ) => {
    const amount = formatEur(amountCents / 100);
    const day = formatDateLong(dayDate(collectionDate));
    return {
      prenoticeStatus: md.email ? 'sent' : 'no_email',
      prenoticeRecipient: md.email,
      prenoticeSubject: `Aviso de cargo en tu cuenta: ${amount} el ${day}`,
      prenoticeText: [
        `El ${day} cargaremos ${amount} en tu cuenta terminada en ${md.iban.slice(-4)}, correspondiente a la factura ${invoiceNumber}.`,
        `Acreedor: ${creditorName} (identificador ${DEMO_CREDITOR_ID}). Referencia del mandato: ${md.reference}.`,
        'No tienes que hacer nada. Si ves algún error, contacta con nosotros antes de esa fecha.',
      ].join('\n\n'),
    };
  };

  // ----------------------------------------- remesas de los meses pasados
  const confirmed: ConfirmedRemittance[] = [];
  await step('remesas confirmadas', async () => {
    if (mandates.size === 0) return;
    for (const k of [3, 2, 1]) {
      const from = monthStart(y, m - k);
      // El cargo, hacia el día 12 (las facturas se emiten el día 1).
      const collection = nextSepaBusinessDay(isoDay(addDays(from, 11)));
      const invoices = await db.invoice.findMany({
        where: {
          tenantId,
          kind: 'invoice',
          status: 'paid',
          customerId: { in: [...mandates.keys()] },
          issueDate: { gte: from, lte: dayDate(collection) },
        },
        orderBy: { invoiceNumber: 'asc' },
        select: {
          id: true,
          invoiceNumber: true,
          total: true,
          customerId: true,
          payments: {
            where: { status: 'succeeded', methodType: 'sepa_debit' },
            select: { id: true, amount: true },
          },
        },
      });
      const rows = invoices.filter(
        (inv) => inv.payments.length === 1 && cents(inv.payments[0]!.amount) === cents(inv.total),
      );
      if (rows.length === 0) continue;
      const label = `${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;
      const name = `Remesa ${label}`;
      const messageId = `REM-${from.getUTCFullYear()}${String(from.getUTCMonth() + 1).padStart(2, '0')}-${randomRef(6)}`;
      const createdAt = at(isoDay(addDays(dayDate(collection), -(PRENOTICE_DAYS + 1))), 10);
      const confirmedAt = at(nextSepaBusinessDay(isoDay(addDays(dayDate(collection), 2))), 10);
      // El mes pasado, dos devoluciones (de mandatos que ya se cobraban).
      const returnCodes = new Map<string, 'AM04' | 'MD06'>();
      if (k === 1 && rows.length >= 3) {
        const recurring = rows.filter((r) => {
          const md = mandates.get(r.customerId!);
          return md && (md.collectedBefore || md.collected);
        });
        const pool = recurring.length >= 2 ? recurring : rows;
        returnCodes.set(pool[0]!.id, 'AM04');
        returnCodes.set(pool[1]!.id, 'MD06');
      }
      const txs: Pain008Transaction[] = [];
      const items: Prisma.SepaRemittanceItemCreateWithoutRemittanceInput[] = [];
      const returns: ReturnedDebit[] = [];
      const paidAt = at(collection, 9);
      for (const inv of rows) {
        const md = mandates.get(inv.customerId!)!;
        const payment = inv.payments[0]!;
        const amount = cents(inv.total);
        const sequenceType = md.collectedBefore || md.collected ? 'RCUR' : 'FRST';
        const endToEndId = `E2E-${inv.invoiceNumber}-${randomRef(4)}`
          .replace(/[^A-Za-z0-9-]/g, '')
          .slice(0, 35);
        const code = returnCodes.get(inv.id);
        txs.push({
          endToEndId,
          amountCents: amount,
          mandateReference: md.reference,
          mandateSignedDate: isoDay(md.signedAt),
          sequenceType,
          debtorName: md.debtorName,
          debtorIban: md.iban,
          debtorBic: md.bic,
          remittanceInfo: `Factura ${inv.invoiceNumber}`,
        });
        // El cobro de la factura es el de la remesa (con su referencia de adeudo).
        await db.payment.update({
          where: { id: payment.id },
          data: {
            paidAt,
            createdAt: confirmedAt,
            notes: `Remesa SEPA ${name} · ${endToEndId}`,
          },
        });
        await db.invoice.update({
          where: { id: inv.id },
          data: { paidAt, dueDate: dayDate(collection) },
        });
        if (code) {
          const returnedOn = nextSepaBusinessDay(
            isoDay(addDays(dayDate(collection), code === 'AM04' ? 3 : 5)),
          );
          const label = returnCodeLabel(code)!;
          // Devuelto por el banco: el cobro deja de contar y la factura vuelve a deberse.
          await db.payment.update({
            where: { id: payment.id },
            data: {
              status: 'failed',
              returnedAt: at(returnedOn, 10),
              returnCode: code,
              failureReason: `Devolución (conciliación N43): ${label}`,
            },
          });
          await db.invoice.update({
            where: { id: inv.id },
            data: { status: 'overdue', amountPaid: 0, paidAt: null },
          });
          const customer = ctx.contracts.find((c) => c.customerId === inv.customerId);
          returns.push({
            code,
            invoiceId: inv.id,
            invoiceNumber: inv.invoiceNumber,
            customerName: customer?.customerName ?? md.debtorName,
            paymentId: payment.id,
            amount,
            date: returnedOn,
          });
        } else {
          md.collected = true;
          md.lastCollectedAt = dayDate(collection);
        }
        items.push({
          tenant: { connect: { id: tenantId } },
          invoice: { connect: { id: inv.id } },
          mandate: { connect: { id: md.id } },
          amount,
          sequenceType,
          endToEndId,
          status: code ? 'returned' : 'collected',
          ...(code ? { failureReason: 'Devuelto por el banco', returnCode: code } : {}),
          payment: { connect: { id: payment.id } },
          ...prenotice(amount, collection, inv.invoiceNumber, md),
          prenoticeAt: createdAt,
        });
      }
      const xml = buildPain008({
        messageId,
        creditor: {
          name: creditorName,
          creditorId: DEMO_CREDITOR_ID,
          iban: creditorIban,
          bic: BANK.bic,
        },
        collectionDate: collection,
        transactions: txs,
      });
      const total = items.reduce((s, i) => s + i.amount, 0);
      const created = await db.sepaRemittance.create({
        data: {
          tenantId,
          name,
          messageId,
          collectionDate: dayDate(collection),
          status: 'confirmed',
          itemCount: items.length,
          totalAmount: total,
          xml,
          createdByUserId: ctx.ownerId,
          createdAt,
          confirmedAt,
          items: { create: items },
        },
        select: { id: true },
      });
      confirmed.push({
        id: created.id,
        name,
        messageId,
        collectionDate: collection,
        total,
        returns,
      });
    }
  });

  // La devolución MD06 (el titular pidió que se le devolviera): la factura se
  // anula con su rectificativa, como hace «Anular» en la ficha de la factura.
  const last = confirmed.find((r) => r.collectionDate >= isoDay(lastMonthStart));
  await step('rectificativa de la devolución', async () => {
    const md06 = last?.returns.find((r) => r.code === 'MD06');
    if (!md06) return;
    const original = await db.invoice.findUniqueOrThrow({
      where: { id: md06.invoiceId },
      include: { items: { orderBy: { position: 'asc' } } },
    });
    const day = nextSepaBusinessDay(isoDay(addDays(dayDate(md06.date), 2)));
    const issueDate = dayDate(day <= isoDay(lastMonthEnd) ? day : isoDay(lastMonthEnd));
    const year = issueDate.getUTCFullYear();
    const series =
      (await db.invoiceSeries.findFirst({
        where: { tenantId, isRectification: true, isActive: true, ownerId: null },
        orderBy: { createdAt: 'asc' },
      })) ??
      (await db.invoiceSeries.create({
        data: {
          tenantId,
          code: 'RECT',
          name: 'Rectificativas',
          prefix: 'R',
          yearScope: true,
          isDefault: false,
          isRectification: true,
        },
      }));
    const seq = series.numberingYear === year ? series.nextNumber : 1;
    const instant = at(isoDay(issueDate), 11);
    const neg = (v: unknown) => -round2(Number(v));
    await db.invoice.update({
      where: { id: original.id },
      data: { status: 'rectified', cancelledAt: instant },
    });
    await db.invoice.create({
      data: {
        tenantId,
        customerId: original.customerId,
        contractId: original.contractId,
        facilityId: original.facilityId,
        seriesId: series.id,
        sequenceNumber: seq,
        invoiceNumber: `${series.prefix}/${year}/${String(seq).padStart(5, '0')}`,
        status: 'paid',
        invoiceType: 'R4',
        rectifiesInvoiceId: original.id,
        rectificationReason:
          'El inquilino devolvió el recibo: tenía pactado un mes de cortesía que no se aplicó',
        correctionMethod: 'by_differences',
        issueDate,
        subtotal: neg(original.subtotal),
        taxAmount: neg(original.taxAmount),
        total: neg(original.total),
        amountPaid: neg(original.total),
        paidAt: instant,
        customerNameSnapshot: original.customerNameSnapshot,
        customerTaxIdSnapshot: original.customerTaxIdSnapshot,
        customerAddressSnapshot: original.customerAddressSnapshot,
        createdAt: instant,
        items: {
          create: original.items.map((it, i) => ({
            tenantId,
            description: it.description,
            quantity: 1,
            unitPrice: neg(it.unitPrice),
            taxRate: it.taxRate,
            taxCategory: it.taxCategory,
            taxAmount: neg(it.taxAmount),
            total: neg(it.total),
            relatedContractId: it.relatedContractId,
            relatedUnitId: it.relatedUnitId,
            periodStart: it.periodStart,
            periodEnd: it.periodEnd,
            position: i,
          })),
        },
      },
    });
    await db.invoiceSeries.update({
      where: { id: series.id },
      data: { nextNumber: seq + 1, numberingYear: year },
    });
  });

  // Gastos por el recibo devuelto (AM04): factura aparte, sin IVA.
  await step('gastos del recibo devuelto', async () => {
    const am04 = last?.returns.find((r) => r.code === 'AM04');
    if (!am04) return;
    const original = await db.invoice.findUniqueOrThrow({ where: { id: am04.invoiceId } });
    const series = await db.invoiceSeries.findFirst({
      where: { tenantId, isDefault: true, isActive: true, ownerId: null },
    });
    if (!series) return;
    const year = today.getUTCFullYear();
    const seq = series.numberingYear === year ? series.nextNumber : 1;
    await db.invoice.create({
      data: {
        tenantId,
        customerId: original.customerId,
        contractId: original.contractId,
        facilityId: original.facilityId,
        seriesId: series.id,
        sequenceNumber: seq,
        invoiceNumber: `${series.prefix}/${year}/${String(seq).padStart(5, '0')}`,
        status: 'issued',
        invoiceType: 'F1',
        issueDate: today,
        dueDate: addDays(today, 15),
        subtotal: RETURN_FEE,
        taxAmount: 0,
        total: RETURN_FEE,
        amountPaid: 0,
        returnFeeSourceId: am04.paymentId,
        customerNameSnapshot: original.customerNameSnapshot,
        customerTaxIdSnapshot: original.customerTaxIdSnapshot,
        customerAddressSnapshot: original.customerAddressSnapshot,
        items: {
          create: [
            {
              tenantId,
              description: `Gastos por recibo devuelto — factura ${original.invoiceNumber}`,
              quantity: 1,
              unitPrice: RETURN_FEE,
              taxRate: 0,
              taxCategory: 'N1',
              taxAmount: 0,
              total: RETURN_FEE,
              position: 0,
            },
          ],
        },
      },
    });
    await db.invoiceSeries.update({
      where: { id: series.id },
      data: { nextNumber: seq + 1, numberingYear: year },
    });
  });

  // Estado de cada mandato tras sus cobros (FRST hasta el primero cobrado).
  await step('estado de los mandatos', async () => {
    for (const md of mandates.values()) {
      const recurring = md.collectedBefore || md.collected;
      await db.sepaMandate.update({
        where: { id: md.id },
        data: {
          sequenceType: recurring ? 'RCUR' : 'FRST',
          lastCollectedAt:
            md.lastCollectedAt ?? (md.collectedBefore ? addDays(earliest, -25) : null),
        },
      });
    }
  });

  // ------------------------------------------- la remesa de este mes, sin confirmar
  await step('remesa de este mes', async () => {
    if (mandates.size === 0) return;
    const customerIds = [...mandates.keys()];
    const collection = nextSepaBusinessDay(earliestCollectionDate(PRENOTICE_DAYS, today));
    // Lo de este mes de quien domicilia aún no se ha cobrado: va en esta remesa.
    const thisMonth = await db.invoice.findMany({
      where: {
        tenantId,
        kind: 'invoice',
        status: 'paid',
        customerId: { in: customerIds },
        issueDate: { gte: monthStart(y, m) },
      },
      select: { id: true },
    });
    for (const inv of thisMonth) {
      await db.payment.deleteMany({
        where: { invoiceId: inv.id, methodType: 'sepa_debit', status: 'succeeded' },
      });
      await db.invoice.update({
        where: { id: inv.id },
        data: { status: 'issued', amountPaid: 0, paidAt: null, dueDate: dayDate(collection) },
      });
    }
    // Lo que entraría en una remesa nueva (como «Nueva remesa»).
    const plans = await db.paymentPlan.findMany({
      where: { tenantId, status: 'active' },
      select: { invoiceIds: true },
    });
    const inPlan = new Set(plans.flatMap((p) => p.invoiceIds));
    const eligible = (
      await db.invoice.findMany({
        where: {
          tenantId,
          kind: 'invoice',
          status: { in: ['issued', 'overdue'] },
          deletedAt: null,
          customerId: { in: customerIds },
          sepaRemittanceItems: { none: { status: { in: ['pending', 'collected'] } } },
          payments: { none: { status: { in: ['pending', 'processing'] } } },
        },
        orderBy: { invoiceNumber: 'asc' },
        select: { id: true, invoiceNumber: true, total: true, amountPaid: true, customerId: true },
      })
    ).filter((inv) => !inPlan.has(inv.id) && cents(inv.total) - cents(inv.amountPaid) > 0);
    if (eligible.length === 0) return;
    const createdAt = new Date(Date.now() - 20 * 60_000);
    const txs: Pain008Transaction[] = [];
    const items: Prisma.SepaRemittanceItemCreateWithoutRemittanceInput[] = [];
    for (const [i, inv] of eligible.entries()) {
      const md = mandates.get(inv.customerId!)!;
      const amount = cents(inv.total) - cents(inv.amountPaid);
      const sequenceType = md.collectedBefore || md.collected ? 'RCUR' : 'FRST';
      const endToEndId = demoEndToEndId(i + 1);
      txs.push({
        endToEndId,
        amountCents: amount,
        mandateReference: md.reference,
        mandateSignedDate: isoDay(md.signedAt),
        sequenceType,
        debtorName: md.debtorName,
        debtorIban: md.iban,
        debtorBic: md.bic,
        remittanceInfo: `Factura ${inv.invoiceNumber}`,
      });
      items.push({
        tenant: { connect: { id: tenantId } },
        invoice: { connect: { id: inv.id } },
        mandate: { connect: { id: md.id } },
        amount,
        sequenceType,
        endToEndId,
        status: 'pending',
        ...prenotice(amount, collection, inv.invoiceNumber, md),
        prenoticeAt: createdAt,
      });
    }
    const from = dayDate(collection);
    await db.sepaRemittance.create({
      data: {
        tenantId,
        name: `Remesa ${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`,
        messageId: DEMO_REMITTANCE_MESSAGE_ID,
        collectionDate: from,
        status: 'generated',
        itemCount: items.length,
        totalAmount: items.reduce((s, it) => s + it.amount, 0),
        xml: buildPain008({
          messageId: DEMO_REMITTANCE_MESSAGE_ID,
          creditor: {
            name: creditorName,
            creditorId: DEMO_CREDITOR_ID,
            iban: creditorIban,
            bic: BANK.bic,
          },
          collectionDate: collection,
          transactions: txs,
        }),
        createdByUserId: ctx.ownerId,
        createdAt,
        items: { create: items },
      },
    });
  });

  // ------------------------------------------- extracto Norma 43 del mes pasado
  await step('extracto bancario', async () => {
    const from = isoDay(lastMonthStart);
    const to = isoDay(lastMonthEnd);
    type Spec = N43Movement & {
      status: 'matched' | 'returned' | 'pending';
      matchedInvoiceId?: string;
      paymentId?: string;
      remittanceId?: string;
      autoMatched?: boolean;
    };
    const specs: Spec[] = [];
    if (last) {
      specs.push({
        date: last.collectionDate,
        amount: last.total,
        conceptCommon: '06',
        conceptOwn: '018',
        reference1: last.messageId.slice(0, 12),
        description: `ABONO REMESA ADEUDOS SEPA CORE ${last.messageId} ${last.name}`,
        status: 'matched',
        remittanceId: last.id,
      });
      for (const r of last.returns) {
        specs.push({
          date: r.date,
          amount: -r.amount,
          conceptCommon: '14',
          conceptOwn: '053',
          reference1: r.invoiceNumber.replace(/\D/g, '').slice(-12),
          description: `DEVOLUCION ADEUDO SEPA ${r.code} ${r.customerName} FACTURA ${r.invoiceNumber}`,
          status: 'returned',
          matchedInvoiceId: r.invoiceId,
          paymentId: r.paymentId,
        });
      }
    }
    // Transferencias de inquilinos que ya están conciliadas (la primera, sola).
    const transfers = await db.payment.findMany({
      where: {
        tenantId,
        status: 'succeeded',
        methodType: 'bank_transfer',
        paidAt: { gte: lastMonthStart, lt: addDays(lastMonthEnd, 1) },
        invoice: { kind: 'invoice' },
      },
      orderBy: { paidAt: 'asc' },
      take: 3,
      select: {
        id: true,
        amount: true,
        paidAt: true,
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            customer: { select: { firstName: true, lastName: true, companyName: true } },
          },
        },
      },
    });
    for (const [i, p] of transfers.entries()) {
      if (!p.invoice) continue;
      const name = p.invoice.customer ? customerLabel(p.invoice.customer) : 'Cliente';
      const auto = i === 0;
      await db.payment.update({
        where: { id: p.id },
        data: { notes: auto ? 'Conciliación N43 automática' : 'Conciliación N43' },
      });
      specs.push({
        date: isoDay(p.paidAt!),
        amount: cents(p.amount),
        conceptCommon: '04',
        conceptOwn: '002',
        description: auto
          ? `TRANSFERENCIA DE ${name} CONCEPTO ${p.invoice.invoiceNumber}`
          : `TRANSFERENCIA DE ${name} CONCEPTO ALQUILER TRASTERO`,
        status: 'matched',
        matchedInvoiceId: p.invoice.id,
        paymentId: p.id,
        autoMatched: auto,
      });
    }
    // Una transferencia sin conciliar: el importe coincide con una factura que se debe.
    const sepaCustomers = [...mandates.keys()];
    const owed = await db.invoice.findFirst({
      where: {
        tenantId,
        kind: 'invoice',
        status: 'overdue',
        amountPaid: 0,
        customerId: { notIn: sepaCustomers },
        payments: { none: {} },
      },
      orderBy: { dueDate: 'asc' },
      select: {
        total: true,
        customer: { select: { firstName: true, lastName: true, companyName: true } },
      },
    });
    if (owed) {
      specs.push({
        date: isoDay(addDays(lastMonthEnd, -3)),
        amount: cents(owed.total),
        conceptCommon: '04',
        conceptOwn: '002',
        description: `TRANSFERENCIA DE ${owed.customer ? customerLabel(owed.customer) : 'CLIENTE'} PAGO PENDIENTE`,
        status: 'pending',
      });
    }
    // Un cargo del banco que no es de ningún inquilino: «Crear gasto».
    specs.push({
      date: isoDay(addDays(lastMonthEnd, -1)),
      amount: -1210,
      conceptCommon: '17',
      conceptOwn: '010',
      description: 'COMISION MANTENIMIENTO CUENTA NEGOCIOS',
      status: 'pending',
    });
    specs.sort((a, b) => a.date.localeCompare(b.date));
    const content = buildN43File({
      entity: BANK.entity,
      office: BANK.office,
      account: BANK.account,
      holder: creditorName,
      from,
      to,
      initialBalance: 1_843_215,
      movements: specs,
    });
    // Se subió el primer día hábil después del mes (o ahora, si aún no ha llegado).
    const importedAt = new Date(
      Math.min(
        at(nextSepaBusinessDay(isoDay(addDays(lastMonthEnd, 1))), 8).getTime(),
        Date.now() - 60 * 60_000,
      ),
    );
    const matchedAt = importedAt;
    const parsed = parseN43File(content);
    const account = parsed.accounts[0];
    if (!account) return;
    const statement = await db.bankStatement.create({
      data: {
        tenantId,
        source: 'n43',
        filename: `BBVA_N43_${from.slice(0, 7)}.txt`,
        accountLabel: account.accountLabel,
        currency: account.currency,
        startDate: dayDate(from),
        endDate: dayDate(to),
        initialBalance: account.initialBalance,
        finalBalance: account.finalBalance,
        transactionCount: account.transactions.length,
        fileHash: createHash('sha256')
          .update(`${normalizedContent(content)}#0`)
          .digest('hex'),
        warnings: [...account.warnings, ...parsed.warnings],
        createdByUserId: ctx.ownerId,
        createdAt: importedAt,
      },
      select: { id: true },
    });
    const prints = fingerprints(account);
    await db.bankStatementTransaction.createMany({
      data: account.transactions.map((t, i) => {
        const s = specs[i]!;
        return {
          tenantId,
          statementId: statement.id,
          operationDate: t.operationDate ? dayDate(t.operationDate) : null,
          valueDate: t.valueDate ? dayDate(t.valueDate) : null,
          amount: t.amount,
          conceptCommon: t.conceptCommon || null,
          conceptOwn: t.conceptOwn || null,
          reference1: t.reference1 || null,
          reference2: t.reference2 || null,
          documentNumber: t.documentNumber || null,
          description: t.description || null,
          fingerprint: prints[i]!,
          status: s.status,
          matchedInvoiceId: s.matchedInvoiceId ?? null,
          matchedPaymentId: s.paymentId ?? null,
          matchedPaymentIds: s.paymentId ? [s.paymentId] : [],
          matchedRemittanceId: s.remittanceId ?? null,
          autoMatched: s.autoMatched ?? false,
          matchedAt: s.status === 'pending' ? null : matchedAt,
        };
      }),
    });
  });
}
