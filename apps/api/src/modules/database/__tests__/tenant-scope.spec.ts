import { scopeArgs, tenantScopeExtension } from '../tenant-scope';

const A = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const scope = { tenantId: A };

describe('cliente administrador atado a un tenant', () => {
  it('no se crea sin tenant', () => {
    expect(() => tenantScopeExtension('')).toThrow();
    expect(() => tenantScopeExtension(undefined as unknown as string)).toThrow();
  });

  it('añade el tenant sin pisar el filtro que ya hubiera', () => {
    expect(scopeArgs('Contract', 'findUnique', { where: { id: 'x' } }, A)).toEqual({
      where: { id: 'x', AND: [scope] },
    });
    expect(
      scopeArgs('Contract', 'findMany', { where: { tenantId: B, AND: { id: 'x' } } }, A),
    ).toEqual({ where: { tenantId: B, AND: [{ id: 'x' }, scope] } });
    expect(scopeArgs('Contract', 'count', undefined, A)).toEqual({ where: { AND: [scope] } });
  });

  it('pone el tenant al crear, por el campo o por la relación', () => {
    expect(scopeArgs('ContractEvent', 'create', { data: { contractId: 'x' } }, A)).toEqual({
      data: { contractId: 'x', tenantId: A },
    });
    const contract = { connect: { id: 'x' } };
    expect(scopeArgs('ContractEvent', 'create', { data: { contract } }, A)).toEqual({
      data: { contract, tenant: { connect: { id: A } } },
    });
    expect(scopeArgs('ContractEvent', 'createMany', { data: [{}, {}] }, A)).toEqual({
      data: [scope, scope],
    });
  });

  it('rechaza escribir con el tenant de otro', () => {
    expect(() => scopeArgs('Contract', 'create', { data: { tenantId: B } }, A)).toThrow();
    expect(() =>
      scopeArgs('Contract', 'create', { data: { tenant: { connect: { id: B } } } }, A),
    ).toThrow();
    expect(() =>
      scopeArgs('Contract', 'update', { where: { id: 'x' }, data: { tenantId: B } }, A),
    ).toThrow();
    expect(() =>
      scopeArgs('Contract', 'upsert', { where: { id: 'x' }, create: {}, update: scopeB() }, A),
    ).toThrow();
  });

  it('en upsert acota el filtro y la fila nueva', () => {
    expect(
      scopeArgs('Contract', 'upsert', { where: { id: 'x' }, create: {}, update: {} }, A),
    ).toEqual({ where: { id: 'x', AND: [scope] }, create: scope, update: {} });
  });

  it('deja pasar las tablas sin tenant y no admite operaciones que no conoce', () => {
    const args = { where: { id: 'x' } };
    expect(scopeArgs('Tenant', 'findUnique', args, A)).toBe(args);
    expect(() => scopeArgs('Contract', 'findRaw', {}, A)).toThrow();
  });
});

function scopeB() {
  return { tenantId: B };
}
