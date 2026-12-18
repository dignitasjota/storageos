import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildRestore,
  desiredPeers,
  diffPeers,
  isTunnelAddress,
  parseAllowedIps,
  validateSession,
} from './rules.mjs';

const K1 = 'YAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=';
const K2 = 'aHViLXB1YmxpYy1rZXktZm9yLWUyZS10ZXN0cy0wMDA=';
const K3 = 'dGVjaC1wdWJsaWMta2V5LWZvci1lMmUtdGVzdHMtMDA=';
const ID = '0193b1a2-7c3d-7e4f-8a9b-0c1d2e3f4a5b';

const session = (over = {}) => ({
  sessionId: ID,
  gatewayAddress: '10.99.0.4',
  technicianAddress: '10.99.0.5',
  technicianPublicKey: K1,
  gatewayPublicKey: K2,
  ...over,
});

test('solo direcciones de clientes del túnel', () => {
  assert.equal(isTunnelAddress('10.99.0.4'), true);
  assert.equal(isTunnelAddress('10.99.0.1'), false);
  assert.equal(isTunnelAddress('10.99.255.255'), false);
  assert.equal(isTunnelAddress('10.98.0.4'), false);
  assert.equal(isTunnelAddress('10.99.0.4/32'), false);
  assert.equal(isTunnelAddress('10.99.0.4; rm -rf /'), false);
});

test('rechaza lo que no cuadra', () => {
  assert.deepEqual(validateSession(session()).gatewayPublicKey, K2);
  assert.equal(validateSession(session({ gatewayPublicKey: null })).gatewayPublicKey, null);
  assert.throws(() => validateSession(session({ sessionId: 'x' })));
  assert.throws(() => validateSession(session({ technicianPublicKey: 'corta' })));
  assert.throws(() => validateSession(session({ technicianAddress: '10.99.0.4' })));
  assert.throws(() => validateSession(session({ gatewayPublicKey: K1 })));
  assert.throws(() => validateSession(session({ gatewayAddress: '192.168.1.10' })));
});

test('una clave o una dirección repetida no pasa a otra sesión', () => {
  const peers = desiredPeers([
    session(),
    session({
      sessionId: '0193b1a2-7c3d-7e4f-8a9b-0c1d2e3f4a5c',
      gatewayAddress: '10.99.0.6',
      technicianAddress: '10.99.0.5',
      technicianPublicKey: K3,
      gatewayPublicKey: null,
    }),
  ]);
  assert.equal(peers.size, 2);
  assert.equal(peers.get(K1), '10.99.0.5');
  assert.equal(peers.has(K3), false);
});

test('diff: añade, cambia y quita', () => {
  const current = new Map([
    [K1, '10.99.0.9/32'],
    [K3, '10.99.0.7/32'],
  ]);
  const desired = new Map([
    [K1, '10.99.0.5'],
    [K2, '10.99.0.4'],
  ]);
  const { set, remove } = diffPeers(current, desired);
  assert.deepEqual(set, [
    { key: K1, allowedIp: '10.99.0.5/32' },
    { key: K2, allowedIp: '10.99.0.4/32' },
  ]);
  assert.deepEqual(remove, [K3]);
});

test('lee la salida de wg', () => {
  const m = parseAllowedIps(`${K1}\t10.99.0.5/32\n${K2}\t(none)\n\n`);
  assert.equal(m.get(K1), '10.99.0.5/32');
  assert.equal(m.get(K2), '(none)');
});

test('reglas: solo técnico → puerto 22 de su gateway, y nada sin la clave del gateway', () => {
  const rules = buildRestore([
    session(),
    session({
      gatewayPublicKey: null,
      gatewayAddress: '10.99.0.8',
      technicianAddress: '10.99.0.9',
    }),
  ]);
  assert.match(rules, /-s 10\.99\.0\.5\/32 -d 10\.99\.0\.4\/32 -p tcp --dport 22/);
  assert.doesNotMatch(rules, /10\.99\.0\.9/);
  assert.match(rules, /-A TRST-MAINT -j DROP\nCOMMIT/);
});
