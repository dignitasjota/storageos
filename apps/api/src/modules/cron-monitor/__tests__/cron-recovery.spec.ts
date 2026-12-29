import { CronMonitorService } from '../cron-monitor.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { SchedulerRegistry } from '@nestjs/schedule';

/** En modo recuperación las tareas programadas no hacen nada. */
describe('tareas programadas en modo recuperación', () => {
  const previous = process.env.RECOVERY_MODE;
  afterEach(() => {
    if (previous === undefined) delete process.env.RECOVERY_MODE;
    else process.env.RECOVERY_MODE = previous;
  });

  async function fire(name: string, mode: string): Promise<boolean> {
    process.env.RECOVERY_MODE = mode;
    let ran = false;
    const job = {
      _callbacks: [
        () => {
          ran = true;
        },
      ],
      stop: jest.fn(),
    };
    const registry = { getCronJobs: () => new Map([[name, job]]) };
    const service = new CronMonitorService(
      registry as unknown as SchedulerRegistry,
      {} as PrismaAdminService,
    );
    // El registro en base de datos no es lo que se prueba aquí.
    Object.assign(service, {
      register: async () => undefined,
      forgetRemoved: async () => undefined,
      save: async () => undefined,
      remember: async () => undefined,
    });
    await service.onApplicationBootstrap();
    await job._callbacks[0]!();
    return ran;
  }

  it('el escalado de impagos no se ejecuta', async () => {
    await expect(fire('dunning.daily', 'true')).resolves.toBe(false);
  });

  it('la señal de vida del worker sigue', async () => {
    await expect(fire('workers.heartbeat', 'true')).resolves.toBe(true);
  });

  it('apagado, se ejecuta como siempre', async () => {
    await expect(fire('dunning.daily', '')).resolves.toBe(true);
  });
});
