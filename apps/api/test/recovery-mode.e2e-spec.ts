// El primero: ver `helpers/recovery-env.ts`.

import { getQueueToken } from '@nestjs/bullmq';
import request from 'supertest';

import { EmailService } from '../src/modules/email/email.service';
import { RedsysService } from '../src/modules/payments/redsys/redsys.service';
import { QUEUE_EMAIL } from '../src/modules/queues/queue-names';

import { registerVerifiedUser } from './helpers/auth-flow';
import { previousRecoveryMode as previous } from './helpers/recovery-env';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

/**
 * Arranque en modo recuperación (`RECOVERY_MODE`): lo que se usa para levantar
 * una copia restaurada sin que cobre, envíe ni mande órdenes.
 */
describe('Modo recuperación (e2e)', () => {
  const id = '00000000-0000-4000-8000-000000000000';
  let app: INestApplication;
  let token: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    // El alta necesita su correo de verificación: se apaga solo para crearla.
    process.env.RECOVERY_MODE = '';
    token = (await registerVerifiedUser(app, 'recovery')).accessToken;
    process.env.RECOVERY_MODE = 'true';
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.RECOVERY_MODE;
    else process.env.RECOVERY_MODE = previous;
    await app.close();
    await cleanupTestTenants();
  });

  const post = (path: string) =>
    request(app.getHttpServer()).post(path).set('Authorization', `Bearer ${token}`);

  it('no cobra', async () => {
    const res = await post(`/payments/invoices/${id}/charge`).send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('recovery_mode');
  });

  it('no prepara cobros con Redsys ni lanza la recurrente', async () => {
    await expect(app.get(RedsysService).createRedirect(id, id)).rejects.toMatchObject({
      response: { code: 'recovery_mode' },
    });
    const recurring = await post('/invoices/jobs/run-recurring').send({});
    expect(recurring.status).toBe(503);
  });

  it('el gateway no recibe órdenes ni configuración', async () => {
    const res = await request(app.getHttpServer()).get('/v1/gateway/orders');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('recovery_mode');
  });

  it('no envía correos', async () => {
    const result = await app.get(EmailService).sendRendered({
      to: 'alguien@dominio.test',
      subject: 'x',
      html: 'x',
      text: 'x',
      aboutTenantId: null,
    });
    expect(result.suppressed).toContain('modo recuperación');
  });

  it('lo encolado se queda esperando: no hay workers', async () => {
    const queue = app.get<Queue>(getQueueToken(QUEUE_EMAIL));
    const job = await queue.add('recovery-probe', {});
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await expect(job.getState()).resolves.toBe('waiting');
    await job.remove();
  });

  it('se ve que está puesto', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready');
    expect(res.body.recoveryMode).toBe(true);
  });
});
