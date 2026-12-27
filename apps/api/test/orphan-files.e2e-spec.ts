import { randomUUID } from 'node:crypto';

import { OrphanFilesService } from '../src/modules/data-retention/orphan-files.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { FilesService } from '../src/modules/files/files.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

type Bucket = 'uploads' | 'public' | 'plans';

describe('Limpieza de ficheros sin usar (e2e)', () => {
  // Recorre todas las columnas de la base de datos y el almacén entero.
  jest.setTimeout(240_000);
  let app: INestApplication;
  let files: FilesService;
  let admin: PrismaAdminService;
  let orphans: OrphanFilesService;
  const created: [Bucket, string][] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    files = app.get(FilesService);
    admin = app.get(PrismaAdminService);
    orphans = app.get(OrphanFilesService);
  });

  afterAll(async () => {
    for (const [bucket, key] of created) await files.deleteObjects(bucket, [key]);
    await app.close();
    await cleanupTestTenants();
  });

  async function put(bucket: Bucket, key: string): Promise<string> {
    await files.putObject({ bucket, key, body: Buffer.from('x'), contentType: 'image/png' });
    created.push([bucket, key]);
    return key;
  }

  async function exists(bucket: Bucket, key: string): Promise<boolean> {
    for await (const o of files.listObjects(bucket)) if (o.key === key) return true;
    return false;
  }

  it('solo borra lo que nada menciona, y por defecto solo lo lista', async () => {
    const owner = await registerVerifiedUser(app, 'orphans');
    const tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    const customerId = await createCustomer(app, owner.accessToken);
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const id = () => randomUUID();

    // Usados de las distintas formas en que se guardan: clave, URL, lista, JSON y texto.
    const document = await put('uploads', `${tenantId}/customers/${customerId}/${id()}.pdf`);
    await admin.customerDocument.create({
      data: {
        tenantId,
        customerId,
        type: 'other',
        fileUrl: files.buildPublicUrl('uploads', document),
        fileName: 'a.pdf',
        mimeType: 'application/pdf',
        fileSize: 1,
      },
    });
    const image = await put('public', `${tenantId}/${facilityId}/images/${id()}.png`);
    await admin.facility.update({ where: { id: facilityId }, data: { images: [image] } });
    const logo = await put('public', `${tenantId}/logo/${id()}.png`);
    await admin.tenant.update({
      where: { id: tenantId },
      data: { portalLogoUrl: files.buildPublicUrl('public', logo) },
    });
    const inMarkdown = await put('public', `${tenantId}/blog/images/a1b2c3d4/trastero.png`);
    await admin.blogPost.create({
      data: {
        tenantId,
        slug: 'entrada',
        title: 'Entrada',
        contentMarkdown: `Texto ![foto](${files.buildPublicUrl('public', inMarkdown)}) fin`,
      },
    });
    const inJson = await put('uploads', `${tenantId}/collections/${id()}/photo/${id()}.jpg`);
    await admin.auditLog.create({
      data: { tenantId, action: 'test.ref', entityType: 'Test', changes: { key: inJson } },
    });

    const loose = [
      await put('uploads', `${tenantId}/customers/${customerId}/${id()}.pdf`),
      await put('public', `${tenantId}/logo/${id()}.png`),
      await put('plans', `${tenantId}/${facilityId}/floors/${id()}-${id()}.png`),
    ];
    // Fuera de la limpieza: generados por el servidor o de un tenant que aquí no existe.
    const untouched: [Bucket, string][] = [
      ['uploads', await put('uploads', `${tenantId}/contracts/${id()}-${id()}.pdf`)],
      ['public', await put('public', `${id()}/logo/${id()}.png`)],
    ];
    const used: [Bucket, string][] = [
      ['uploads', document],
      ['public', image],
      ['public', logo],
      ['public', inMarkdown],
      ['uploads', inJson],
    ];

    const only = (key: string) => created.some(([, k]) => k === key);
    const later = new Date(Date.now() + 8 * 86_400_000);

    // Recién subido no se toca.
    expect((await orphans.run({ delete: true, only })).scanned).toBe(0);

    const listed = await orphans.run({ now: later, only });
    expect(listed.mode).toBe('list');
    expect(listed.deleted).toBe(0);
    expect(listed.orphans.map((o) => o.key).sort()).toEqual([...loose].sort());
    for (const [bucket, key] of [...used, ...untouched]) {
      expect([key, await exists(bucket, key)]).toEqual([key, true]);
    }
    expect(await exists('uploads', loose[0]!)).toBe(true);

    const removed = await orphans.run({ now: later, delete: true, only });
    expect(removed.deleted).toBe(loose.length);
    expect(await exists('uploads', loose[0]!)).toBe(false);
    expect(await exists('public', loose[1]!)).toBe(false);
    expect(await exists('plans', loose[2]!)).toBe(false);
    for (const [bucket, key] of [...used, ...untouched]) {
      expect([key, await exists(bucket, key)]).toEqual([key, true]);
    }
  });

  it('con demasiados sin uso no borra nada', async () => {
    const owner = await registerVerifiedUser(app, 'orphans-many');
    const tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    const keys: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      keys.push(await put('public', `${tenantId}/favicon/${randomUUID()}.png`));
    }
    const report = await orphans.run({
      now: new Date(Date.now() + 8 * 86_400_000),
      delete: true,
      only: (key) => keys.includes(key),
    });
    expect(report.mode).toBe('suspicious');
    expect(report.deleted).toBe(0);
    expect(await exists('public', keys[0]!)).toBe(true);
  });
});
