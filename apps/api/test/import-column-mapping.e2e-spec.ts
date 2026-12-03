import ExcelJS from 'exceljs';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Relacionar columnas al importar: la vista previa dice cómo ha casado cada
 * columna, el usuario elige con `columnMap`, la relación se guarda al importar
 * y se propone sola con el siguiente fichero de las mismas cabeceras.
 */
describe('Import column mapping (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  // Exportación de otro programa: «Nave» y «Hueco» no casan con nada.
  const CSV = [
    'Nave,Tipo,Hueco,Ancho,Fondo,Alto,Tarifa,Color',
    'Local Norte,Mediano,N-1,2,2,2,60,azul',
    'Local Norte,Mediano,N-2,2,3,2,70,rojo',
  ].join('\n');

  it('relaciona columnas, recuerda la relación y la propone con las mismas cabeceras', async () => {
    const owner = await registerVerifiedUser(app, 'imp-colmap');
    await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local Norte',
      typeName: 'Mediano',
      unitsCount: 0,
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const first = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: CSV });
    expect(first.status).toBe(201);
    expect(first.body.summary.invalid).toBe(2);
    const mapping = first.body.mapping;
    expect(mapping.savedApplied).toBe(false);
    expect(mapping.unusedColumns).toEqual(['Nave', 'Hueco', 'Color']);
    expect(mapping.missingRequired.map((m: { label: string }) => m.label)).toEqual([
      'Local',
      'Código',
    ]);
    const byColumn = Object.fromEntries(
      mapping.columns.map((c: { column: string; field: string | null }) => [c.column, c.field]),
    );
    expect(byColumn).toMatchObject({
      Tipo: 'unitType',
      Ancho: 'widthM',
      Fondo: 'depthM',
      Alto: 'heightM',
      Tarifa: 'basePriceMonthly',
    });
    expect(mapping.columns[0].samples).toEqual(['Local Norte']);
    expect(mapping.fields.some((f: { key: string }) => f.key === 'code')).toBe(true);

    const columnMap = { ...mapping.columnMap, Nave: 'facility', Hueco: 'code' };
    const second = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: CSV, columnMap });
    expect(second.status).toBe(201);
    expect(second.body.summary).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0 });
    expect(second.body.mapping.missingRequired).toEqual([]);
    expect(second.body.mapping.unusedColumns).toEqual(['Color']);

    const commit = await request(app.getHttpServer())
      .post('/imports/units/commit')
      .set(auth)
      .send({ csv: CSV, columnMap, onDuplicate: 'skip' });
    expect(commit.status).toBe(201);
    expect(commit.body.summary).toEqual({ created: 2, skipped: 0, errors: 0 });

    // Otro fichero con las mismas cabeceras (en otro orden y mayúsculas).
    const next = [
      'hueco,NAVE,Tipo,Ancho,Fondo,Alto,Tarifa,Color',
      'N-3,Local Norte,Mediano,1,1,2,40,verde',
    ].join('\n');
    const third = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: next });
    expect(third.body.mapping.savedApplied).toBe(true);
    expect(third.body.mapping.missingRequired).toEqual([]);
    expect(third.body.summary).toEqual({ total: 1, valid: 1, invalid: 0, duplicates: 0 });
    const hueco = third.body.mapping.columns.find((c: { column: string }) => c.column === 'hueco');
    expect(hueco).toMatchObject({ field: 'code', source: 'saved' });

    // Sin enviar columnMap, el commit usa también la relación guardada.
    const commitNext = await request(app.getHttpServer())
      .post('/imports/units/commit')
      .set(auth)
      .send({ csv: next, onDuplicate: 'skip' });
    expect(commitNext.body.summary.created).toBe(1);

    // Con otras cabeceras no se propone nada.
    const other = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: 'Nave,Hueco\nLocal Norte,N-9' });
    expect(other.body.mapping.savedApplied).toBe(false);

    // Lista de relaciones guardadas y borrado.
    const list = await request(app.getHttpServer())
      .get('/imports/column-mappings?importer=units')
      .set(auth);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].headers).toContain('NAVE');
    const del = await request(app.getHttpServer())
      .delete(`/imports/column-mappings/${list.body[0].id}`)
      .set(auth);
    expect(del.status).toBe(204);
    const after = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: next });
    expect(after.body.mapping.savedApplied).toBe(false);

    // Otro negocio no ve la relación de este.
    const stranger = await registerVerifiedUser(app, 'imp-colmap-other');
    const strangerList = await request(app.getHttpServer())
      .get('/imports/column-mappings')
      .set('Authorization', `Bearer ${stranger.accessToken}`);
    expect(strangerList.body).toEqual([]);
  });

  it('rechaza un columnMap con un campo que no existe o repetido', async () => {
    const owner = await registerVerifiedUser(app, 'imp-colmap-bad');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const bad = await request(app.getHttpServer())
      .post('/imports/units/preview')
      .set(auth)
      .send({ csv: CSV, columnMap: { Hueco: 'inventado' } });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_column_map');

    const twice = await request(app.getHttpServer())
      .post('/imports/units/commit')
      .set(auth)
      .send({ csv: CSV, columnMap: { Hueco: 'code', Color: 'code' }, onDuplicate: 'skip' });
    expect(twice.status).toBe(400);
    expect(twice.body.code).toBe('duplicate_column_map');
  });

  it('inquilinos: el columnMap manda sobre los alias y las cabeceras de SpaceManager casan', async () => {
    const owner = await registerVerifiedUser(app, 'imp-colmap-cust');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const csv = [
      'Nombre,Apellidos,NIF/CIF,E-mail,Teléfono móvil,C.P.,País,Ref. cliente',
      'Ana,García,12345678Z,ana@colmap.local,600111222,28001,España,C-001',
    ].join('\n');
    const preview = await request(app.getHttpServer())
      .post('/imports/customers/preview')
      .set(auth)
      .send({ csv });
    expect(preview.status).toBe(201);
    expect(preview.body.summary.valid).toBe(1);
    expect(preview.body.mapping.unusedColumns).toEqual(['Ref. cliente']);

    // La referencia del cliente, a las notas.
    const commit = await request(app.getHttpServer())
      .post('/imports/customers/commit')
      .set(auth)
      .send({ csv, columnMap: { 'Ref. cliente': 'notes' }, onDuplicate: 'skip' });
    expect(commit.body.summary.created).toBe(1);
    const list = await request(app.getHttpServer()).get('/customers').set(auth);
    const ana = list.body.find((c: { email: string | null }) => c.email === 'ana@colmap.local');
    expect(ana).toMatchObject({
      notes: 'C-001',
      phone: '600111222',
      documentNumber: '12345678Z',
      postalCode: '28001',
      country: 'ES',
    });
  });

  it('las plantillas salen en CSV y en Excel con las etiquetas', async () => {
    const owner = await registerVerifiedUser(app, 'imp-colmap-tpl');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    for (const entity of ['customers', 'units', 'contracts', 'expenses', 'leads']) {
      const csv = await request(app.getHttpServer()).get(`/imports/${entity}/template`).set(auth);
      expect(csv.status).toBe(200);
      expect(csv.body.xlsx).toBeUndefined();
      const xlsx = await request(app.getHttpServer())
        .get(`/imports/${entity}/template?format=xlsx`)
        .set(auth);
      expect(xlsx.status).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(xlsx.body.xlsx, 'base64') as unknown as ArrayBuffer);
      expect(wb.worksheets.map((w) => w.name)).toEqual(['Datos', 'Instrucciones']);
      const header = wb.worksheets[0]!.getRow(1).getCell(1).value;
      expect(String(header)).toBe(csv.body.csv.split(',')[0]);
    }
  });
});
