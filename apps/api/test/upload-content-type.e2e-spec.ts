import request from 'supertest';

import { FilesService } from '../src/modules/files/files.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';
import { uploadFile, type PresignedUploadBody } from './helpers/upload';

import type { INestApplication } from '@nestjs/common';

/** Cabecera de PDF válida seguida de HTML: pasa la comprobación de los primeros bytes. */
const PDF_WITH_HTML = '%PDF-1.4\n<html><body><script>void 0</script></body></html>';

describe('Tipo de contenido de subidas y descargas (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function setup(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    return { owner, auth, customerId };
  }

  it('el almacén rechaza una subida con un tipo distinto del declarado', async () => {
    const { owner, auth, customerId } = await setup('ct-private');
    const presign = await request(app.getHttpServer())
      .post(`/customers/${customerId}/documents/upload-url`)
      .set(auth)
      .send({ type: 'other', mimeType: 'application/pdf', fileName: 'a.pdf', sizeBytes: 100 });
    expect([200, 201]).toContain(presign.status);

    const signed = presign.body as PresignedUploadBody;
    const wrong = await uploadFile(
      { ...signed, formFields: { ...signed.formFields, 'Content-Type': 'text/html' } },
      PDF_WITH_HTML,
    );
    expect(wrong.status).toBe(403);

    const right = await uploadFile(signed, PDF_WITH_HTML);
    expect(right.ok).toBe(true);
    expect(owner.accessToken).toBeTruthy();
  });

  it('tampoco en el almacén público', async () => {
    const { owner, auth } = await setup('ct-public');
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const presign = await request(app.getHttpServer())
      .post(`/facilities/${facilityId}/images/upload-url`)
      .set(auth)
      .send({ mimeType: 'image/jpeg', sizeBytes: 100 });
    const signed = presign.body as PresignedUploadBody;
    const wrong = await uploadFile(
      { ...signed, formFields: { ...signed.formFields, 'Content-Type': 'text/html' } },
      '<html></html>',
    );
    expect(wrong.status).toBe(403);
  });

  it('no firma una subida con un tipo que no esté admitido', async () => {
    const files = app.get(FilesService);
    for (const contentType of ['text/html', 'image/svg+xml']) {
      await expect(
        files.getPresignedPutUrl({ bucket: 'public', key: 'x/y', contentType }),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('un fichero guardado con un tipo equivocado se sirve con el que corresponde', async () => {
    const files = app.get(FilesService);
    const key = '00000000-0000-4000-8000-000000000001/customers/x/antiguo.pdf';
    await files.putObject({
      bucket: 'uploads',
      key,
      body: Buffer.from(PDF_WITH_HTML),
      contentType: 'text/html',
    });
    const res = await fetch(await files.getPresignedGetUrl('uploads', key));
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBeNull();
    await files.deleteObjects('uploads', [key]);
  });

  it('las imágenes, el audio y el vídeo se ven en línea; el resto se descarga', async () => {
    const files = app.get(FilesService);
    const base = '00000000-0000-4000-8000-000000000001/whatsapp/';
    const cases: [string, string, boolean][] = [
      ['foto.jpg', 'image/jpeg', true],
      ['foto.JPEG', 'image/jpeg', true],
      ['logo.png', 'image/png', true],
      ['nota.ogg', 'audio/ogg', true],
      ['audio.m4a', 'audio/mp4', true],
      ['video.mp4', 'video/mp4', true],
      ['pagina.html', 'application/octet-stream', false],
      ['dibujo.svg', 'application/octet-stream', false],
      ['sinextension', 'application/octet-stream', false],
      ['hoja.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', false],
    ];
    for (const [name, type, inline] of cases) {
      const key = `${base}${name}`;
      await files.putObject({
        bucket: 'uploads',
        key,
        body: Buffer.from('contenido'),
        contentType: 'text/html',
      });
      const res = await fetch(await files.getPresignedGetUrl('uploads', key));
      expect([name, res.headers.get('content-type')]).toEqual([name, type]);
      const disposition = res.headers.get('content-disposition');
      if (inline) expect(disposition).toBeNull();
      else expect(disposition).toBe(`attachment; filename="${name}"`);
      await files.deleteObjects('uploads', [key]);
    }
  });

  it('la tarea de revisión corrige los tipos de lo ya guardado', async () => {
    const files = app.get(FilesService);
    const prefix = '00000000-0000-4000-8000-000000000002/';
    const image = `${prefix}foto.jpg`;
    const unknown = `${prefix}pagina`;
    for (const key of [image, unknown]) {
      await files.putObject({
        bucket: 'public',
        key,
        body: Buffer.from('<html></html>'),
        contentType: 'text/html',
      });
    }
    const typeOf = async (key: string) =>
      (await fetch(files.buildPublicUrl('public', key))).headers.get('content-type');

    const dryRun = await files.repairContentTypes({ apply: false, prefix });
    expect(dryRun.map((c) => c.key).sort()).toEqual([image, unknown].sort());
    expect(await typeOf(image)).toBe('text/html');

    await files.repairContentTypes({ apply: true, prefix });
    expect(await typeOf(image)).toBe('image/jpeg');
    expect(await typeOf(unknown)).toBe('application/octet-stream');
    expect(await files.repairContentTypes({ apply: false, prefix })).toEqual([]);
    await files.deleteObjects('public', [image, unknown]);
  });
});
