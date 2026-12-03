import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

import { platformEndToEndId } from '../../billing-saas/platform-sepa/platform-sepa-remittance.service';
import { buildPain008, type Pain008Transaction } from '../sepa-pain008';

/**
 * Valida el fichero de adeudos (pain.008.001.02) contra el esquema oficial de
 * ISO 20022 (copia en `fixtures/pain.008.001.02.xsd`) con `xmllint`. Un fichero
 * fuera de esquema lo rechaza el banco entero, no solo un adeudo. Vale para las
 * remesas de la plataforma y las de los tenants (mismo generador).
 *
 * En la CI `xmllint` es obligatorio (lo instala el workflow); en local, si no
 * está instalado, se salta.
 */
const XSD = path.join(__dirname, 'fixtures', 'pain.008.001.02.xsd');

function hasXmllint(): boolean {
  try {
    execFileSync('xmllint', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const describeXsd = hasXmllint() || process.env.CI ? describe : describe.skip;

function validate(doc: string): string {
  try {
    execFileSync('xmllint', ['--noout', '--nonet', '--schema', XSD, '-'], {
      input: doc,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return 'ok';
  } catch (err) {
    const stderr = (err as { stderr?: Buffer }).stderr;
    return stderr ? stderr.toString() : String(err);
  }
}

const creditor = {
  name: 'Urbanbox Soluciones SL',
  creditorId: 'ES23ZZZ47690558N',
  iban: 'ES9121000418450200051332',
  bic: 'BBVAESMM',
};

function tx(over: Partial<Pain008Transaction> = {}): Pain008Transaction {
  return {
    endToEndId: 'E2E-1',
    amountCents: 9559,
    mandateReference: 'MND-ABCDEF123456',
    mandateSignedDate: '2026-10-01',
    sequenceType: 'FRST',
    debtorName: 'Trasteros Ribera SL',
    debtorIban: 'ES7620770024003102575766',
    debtorBic: null,
    remittanceInfo: 'Suscripcion TrasterOS 2026-12-05',
    ...over,
  };
}

describeXsd('pain.008.001.02 contra el XSD oficial', () => {
  it('FRST y RCUR en bloques separados, con y sin BIC', () => {
    const xml = buildPain008({
      messageId: 'REM-SAAS-TEST-1',
      creditor,
      collectionDate: '2026-12-10',
      transactions: [
        tx({ endToEndId: 'E2E-A', sequenceType: 'FRST' }),
        tx({ endToEndId: 'E2E-B', sequenceType: 'RCUR', debtorBic: 'CAIXESBBXXX' }),
        tx({ endToEndId: 'E2E-C', sequenceType: 'RCUR', amountCents: 123456 }),
      ],
    });
    expect(validate(xml)).toBe('ok');
    expect(xml).toContain('<SeqTp>FRST</SeqTp>');
    expect(xml).toContain('<SeqTp>RCUR</SeqTp>');
  });

  it('un BIC mal formado (BBVAES00, ABCDESMO) no invalida el fichero: va NOTPROVIDED', () => {
    const xml = buildPain008({
      messageId: 'REM-SAAS-TEST-2',
      creditor: { ...creditor, bic: 'BBVAES00' },
      collectionDate: '2026-12-10',
      transactions: [
        tx({ endToEndId: 'E2E-D', debtorBic: 'BBVAES00' }),
        tx({ endToEndId: 'E2E-E', debtorBic: 'ABCDESMO' }),
      ],
    });
    expect(validate(xml)).toBe('ok');
    expect(xml).not.toContain('BBVAES00');
    expect(xml).not.toContain('ABCDESMO');
  });

  it('nombres raros, vacíos o muy largos', () => {
    const xml = buildPain008({
      messageId: 'REM-SAAS-TEST-3',
      creditor,
      collectionDate: '2026-12-10',
      transactions: [
        tx({ endToEndId: 'E2E-F', debtorName: 'Ñandú & «Cía» <script> 😀' }),
        tx({ endToEndId: 'E2E-G', debtorName: '' }),
        tx({ endToEndId: 'E2E-H', debtorName: 'x'.repeat(200) }),
      ],
    });
    expect(validate(xml)).toBe('ok');
  });

  it('los identificadores de adeudo de la plataforma caben y son distintos entre tenants parecidos', () => {
    const period = new Date('2026-12-15T00:00:00Z');
    const a = platformEndToEndId(
      'trasteros-madrid-norte',
      '0190a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b',
      period,
      0,
    );
    const b = platformEndToEndId(
      'trasteros-madrid-sur',
      '0190a2b3-c4d5-7e6f-8a9b-9f8e7d6c5b4a',
      period,
      0,
    );
    const r = platformEndToEndId(
      'trasteros-madrid-norte',
      '0190a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b',
      period,
      12,
    );
    expect(a).not.toBe(b);
    for (const id of [a, b, r]) expect(id.length).toBeLessThanOrEqual(35);
    const xml = buildPain008({
      messageId: 'REM-SAAS-TEST-4',
      creditor,
      collectionDate: '2026-12-10',
      transactions: [tx({ endToEndId: a }), tx({ endToEndId: b }), tx({ endToEndId: r })],
    });
    expect(validate(xml)).toBe('ok');
  });
});
