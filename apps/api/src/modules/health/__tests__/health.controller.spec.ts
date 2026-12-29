import { ServiceUnavailableException } from '@nestjs/common';

import { HealthController } from '../health.controller';

function controller(admin: unknown, store: Record<string, string>) {
  const client = { ping: async () => 'PONG', get: async (key: string) => store[key] ?? null };
  return new HealthController(admin as never, { client: Promise.resolve(client) } as never);
}

/** `$queryRaw` recibe la plantilla: la primera parte dice de qué consulta se trata. */
const admin = (migration: () => Promise<unknown>) => ({
  $queryRaw: (sql: TemplateStringsArray) =>
    sql[0]!.includes('_prisma_migrations') ? migration() : Promise.resolve([{ ok: 1 }]),
});

describe('health: versión desplegada', () => {
  const previous = process.env.APP_VERSION;
  beforeAll(() => (process.env.APP_VERSION = 'abc123'));
  afterAll(() => {
    if (previous === undefined) delete process.env.APP_VERSION;
    else process.env.APP_VERSION = previous;
  });

  it('ready dice el commit y la última migración aplicada', async () => {
    const health = controller(
      admin(async () => [{ migration_name: '20270101000000_ejemplo' }]),
      {},
    );
    expect(health.check().version).toBe('abc123');
    await expect(health.ready()).resolves.toMatchObject({
      status: 'ok',
      version: 'abc123',
      migration: '20270101000000_ejemplo',
    });
  });

  it('no poder leer la migración no deja el servicio como no listo', async () => {
    const health = controller(
      admin(() => Promise.reject(new Error('sin permiso'))),
      {},
    );
    await expect(health.ready()).resolves.toMatchObject({ status: 'ok', migration: null });
  });

  it('worker dice su propia versión', async () => {
    const health = controller(
      admin(async () => []),
      {
        'workers:heartbeat': '2027-01-01T00:00:00.000Z',
        'workers:version': 'def456',
      },
    );
    await expect(health.worker()).resolves.toMatchObject({ version: 'def456' });
    await expect(
      controller(
        admin(async () => []),
        {},
      ).worker(),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
