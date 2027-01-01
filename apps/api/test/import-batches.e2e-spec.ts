import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Cada importación deja su lote: avisa si se repite y se puede deshacer. */
describe('Lotes de importación (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('avisa de un fichero repetido y deshace lo creado', async () => {
    const owner = await registerVerifiedUser(app, 'import-batches');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const http = () => request(app.getHttpServer());
    const csv =
      'nombre,apellidos,email\nAna,Lote,ana.lote@e2e.local\nLuis,Lote,luis.lote@e2e.local';
    const commit = () =>
      http().post('/imports/customers/commit').set(auth).send({ csv, onDuplicate: 'skip' });
    const count = async () =>
      (await http().get('/customers').set(auth).expect(200)).body.length as number;

    const first = await commit().expect(201);
    expect(first.body.summary.created).toBe(2);
    expect(first.body.undoBatchId).toBeDefined();
    const preview = await http()
      .post('/imports/customers/preview')
      .set(auth)
      .send({ csv })
      .expect(201);
    expect(preview.body.repeatedFile.created).toBe(2);

    const undo = await http()
      .post(`/imports/batches/${first.body.undoBatchId}/undo`)
      .set(auth)
      .send({})
      .expect(200);
    expect(undo.body).toEqual({ undone: 2, kept: [] });
    expect(await count()).toBe(0);
    await http()
      .post(`/imports/batches/${first.body.undoBatchId}/undo`)
      .set(auth)
      .send({})
      .expect(404);
    const again = await http()
      .post('/imports/customers/preview')
      .set(auth)
      .send({ csv })
      .expect(201);
    expect(again.body.repeatedFile).toBeUndefined();
  });
});
