import { generateKeyPairSync, sign } from 'node:crypto';

import { generateEnrolCode, hashEnrolCode } from '../gateway-code';
import { gatewaySigningString, verifyGatewaySignature } from '../gateway-signature';

describe('firma del gateway', () => {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString(
    'base64',
  );
  const request = {
    method: 'POST',
    path: '/v1/gateway/results?x=1',
    timestamp: '1797500000',
    body: Buffer.from('{"a":1}'),
  };
  const signature = sign(
    null,
    Buffer.from(gatewaySigningString(request)),
    pair.privateKey,
  ).toString('base64');
  const check = (over: Partial<typeof request> = {}, key = publicKey, sig = signature) =>
    verifyGatewaySignature({
      publicKey: key,
      signature: sig,
      signingString: gatewaySigningString({ ...request, ...over }),
    });

  it('vale para esa petición y solo para esa', () => {
    expect(check()).toBe(true);
    expect(check({ method: 'GET' })).toBe(false);
    expect(check({ path: '/v1/gateway/results' })).toBe(false);
    expect(check({ timestamp: '1797500001' })).toBe(false);
    expect(check({ body: Buffer.from('{"a":2}') })).toBe(false);
  });

  it('una clave o una firma mal formadas no revientan', () => {
    expect(check({}, 'nada')).toBe(false);
    expect(check({}, publicKey, '??')).toBe(false);
  });

  // El programa en Go firma igual: este texto es el contrato entre los dos.
  it('el texto que se firma no cambia', () => {
    expect(gatewaySigningString(request)).toBe(
      'TRASTEROS-GW1\nPOST\n/v1/gateway/results?x=1\n1797500000\n' +
        '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
    );
  });
});

describe('código de alta', () => {
  it('da igual cómo se teclee', () => {
    const code = generateEnrolCode();
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){2}$/);
    expect(hashEnrolCode(code.toLowerCase().replace(/-/g, ' '))).toBe(hashEnrolCode(code));
  });
});
