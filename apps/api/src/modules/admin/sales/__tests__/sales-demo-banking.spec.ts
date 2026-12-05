import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { isValidIban } from '@storageos/shared';

import { parseN43File } from '../../../bank-reconciliation/n43-parser';
import { parsePain002 } from '../../../sepa/sepa-pain002';
import {
  buildN43File,
  DEMO_REMITTANCE_MESSAGE_ID,
  demoEndToEndId,
  demoSpanishIban,
} from '../sales-demo-banking';

const DOCS = path.join(__dirname, '..', '..', '..', '..', '..', '..', '..', 'docs', 'demo');

describe('cobros por banco de la demo', () => {
  it('genera IBAN españoles válidos (control de la cuenta y del IBAN)', () => {
    expect(demoSpanishIban('2100', '0418', '0200051332')).toBe('ES9121000418450200051332');
    for (const entity of ['0182', '2100', '0049', '1465']) {
      expect(isValidIban(demoSpanishIban(entity, '1234', '0123456789'))).toBe(true);
    }
  });

  it('el extracto Norma 43 se lee sin avisos, con sus importes y saldos', () => {
    const content = buildN43File({
      entity: '0182',
      office: '6035',
      account: '0201234567',
      holder: 'Trasteros Demo SL',
      from: '2026-11-01',
      to: '2026-11-30',
      initialBalance: 1_843_215,
      movements: [
        {
          date: '2026-11-12',
          amount: 245_000,
          conceptCommon: '06',
          conceptOwn: '018',
          reference1: 'REM-202611',
          description: 'ABONO REMESA ADEUDOS SEPA CORE REM-202611-ABC Remesa noviembre 2026',
        },
        {
          date: '2026-11-17',
          amount: -10_285,
          conceptCommon: '14',
          conceptOwn: '053',
          description:
            'DEVOLUCION ADEUDO SEPA AM04 Lucía García López FACTURA FA/2026/00123 con un concepto largo que ocupa más de un registro',
        },
      ],
    });
    const parsed = parseN43File(content);
    expect(parsed.warnings).toEqual([]);
    const account = parsed.accounts[0]!;
    expect(account.warnings).toEqual([]);
    expect(account.accountLabel).toBe('0182 6035 0201234567');
    expect(account.transactions.map((t) => t.amount)).toEqual([245_000, -10_285]);
    expect(account.finalBalance).toBe(1_843_215 + 245_000 - 10_285);
    expect(account.transactions[1]!.description).toContain('AM04 LUCIA GARCIA LOPEZ');
    expect(account.transactions[1]!.description).toContain('FA/2026/00123');
  });

  it('los ficheros de ejemplo para la demo se leen bien', () => {
    const n43 = parseN43File(readFileSync(path.join(DOCS, 'ejemplo-extracto-n43.txt'), 'utf8'));
    expect(n43.warnings).toEqual([]);
    expect(n43.accounts[0]!.warnings).toEqual([]);
    expect(n43.accounts[0]!.transactions.length).toBeGreaterThan(3);
    const pain002 = parsePain002(
      readFileSync(path.join(DOCS, 'ejemplo-respuesta-banco-pain002.xml'), 'utf8'),
    );
    expect(pain002?.originalMessageId).toBe(DEMO_REMITTANCE_MESSAGE_ID);
    expect(pain002?.transactions).toEqual([
      expect.objectContaining({
        endToEndId: demoEndToEndId(2),
        status: 'RJCT',
        reasonCode: 'AM04',
      }),
    ]);
  });
});
