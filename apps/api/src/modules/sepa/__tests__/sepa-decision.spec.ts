import {
  bankReason,
  decideConfirmationResume,
  decideSepaBankAction,
  isBeforeCollectionDay,
  isWholeRejected,
  wholeRejectedEntries,
  type SepaBankItem,
  type SepaSide,
} from '../sepa-decision';

import type { Pain002Report } from '../sepa-pain002';

describe('decideSepaBankAction', () => {
  // [lado, rechazado, adeudo, acción]
  const cases: [SepaSide, boolean, SepaBankItem | null, string][] = [
    ['tenant', false, null, 'accept'],
    ['tenant', false, { status: 'cancelled' }, 'accept'],
    ['tenant', true, null, 'unmatched'],
    ['tenant', true, { status: 'pending' }, 'reject'],
    ['tenant', true, { status: 'collected' }, 'return'],
    ['tenant', true, { status: 'unapplied' }, 'return_unapplied'],
    ['tenant', true, { status: 'unapplied', unappliedResolved: true }, 'already'],
    ['tenant', true, { status: 'cancelled' }, 'already'],
    ['platform', false, null, 'unmatched'],
    ['platform', false, { status: 'pending' }, 'accept'],
    ['platform', false, { status: 'collected' }, 'already'],
    ['platform', true, null, 'unmatched'],
    ['platform', true, { status: 'pending' }, 'reject'],
    ['platform', true, { status: 'collected' }, 'return'],
    ['platform', true, { status: 'bounced' }, 'already'],
    ['platform', true, { status: 'cancelled' }, 'unmatched'],
    ['platform', true, { status: 'pending', remittanceCancelled: true }, 'unmatched'],
  ];
  it.each(cases)('%s, rechazado %s, %j → %s', (side, rejected, item, action) => {
    expect(decideSepaBankAction(side, rejected, item)).toBe(action);
  });
});

describe('decideConfirmationResume', () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  const ago = (minutes: number) => new Date(now - minutes * 60_000);
  // [estado, confirmada, pendientes, resultado]
  const cases: [string, Date | null, number, string][] = [
    ['confirmed', ago(5), 1, 'resume'],
    ['confirmed', ago(4), 1, 'in_progress'],
    ['confirmed', ago(10), 0, 'closed'],
    ['confirmed', null, 1, 'closed'],
    ['cancelled', ago(10), 1, 'closed'],
    ['generated', null, 1, 'closed'],
  ];
  it.each(cases)('%s, %s, %s pendientes → %s', (status, confirmedAt, pendingItems, expected) => {
    expect(decideConfirmationResume({ status, confirmedAt, pendingItems, now })).toBe(expected);
  });
});

describe('isBeforeCollectionDay', () => {
  it.each([
    ['generated', '2027-01-09', true],
    ['generated', '2027-01-10', false],
    ['confirmed', '2027-01-09', false],
  ])('%s el %s → %s', (status, today, expected) => {
    expect(isBeforeCollectionDay(status, today, '2027-01-10')).toBe(expected);
  });
});

describe('rechazo de la remesa o de un bloque sin listar adeudos', () => {
  const report = (groupStatus: string | null, blockStatus: string | null): Pain002Report => ({
    originalMessageId: 'M',
    groupStatus,
    groupReasonCode: 'MS02',
    paymentInfos: [{ id: 'M-FRST', status: blockStatus, reasonCode: 'AM04' }],
    transactions: [],
  });
  const items = [
    { endToEndId: 'a', sequenceType: 'FRST' },
    { endToEndId: 'b', sequenceType: 'RCUR' },
  ];

  it.each([
    ['RJCT', null, ['a', 'b']],
    [null, 'RJCT', ['a']],
    ['CANC', null, ['a', 'b']],
    [null, null, []],
  ])('grupo %s, bloque FRST %s → %j', (group, block, ids) => {
    const r = report(group, block);
    expect(isWholeRejected(r)).toBe(ids.length > 0);
    expect(wholeRejectedEntries(r, items).map((e) => e.endToEndId)).toEqual(ids);
  });
});

describe('bankReason', () => {
  it('un código conocido lleva su etiqueta y uno desconocido se guarda tal cual', () => {
    const known = bankReason({ code: 'AM04', text: 'nota' });
    expect(known).toMatchObject({ knownCode: 'AM04', returnCode: 'AM04' });
    expect(known.detail).toMatch(/nota$/);
    expect(bankReason({ code: 'ZZ99', text: null })).toEqual({
      knownCode: null,
      returnCode: 'ZZ99',
      detail: 'ZZ99',
    });
    expect(bankReason({ code: null, text: null })).toMatchObject({ returnCode: null, detail: '' });
  });
});
