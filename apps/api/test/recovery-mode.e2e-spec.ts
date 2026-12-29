// El primero: ver `helpers/recovery-env.ts`.
import './helpers/recovery-env';

import { WorkerHost } from '@nestjs/bullmq';
import { DiscoveryService } from '@nestjs/core';
import request from 'supertest';

import { EmailService } from '../src/modules/email/email.service';
import { RedsysService } from '../src/modules/payments/redsys/redsys.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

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

  it('ningún procesador de colas tiene worker: lo encolado se queda esperando', () => {
    // Se mira esta app y no la cola: en Redis puede quedar el worker de otra suite.
    const hosts = app
      .get(DiscoveryService, { strict: false })
      .getProviders()
      .map((wrapper) => wrapper.instance as unknown)
      .filter((instance): instance is WorkerHost => instance instanceof WorkerHost);
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) expect(() => host.worker).toThrow();
  });

  it('se ve que está puesto', async () => {
    const res = await request(app.getHttpServer()).get('/health/ready');
    expect(res.body.recoveryMode).toBe(true);
  });
});
