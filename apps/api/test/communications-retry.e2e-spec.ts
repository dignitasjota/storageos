import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';

import { CommunicationsService } from '../src/modules/communications/communications.service';
import {
  QUEUE_AUTOMATIONS,
  QUEUE_COMMUNICATIONS,
  QUEUE_EMAIL,
} from '../src/modules/queues/queue-names';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

describe('Reintentos y atascos de los mensajes (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let tenantId: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const owner = await registerVerifiedUser(app, 'commretry');
    tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  const row = (status: 'processing' | 'failed', channel: 'email' | 'whatsapp' = 'email') =>
    admin.communication.create({
      data: {
        tenantId,
        channel,
        status,
        recipient: channel === 'email' ? 'inquilino@e2e.local' : '+34600000000',
        subject: 'Prueba',
        bodyText: 'Prueba',
        source: 'dunning.email_reminder',
      },
    });
  const get = (id: string) => admin.communication.findUniqueOrThrow({ where: { id } });

  it('las colas que hablan con terceros reintentan durante horas', () => {
    for (const name of [QUEUE_EMAIL, QUEUE_COMMUNICATIONS, QUEUE_AUTOMATIONS]) {
      const queue = app.get<Queue>(getQueueToken(name), { strict: false });
      expect(queue.defaultJobOptions.attempts).toBe(9);
    }
  });

  it('recupera los que se quedaron «en proceso»', async () => {
    const email = await row('processing');
    const whatsapp = await row('processing', 'whatsapp');
    const recent = await row('processing');
    await admin.$executeRaw`UPDATE communications SET updated_at = now() - interval '1 hour', created_at = now() - interval '1 hour' WHERE id IN (${email.id}::uuid, ${whatsapp.id}::uuid)`;

    await app.get(CommunicationsService).requeueStuck();

    for (let i = 0; i < 50 && (await get(email.id)).status !== 'sent'; i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    expect((await get(email.id)).status).toBe('sent');
    expect((await get(whatsapp.id)).status).toBe('failed');
    expect((await get(recent.id)).status).toBe('processing');
  });

  it('un reintento con el negocio suspendido se queda en espera', async () => {
    const comm = await row('failed');
    await admin.tenant.update({ where: { id: tenantId }, data: { status: 'suspended' } });
    await app.get(CommunicationsService).dispatch(tenantId, comm.id);
    const held = await get(comm.id);
    expect(held.status).toBe('pending');
    expect(held.heldAt).not.toBeNull();
  });
});
