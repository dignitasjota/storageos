import { randomUUID } from 'node:crypto';

import request from 'supertest';

import { OrphanFilesService } from '../src/modules/data-retention/orphan-files.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { copyUnitPhotos } from '../src/modules/facilities/unit-photos';
import { FilesService } from '../src/modules/files/files.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

describe('Fotos de trastero subidas antes (e2e)', () => {
  jest.setTimeout(240_000);
  let app: INestApplication;
  let files: FilesService;
  let admin: PrismaAdminService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    files = app.get(FilesService);
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  const http = () => request(app.getHttpServer());

  async function setup(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const tenantId = (await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const unitId = unitIds[0]!;
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    // Como quedaron guardadas: en el almacén público.
    const legacy = [0, 1].map(() => `${tenantId}/units/${unitId}/images/${randomUUID()}.png`);
    for (const key of legacy) {
      await files.putObject({ bucket: 'public', key, body: PNG, contentType: 'image/png' });
    }
    await admin.unit.update({ where: { id: unitId }, data: { images: legacy } });
    const photos = async (): Promise<{ key: string; url: string }[]> =>
      (await http().get(`/units/${unitId}`).set(auth).expect(200)).body.images;
    return { tenantId, unitId, auth, legacy, photos };
  }

  const status = async (url: string) => (await fetch(url)).status;
  const moved = (key: string) => key.replace('/images/', '/photos/');

  it('se ven antes y después de copiarlas, sin borrar los originales', async () => {
    const s = await setup('ufc-copy');
    const [first, second] = s.legacy as [string, string];
    for (const photo of await s.photos()) expect(await status(photo.url)).toBe(200);

    const dry = await copyUnitPhotos(admin, files, { apply: false, tenantId: s.tenantId });
    expect(dry.done.sort()).toEqual([...s.legacy].sort());
    expect((await s.photos()).map((p) => p.key)).toEqual(s.legacy);

    const report = await copyUnitPhotos(admin, files, { apply: true, tenantId: s.tenantId });
    expect(report).toMatchObject({ missing: [], failed: [] });
    expect(report.done).toHaveLength(2);
    const after = await s.photos();
    expect(after.map((p) => p.key)).toEqual(s.legacy.map(moved));
    for (const photo of after) {
      expect(photo.url).toContain('X-Amz-Signature');
      expect(await status(photo.url)).toBe(200);
    }
    for (const key of s.legacy) expect(await files.objectSize('public', key)).toBe(PNG.length);
    // Repetir no hace nada.
    const again = await copyUnitPhotos(admin, files, { apply: true, tenantId: s.tenantId });
    expect(again).toEqual({ done: [], missing: [], failed: [] });

    // La limpieza de ficheros sin usar no se lleva ni las copias ni los originales.
    const orphans = await app.get(OrphanFilesService).run({
      now: new Date(Date.now() + 30 * 86_400_000),
      delete: true,
      only: (key) => key.startsWith(`${s.tenantId}/`),
    });
    expect(orphans).toMatchObject({ scanned: 4, deleted: 0 });

    // Una ficha abierta antes de la copia guarda las claves antiguas: no se pierde nada.
    await http()
      .put(`/units/${s.unitId}/images`)
      .set(s.auth)
      .send({ images: [second, first] })
      .expect(200);
    expect((await s.photos()).map((p) => p.key)).toEqual([moved(second), moved(first)]);

    // Quitar una foto la quita de los dos almacenes.
    await http()
      .put(`/units/${s.unitId}/images`)
      .set(s.auth)
      .send({ images: [moved(second)] })
      .expect(200);
    expect(await files.objectSize('uploads', moved(first))).toBeNull();
    expect(await files.objectSize('public', first)).toBeNull();
    expect(await files.objectSize('public', second)).toBe(PNG.length);

    // Y se puede volver atrás.
    const back = await copyUnitPhotos(admin, files, {
      apply: true,
      revert: true,
      tenantId: s.tenantId,
    });
    expect(back.done).toEqual([moved(second)]);
    expect((await s.photos()).map((p) => p.key)).toEqual([second]);
    await files.deleteByPrefix('public', `${s.tenantId}/`);
    await files.deleteByPrefix('uploads', `${s.tenantId}/`);
  });

  it('avisa de la que no está y deja su ficha como estaba', async () => {
    const s = await setup('ufc-missing');
    const [first, second] = s.legacy as [string, string];
    await files.deleteObjects('public', [first]);
    const report = await copyUnitPhotos(admin, files, { apply: true, tenantId: s.tenantId });
    expect(report).toEqual({ done: [second], missing: [first], failed: [] });
    expect((await s.photos()).map((p) => p.key)).toEqual([first, moved(second)]);

    // Borrar el trastero se lleva las fotos de los dos almacenes.
    await http().delete(`/units/${s.unitId}`).set(s.auth).expect(204);
    expect(await files.objectSize('public', second)).toBeNull();
    expect(await files.objectSize('uploads', moved(second))).toBeNull();
  });
});
