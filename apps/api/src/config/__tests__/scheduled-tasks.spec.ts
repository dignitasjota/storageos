import {
  Injectable,
  type INestApplication,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from '@nestjs/common';
import { Cron, Interval, SchedulerRegistry, ScheduleModule, Timeout } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';

import { scheduleModuleOptions, scheduledTasksDisabled } from '../scheduled-tasks';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tarea de negocio simulada: un cron, un intervalo y un timeout que cuentan
 * sus ejecuciones, más hooks de ciclo de vida que cuentan sus llamadas.
 */
@Injectable()
class BusinessProbe implements OnModuleInit, OnApplicationBootstrap {
  readonly ticks = { cron: 0, interval: 0, timeout: 0 };
  initCalls = 0;
  bootCalls = 0;

  onModuleInit(): void {
    this.initCalls += 1;
  }

  onApplicationBootstrap(): void {
    this.bootCalls += 1;
  }

  @Cron('* * * * * *', { name: 'probe-cron' })
  onCron(): void {
    this.ticks.cron += 1;
  }

  @Interval('probe-interval', 20)
  onInterval(): void {
    this.ticks.interval += 1;
  }

  @Timeout('probe-timeout', 0)
  onTimeout(): void {
    this.ticks.timeout += 1;
  }
}

async function bootWith(env: NodeJS.ProcessEnv): Promise<{
  app: INestApplication;
  probe: BusinessProbe;
  registry: SchedulerRegistry;
}> {
  const moduleRef = await Test.createTestingModule({
    imports: [ScheduleModule.forRoot(scheduleModuleOptions(env))],
    providers: [BusinessProbe],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return {
    app,
    probe: app.get(BusinessProbe),
    registry: app.get(SchedulerRegistry),
  };
}

describe('DISABLE_SCHEDULED_TASKS', () => {
  describe('interpretación de la variable', () => {
    it('ausente, vacía o "false" = tareas activas (comportamiento normal)', () => {
      expect(scheduledTasksDisabled({})).toBe(false);
      expect(scheduledTasksDisabled({ DISABLE_SCHEDULED_TASKS: '' })).toBe(false);
      expect(scheduledTasksDisabled({ DISABLE_SCHEDULED_TASKS: 'false' })).toBe(false);
    });

    it('"true" y cualquier valor distinto de "false" = tareas desactivadas (fail-closed)', () => {
      expect(scheduledTasksDisabled({ DISABLE_SCHEDULED_TASKS: 'true' })).toBe(true);
      expect(scheduledTasksDisabled({ DISABLE_SCHEDULED_TASKS: 'yes' })).toBe(true);
      expect(scheduledTasksDisabled({ DISABLE_SCHEDULED_TASKS: 'TRUE' })).toBe(true);
    });

    it('no depende de ENABLE_WORKERS_IN_API', () => {
      expect(
        scheduledTasksDisabled({
          ENABLE_WORKERS_IN_API: 'false',
          DISABLE_SCHEDULED_TASKS: 'false',
        }),
      ).toBe(false);
      expect(
        scheduledTasksDisabled({ ENABLE_WORKERS_IN_API: 'true', DISABLE_SCHEDULED_TASKS: 'true' }),
      ).toBe(true);
    });

    it('las opciones de ScheduleModule apagan cron, intervalos y timeouts a la vez', () => {
      expect(scheduleModuleOptions({ DISABLE_SCHEDULED_TASKS: 'true' })).toEqual({
        cronJobs: false,
        intervals: false,
        timeouts: false,
      });
      expect(scheduleModuleOptions({})).toEqual({
        cronJobs: true,
        intervals: true,
        timeouts: true,
      });
    });
  });

  describe('con DISABLE_SCHEDULED_TASKS=true', () => {
    let app: INestApplication | undefined;

    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it('no registra ninguna tarea, ni en el instante del arranque', async () => {
      const boot = await bootWith({ DISABLE_SCHEDULED_TASKS: 'true' });
      app = boot.app;
      // Sin ventana: nada registrado en cuanto termina init().
      expect(boot.registry.getCronJobs().size).toBe(0);
      expect(boot.registry.getIntervals()).toHaveLength(0);
      expect(boot.registry.getTimeouts()).toHaveLength(0);
      expect(boot.probe.ticks).toEqual({ cron: 0, interval: 0, timeout: 0 });
    });

    it('ninguna tarea de negocio se ejecuta aunque pase tiempo', async () => {
      const boot = await bootWith({ DISABLE_SCHEDULED_TASKS: 'true' });
      app = boot.app;
      await wait(1300);
      expect(boot.probe.ticks).toEqual({ cron: 0, interval: 0, timeout: 0 });
    });

    it('los hooks de ciclo de vida siguen su curso (no son tareas programadas)', async () => {
      const boot = await bootWith({ DISABLE_SCHEDULED_TASKS: 'true' });
      app = boot.app;
      expect(boot.probe.initCalls).toBe(1);
      expect(boot.probe.bootCalls).toBe(1);
    });
  });

  describe('con DISABLE_SCHEDULED_TASKS=false (comportamiento original)', () => {
    let app: INestApplication | undefined;

    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it('registra cron, intervalo y timeout y los ejecuta', async () => {
      const boot = await bootWith({ DISABLE_SCHEDULED_TASKS: 'false' });
      app = boot.app;
      expect(boot.registry.getCronJobs().size).toBeGreaterThanOrEqual(1);
      expect(boot.registry.getIntervals().length).toBeGreaterThanOrEqual(1);
      expect(boot.registry.getTimeouts().length).toBeGreaterThanOrEqual(1);
      await wait(1300);
      expect(boot.probe.ticks.cron).toBeGreaterThanOrEqual(1);
      expect(boot.probe.ticks.interval).toBeGreaterThanOrEqual(1);
      expect(boot.probe.ticks.timeout).toBeGreaterThanOrEqual(1);
    });

    it('sin la variable el comportamiento es el mismo', async () => {
      const boot = await bootWith({});
      app = boot.app;
      await wait(1300);
      expect(boot.probe.ticks.interval).toBeGreaterThanOrEqual(1);
    });
  });
});
