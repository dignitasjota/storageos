import {
  countPending,
  desiredCodes,
  type PlanCredential,
  planOrders,
  type PlanOrder,
} from '../gateway-plan';

const NOW = new Date('2026-12-17T10:00:00Z');
const F = 'facility';

function credential(over: Partial<PlanCredential> = {}): PlanCredential {
  return {
    id: 'c1',
    status: 'active',
    method: 'pin',
    hardwareNumber: 1000001,
    rfidUid: null,
    secretHash: 'h1',
    secretEncrypted: 'e1',
    allowedFacilityIds: [F],
    allowedUnitIds: ['u1'],
    allowedHours: {},
    bypassCurfew: false,
    maxUses: null,
    usesCount: 0,
    firstUsedAt: null,
    validFrom: null,
    expiresAt: null,
    ...over,
  };
}

const DOORS = [
  { door: 2, facilityId: F, unitId: 'u1' },
  { door: 1, facilityId: F, unitId: null },
  { door: 3, facilityId: F, unitId: 'u2' },
];
const desired = (over: Partial<PlanCredential> = {}, doors = DOORS) =>
  desiredCodes([credential(over)], doors, NOW);

function order(over: Partial<PlanOrder> = {}): Map<string, PlanOrder> {
  const o = {
    id: 'o1',
    ref: '1000001',
    kind: 'put',
    status: 'applied',
    fingerprint: desired().get('1000001')!.fingerprint,
    finishedAt: null,
    ...over,
  };
  return new Map([[o.ref, o]]);
}
const sentPut = new Map([['1000001', { kind: 'put', credentialId: 'c1' }]]);

describe('desiredCodes', () => {
  it('junta en una ficha las puertas comunes y la de su trastero', () => {
    expect(desired().get('1000001')?.doors).toEqual([1, 2]);
  });

  it.each([
    ['suspendido', { status: 'suspended' as const }],
    ['caducado', { expiresAt: new Date('2026-12-17T09:59:59Z') }],
    ['de otro local', { allowedFacilityIds: ['otro'] }],
    ['sin PIN recuperable', { secretEncrypted: null }],
    ['QR', { method: 'qr' as const }],
    ['pase gastado', { maxUses: 1, usesCount: 1, firstUsedAt: new Date('2026-12-17T09:00:00Z') }],
  ])('no está en la controladora: %s', (_name, over) => {
    expect(desired(over).size).toBe(0);
  });

  it('un pase en su visita sigue', () => {
    const over = { maxUses: 1, usesCount: 1, firstUsedAt: new Date('2026-12-17T09:50:00Z') };
    expect(desired(over).size).toBe(1);
  });

  it('una tarjeta se identifica por su número', () => {
    expect([...desired({ method: 'rfid', rfidUid: 'ab12cd34' }).keys()]).toEqual(['AB12CD34']);
  });

  it('un PIN nuevo cambia la huella; usar el pase, no', () => {
    const before = desired().get('1000001')!.fingerprint;
    expect(desired({ secretHash: 'h2' }).get('1000001')!.fingerprint).not.toBe(before);
    expect(desired({ usesCount: 5 }).get('1000001')!.fingerprint).toBe(before);
  });
});

describe('planOrders', () => {
  const none = new Map<string, never>();
  const kinds = (p: ReturnType<typeof planOrders>) => p.create.map((o) => o.kind);

  it('pide lo que falta y no repite lo que ya está', () => {
    expect(kinds(planOrders(desired(), none, none, NOW))).toEqual(['put']);
    for (const status of ['pending', 'delivered', 'applied']) {
      expect(planOrders(desired(), order({ status }), sentPut, NOW)).toEqual({
        create: [],
        supersede: [],
      });
    }
  });

  it('un cambio sustituye a la orden que aún estaba viva', () => {
    const plan = planOrders(
      desired({ secretHash: 'h2' }),
      order({ status: 'delivered' }),
      sentPut,
      NOW,
    );
    expect(kinds(plan)).toEqual(['put']);
    expect(plan.supersede).toEqual(['o1']);
  });

  it('quita lo que salió, aunque no se sepa si llegó', () => {
    const plan = planOrders(new Map(), order({ status: 'delivered' }), sentPut, NOW);
    expect(plan.create).toEqual([{ kind: 'remove', ref: '1000001', credentialId: 'c1' }]);
    expect(plan.supersede).toEqual(['o1']);
  });

  it('lo que nunca salió se descarta sin más', () => {
    const plan = planOrders(new Map(), order({ status: 'pending' }), none, NOW);
    expect(plan).toEqual({ create: [], supersede: ['o1'] });
  });

  it('quita también cuando la última orden, sin salir, sustituía a otra que sí salió', () => {
    const plan = planOrders(new Map(), order({ id: 'o2', status: 'pending' }), sentPut, NOW);
    expect(kinds(plan)).toEqual(['remove']);
  });

  it('quitado es quitado', () => {
    const removed = order({ kind: 'remove', fingerprint: null });
    const sent = new Map([['1000001', { kind: 'remove', credentialId: 'c1' }]]);
    expect(planOrders(new Map(), removed, sent, NOW).create).toEqual([]);
    // y si vuelve a pagar, se escribe otra vez
    expect(kinds(planOrders(desired(), removed, sent, NOW))).toEqual(['put']);
  });

  it('reintenta lo rechazado pasado un tiempo, y quitar antes que poner', () => {
    const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
    const put = (min: number) =>
      planOrders(desired(), order({ status: 'failed', finishedAt: ago(min) }), sentPut, NOW);
    expect(put(10).create).toEqual([]);
    expect(kinds(put(61))).toEqual(['put']);
    const remove = (min: number) =>
      planOrders(
        new Map(),
        order({ kind: 'remove', status: 'failed', finishedAt: ago(min) }),
        sentPut,
        NOW,
      );
    expect(remove(3).create).toEqual([]);
    expect(kinds(remove(6))).toEqual(['remove']);
  });
});

describe('countPending', () => {
  const count = (codes = desired(), orders: Map<string, PlanOrder> = new Map()) =>
    countPending(codes, [...orders.values()], NOW);

  it('sin ninguna orden todavía, lo que falta ya cuenta', () => {
    expect(count()).toBe(1);
    expect(count(desired(), order())).toBe(0);
  });

  it('un cambio sin mandar cuenta, aunque la versión anterior esté puesta', () => {
    expect(count(desired({ secretHash: 'h2' }), order())).toBe(1);
  });

  it('lo que sobra en la puerta cuenta hasta que se quita', () => {
    expect(count(new Map(), order())).toBe(1);
    expect(count(new Map(), order({ kind: 'remove', status: 'pending' }))).toBe(1);
    expect(count(new Map(), order({ kind: 'remove', status: 'applied' }))).toBe(0);
  });

  it('lo que espera a su hora y lo rechazado no está en camino', () => {
    const later = desired({ validFrom: new Date(NOW.getTime() + 86_400_000) });
    const fingerprint = later.get('1000001')!.fingerprint;
    expect(count(later, order({ status: 'delivered', fingerprint }))).toBe(0);
    expect(count(desired(), order({ status: 'delivered' }))).toBe(1);
    expect(count(desired(), order({ status: 'failed' }))).toBe(0);
  });
});
