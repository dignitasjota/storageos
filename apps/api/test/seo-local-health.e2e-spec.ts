import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** «Conviene revisar»: lo que falta o se contradice en los datos del local para el SEO local. */
const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const SAME_INTRO =
  'Alquila un trastero seguro en %s, a pocos minutos del centro, con acceso fácil para tu coche, ' +
  'vigilancia y horario amplio. Reserva online y recibe tu código de acceso en el móvil el mismo día.';

describe('SEO local en «Conviene revisar» (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('avisa de un local sin coordenadas ni horario, de una pregunta en inglés y de zonas casi iguales', async () => {
    const owner = await registerVerifiedUser(app, 'seolocal1');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    await http()
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local Centro', city: 'Valencia', country: 'ES', timezone: 'Europe/Madrid' })
      .expect(201);
    await db.faqEntry.create({
      data: {
        tenantId: owner.tenantId,
        question: 'What are your opening hours?',
        answer: 'Todos los días.',
        isPublished: true,
      },
    });
    for (const name of ['Manises', 'Paterna']) {
      await db.webAreaPage.create({
        data: {
          tenantId: owner.tenantId,
          slug: name.toLowerCase(),
          name,
          intro: SAME_INTRO.replace('%s', name),
          isPublished: true,
        },
      });
    }

    const res = await http().get('/settings/tenant/health').set(auth).expect(200);
    const keys = res.body.map((i: { key: string }) => i.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'facility_no_coordinates',
        'facility_no_hours',
        'faq_other_language',
        'area_pages_similar',
      ]),
    );
    expect(keys).not.toContain('facility_opening_overdue');
  });

  it('no avisa cuando el local tiene coordenadas y horario, y las zonas son distintas', async () => {
    const owner = await registerVerifiedUser(app, 'seolocal2');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const created = await http()
      .post('/facilities')
      .set(auth)
      .send({
        name: 'Local Norte',
        city: 'Valencia',
        country: 'ES',
        timezone: 'Europe/Madrid',
        latitude: 39.47,
        longitude: -0.37,
        openingHours: { mon: { open: '08:00', close: '20:00' } },
      })
      .expect(201);
    expect(created.body.id).toBeTruthy();
    await db.faqEntry.create({
      data: {
        tenantId: owner.tenantId,
        question: '¿Qué horario tenéis?',
        answer: 'Todos los días.',
        isPublished: true,
      },
    });
    await db.webAreaPage.createMany({
      data: [
        {
          tenantId: owner.tenantId,
          slug: 'manises',
          name: 'Manises',
          intro:
            'A cinco minutos del aeropuerto y junto a los polígonos industriales, el centro es cómodo para empresas de cerámica que necesitan guardar muestras entre ferias.',
        },
        {
          tenantId: owner.tenantId,
          slug: 'xirivella',
          name: 'Xirivella',
          intro:
            'Pensado para familias que se mudan de piso: aparcamiento para la furgoneta, carros de transporte y un trastero pequeño para las cajas de temporada.',
        },
      ],
    });

    const res = await http().get('/settings/tenant/health').set(auth).expect(200);
    const keys = res.body.map((i: { key: string }) => i.key);
    for (const k of [
      'facility_no_coordinates',
      'facility_no_hours',
      'faq_other_language',
      'area_pages_similar',
    ]) {
      expect(keys).not.toContain(k);
    }
  });
});
