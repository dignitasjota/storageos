import type { BenchmarkService as Service } from '../benchmark.service';

/** La caché diaria está apagada en pruebas: se carga el servicio como en producción. */
function loadService(units: (tenantId?: string) => unknown[]): Service {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let service: Service | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { BenchmarkService } = require('../benchmark.service') as {
      BenchmarkService: new (admin: unknown) => Service;
    };
    service = new BenchmarkService({
      unit: {
        findMany: async ({ where }: { where: { tenantId?: string } }) => units(where.tenantId),
      },
    });
  });
  process.env.NODE_ENV = previous;
  return service!;
}

const unit = (tenantId: string, price: number) => ({
  tenantId,
  status: 'occupied',
  basePriceMonthly: price,
  areaM2: 4,
});

describe('BenchmarkService', () => {
  it('sin muestra suficiente no dice cuántos operadores hay', async () => {
    const service = loadService(() => Array.from({ length: 9 }, (_, i) => unit(`t${i}`, 50)));
    await expect(service.getBenchmark('t1')).resolves.toEqual({
      available: false,
      sampleSize: 0,
    });
  });

  it('la respuesta del día no cambia aunque cambien los precios', async () => {
    let price = 50;
    const service = loadService(() => [
      ...Array.from({ length: 11 }, (_, i) => unit(`t${i}`, 40 + i * 7)),
      unit('me', price),
    ]);
    const first = await service.getBenchmark('me');
    expect(first.sampleSize).toBe(10);
    price = 500;
    await expect(service.getBenchmark('me')).resolves.toEqual(first);
  });
});
