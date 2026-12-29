import { getQueueToken } from '@nestjs/bullmq';
import request from 'supertest';

import { logContext, logStore } from '../src/common/logging/request-context';
import { TracedWorker } from '../src/common/logging/traced-bull';
import { LandingService } from '../src/modules/landing/landing.service';
import { QUEUE_REPORTS } from '../src/modules/queues/queue-names';
import { ReportsProcessor } from '../src/modules/reports/reports.processor';

import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

describe('Identificador de petición (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('cada respuesta lleva el suyo y no respeta el de un extraño', async () => {
    const first = await request(app.getHttpServer()).get('/health').expect(200);
    const second = await request(app.getHttpServer())
      .get('/health')
      .set('X-Request-Id', 'elegido-desde-fuera')
      .expect(200);
    expect(first.headers['x-request-id']).toMatch(/^[0-9a-f]{16}$/);
    expect(second.headers['x-request-id']).toMatch(/^[0-9a-f]{16}$/);
    expect(second.headers['x-request-id']).not.toBe(first.headers['x-request-id']);
  });

  it('un error 500 devuelve el código que sale en el registro', async () => {
    let logged: Record<string, string> = {};
    const spy = jest.spyOn(app.get(LandingService), 'getBrand').mockImplementation(async () => {
      logged = logContext();
      throw new Error('fallo provocado');
    });
    const res = await request(app.getHttpServer()).get('/public/landing/brand/cualquiera');
    spy.mockRestore();

    expect(res.status).toBe(500);
    const id = res.headers['x-request-id'] as string;
    expect(res.body.requestId).toBe(id);
    expect(res.body.message).toBe(`Error interno del servidor (código: ${id})`);
    expect(logged.requestId).toBe(id);
  });

  it('los demás errores no cambian de cuerpo', async () => {
    const res = await request(app.getHttpServer()).get('/v1/no-existe').expect(404);
    expect(res.headers['x-request-id']).toBeDefined();
    expect(res.body.requestId).toBeUndefined();
  });

  it('los workers de las colas recuperan ese identificador', () => {
    expect(app.get(ReportsProcessor).worker).toBeInstanceOf(TracedWorker);
  });

  it('un trabajo encolado durante una petición guarda su identificador', async () => {
    const queue = app.get<Queue>(getQueueToken(QUEUE_REPORTS));
    await queue.pause();
    try {
      const jobs = await logStore.run({ requestId: 'peticion-de-prueba' }, async () => [
        await queue.add('prueba', {}),
        ...(await queue.addBulk([{ name: 'prueba', data: {} }])),
      ]);
      for (const job of jobs) {
        const stored = await queue.getJob(job.id!);
        expect((stored!.opts as { requestId?: string }).requestId).toBe('peticion-de-prueba');
        await stored!.remove();
      }
    } finally {
      await queue.resume();
    }
  });
});
