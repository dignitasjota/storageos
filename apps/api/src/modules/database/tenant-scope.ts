import { Prisma } from '@storageos/database';

/**
 * Cliente administrador atado a un tenant (`admin.forTenant(tenantId)`).
 *
 * El cliente administrador se salta RLS; esta extensión añade el tenant a cada
 * consulta sobre una tabla con `tenantId`, para que un `where` por `id` olvidado
 * no alcance filas de otro negocio.
 *
 * Qué NO cubre (Prisma no lo pasa por la extensión):
 *  - `include`/`select` de relaciones y escrituras anidadas (`items: { create }`);
 *  - `$queryRaw` y `$executeRaw`;
 *  - las tablas sin `tenantId` (`Tenant` y las globales), que pasan sin tocar.
 * Los identificadores que lleguen de fuera y se usen en una relación se siguen
 * comprobando antes.
 */

interface ModelInfo {
  /** La tabla tiene relación `tenant` (hace falta con entradas «checked»). */
  hasTenantRelation: boolean;
  /** Relaciones cuya clave ajena está en esta tabla. */
  owningRelations: string[];
}

const TENANT_MODELS = new Map<string, ModelInfo>(
  Prisma.dmmf.datamodel.models
    .filter((model) => model.fields.some((f) => f.name === 'tenantId'))
    .map((model) => [
      model.name,
      {
        hasTenantRelation: model.fields.some((f) => f.name === 'tenant' && f.kind === 'object'),
        owningRelations: model.fields
          .filter((f) => f.kind === 'object' && (f.relationFromFields?.length ?? 0) > 0)
          .map((f) => f.name),
      },
    ]),
);

const FILTERED = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
  'upsert',
]);
const CREATES = new Set(['create', 'createMany', 'createManyAndReturn']);

type Data = Record<string, unknown>;
type Args = { where?: Data; data?: Data | Data[]; create?: Data; update?: Data };

function foreign(model: string): Error {
  return new Error(`forTenant: ${model} con el tenant de otro negocio`);
}

/** El tenant que nombran unos datos, por el campo o por la relación. */
function assertOwnData(model: string, data: Data, tenantId: string): void {
  if (data.tenantId !== undefined && data.tenantId !== tenantId) throw foreign(model);
  if (data.tenant !== undefined) {
    const connect = (data.tenant as { connect?: { id?: unknown } }).connect;
    if (connect?.id !== tenantId) throw foreign(model);
  }
}

function withTenant(model: string, info: ModelInfo, data: Data, tenantId: string): Data {
  assertOwnData(model, data, tenantId);
  if (data.tenantId !== undefined || data.tenant !== undefined) return data;
  // Con `customer: { connect }` y similares Prisma no admite el campo suelto.
  const checked = info.owningRelations.some((name) => data[name] !== undefined);
  return checked && info.hasTenantRelation
    ? { ...data, tenant: { connect: { id: tenantId } } }
    : { ...data, tenantId };
}

/** Argumentos de una consulta con el tenant puesto. Exportada para las pruebas. */
export function scopeArgs(
  model: string,
  operation: string,
  args: unknown,
  tenantId: string,
): unknown {
  const info = TENANT_MODELS.get(model);
  if (!info) return args;
  if (!FILTERED.has(operation) && !CREATES.has(operation)) {
    throw new Error(`forTenant: operación ${operation} sin acotar`);
  }
  const next: Args = { ...((args ?? {}) as Args) };
  if (FILTERED.has(operation)) {
    // En `AND` y no mezclado: no pisa un `tenantId` que ya viniera en el filtro.
    const and = next.where?.AND;
    const previous = Array.isArray(and) ? and : and ? [and] : [];
    next.where = { ...next.where, AND: [...previous, { tenantId }] };
  }
  if (operation === 'upsert') {
    next.create = withTenant(model, info, next.create ?? {}, tenantId);
    assertOwnData(model, next.update ?? {}, tenantId);
  } else if (CREATES.has(operation)) {
    const data = next.data ?? {};
    next.data = Array.isArray(data)
      ? data.map((row) => withTenant(model, info, row, tenantId))
      : withTenant(model, info, data, tenantId);
  } else if (next.data && !Array.isArray(next.data)) {
    assertOwnData(model, next.data, tenantId);
  }
  return next;
}

export function tenantScopeExtension(tenantId: string): ReturnType<typeof Prisma.defineExtension> {
  // Con `undefined`, Prisma ignoraría el filtro y la consulta cruzaría tenants.
  if (!tenantId) throw new Error('forTenant: falta el tenant');
  return Prisma.defineExtension({
    name: 'tenant-scope',
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          return query(scopeArgs(model, operation, args, tenantId) as typeof args);
        },
      },
    },
  });
}
