import {
  decideRedsysNotice,
  isRedsysNoticeClosed,
  readRedsysRestResponse,
  REDSYS_NOTICE_RULES,
  type RedsysSide,
} from '../redsys/redsys-decision';
import { encodeMerchantParameters, signRequest } from '../redsys/redsys-signature';

const KEY = Buffer.alloc(24, 7).toString('base64');
const cfg = { merchantCode: '999008881', terminal: '1', secretKey: KEY };

describe('decideRedsysNotice', () => {
  // [lado, estado de la orden, parámetros del aviso, acción]
  const cases: [RedsysSide, string, Record<string, string>, string][] = [
    ['tenant', 'pending', { Ds_Response: '0000' }, 'approve'],
    ['tenant', 'pending', { DS_RESPONSE: '0099' }, 'approve'],
    ['tenant', 'pending', { Ds_Response: '0100' }, 'deny'],
    ['tenant', 'pending', {}, 'deny'],
    ['tenant', 'pending', { Ds_Response: '0000', Ds_Amount: '1' }, 'mismatch'],
    ['tenant', 'pending', { Ds_Response: '0190', Ds_Amount: '1' }, 'deny'],
    ['tenant', 'paid', { Ds_Response: '0000' }, 'ignore'],
    ['platform', 'paid', { Ds_Response: '0000' }, 'approve'],
    ['platform', 'paid', { Ds_Response: '0000', Ds_Amount: '1' }, 'mismatch'],
    ['platform', 'failed', { Ds_Response: '0190' }, 'deny'],
  ];
  it.each(cases)('%s, orden %s, %j → %s', (side, orderStatus, params, action) => {
    const decision = decideRedsysNotice({ side, orderStatus, params, amountCents: 500, cfg });
    expect(decision.action).toBe(action);
  });

  it.each(['tenant', 'platform'] as const)('%s: cada acción lleva sus estados', (side) => {
    const rules = REDSYS_NOTICE_RULES[side];
    const decide = (params: Record<string, string>) =>
      decideRedsysNotice({ side, orderStatus: 'pending', params, amountCents: 500, cfg });
    expect(decide({ Ds_Response: '0000' })).toMatchObject({ from: rules.approvedFrom });
    expect(decide({ Ds_Response: '0190' })).toMatchObject({ from: rules.deniedFrom });
    expect(decide({ Ds_Response: '0000', Ds_Amount: '1' })).toMatchObject({
      from: rules.mismatchFrom,
    });
  });

  it('solo los negocios cierran una orden pagada antes de mirar el aviso', () => {
    expect(isRedsysNoticeClosed('tenant', 'paid')).toBe(true);
    expect(isRedsysNoticeClosed('platform', 'paid')).toBe(false);
  });
});

describe('readRedsysRestResponse', () => {
  const signed = (params: Record<string, string>, key = KEY) => {
    const mp = encodeMerchantParameters({ Ds_Order: '1234abcdef12', ...params });
    return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, '1234abcdef12', key) };
  };

  const cases: [string, Record<string, string> | null, object][] = [
    ['vacía', null, { outcome: 'unknown', reason: 'empty' }],
    ['con error', { errorCode: 'SIS0051' }, { outcome: 'error_code', code: 'SIS0051' }],
    ['sin parámetros', {}, { outcome: 'unknown', reason: 'missing_params' }],
    [
      'ilegible',
      { Ds_MerchantParameters: 'xx', Ds_Signature: 'x' },
      { outcome: 'unknown', reason: 'unreadable' },
    ],
    [
      'con la firma de otra clave',
      signed({ Ds_Response: '0000' }, Buffer.alloc(24, 9).toString('base64')),
      { outcome: 'unknown', reason: 'invalid_signature' },
    ],
    ['sin código', signed({}), { outcome: 'unknown', reason: 'no_code', dsResponse: '' }],
    ['aprobada', signed({ Ds_Response: '0000' }), { outcome: 'approved', dsResponse: '0000' }],
    ['denegada', signed({ Ds_Response: '0190' }), { outcome: 'denied', dsResponse: '0190' }],
    [
      'aprobada por otro importe',
      signed({ Ds_Response: '0000', Ds_Amount: '1' }),
      { outcome: 'mismatch', dsResponse: '0000' },
    ],
  ];
  it.each(cases)('%s', (_name, body, expected) => {
    expect(readRedsysRestResponse({ body, amountCents: 500, cfg })).toMatchObject(expected);
  });
});
