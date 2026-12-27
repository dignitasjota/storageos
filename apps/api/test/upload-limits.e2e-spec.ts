import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';
import { uploadFile, type PresignedUploadBody } from './helpers/upload';

import type { INestApplication } from '@nestjs/common';

const MB = 1024 * 1024;

/** PDF de relleno del tamaño pedido. */
function pdfOf(bytes: number): Buffer {
  const body = Buffer.alloc(bytes, 0x20);
  body.write('%PDF-1.4');
  return body;
}

describe('Tope de tamaño de las subidas (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('el almacén privado no admite más de 20 MB, se registre o no', async () => {
    const owner = await registerVerifiedUser(app, 'limit-private');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    const presign = async () =>
      (
        await request(app.getHttpServer())
          .post(`/customers/${customerId}/documents/upload-url`)
          .set(auth)
          .send({ type: 'other', mimeType: 'application/pdf', fileName: 'a.pdf', sizeBytes: 100 })
      ).body as PresignedUploadBody;

    const big = await uploadFile(await presign(), pdfOf(20 * MB + 1));
    expect(big.ok).toBe(false);
    const fits = await uploadFile(await presign(), pdfOf(20 * MB));
    expect(fits.ok).toBe(true);
  });

  it('el almacén público tampoco', async () => {
    const owner = await registerVerifiedUser(app, 'limit-public');
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const res = await request(app.getHttpServer())
      .post(`/facilities/${facilityId}/images/upload-url`)
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ mimeType: 'image/jpeg', sizeBytes: 100 });
    const big = await uploadFile(res.body as PresignedUploadBody, Buffer.alloc(21 * MB));
    expect(big.ok).toBe(false);
  });
});
