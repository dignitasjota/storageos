import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridDate, madridToday } from './helpers/madrid-date';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTenantsById } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

const DAY = 86_400_000;

function fullBlock(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    enabled: true,
    title: `Título ${key}`,
    challenge: 'El reto del centro.',
    solution: 'Cómo lo resuelve TrasterOS. Con detalle.',
    result: 'Las reservas llegan solas por la web. Y más cosas.',
    images: [],
    metric: null,
    featureSlug: null,
    timeRows: [],
    ...extra,
  };
}

interface Metric {
  key: string;
  value: number | null;
  display: string | null;
  base: string | null;
  definition: string;
}

/**
 * Casos de éxito, PR 2: cifras calculadas con los datos de un centro sembrado
 * (valores esperados, fijadas con su fecha, recalcular, solo agregados; soporte
 * lee y no calcula), franja de la portada, recuadro en las funcionalidades y
 * medición con su tarjeta de resultados.
 */
describe('Casos de éxito: cifras del centro, portada, funcionalidades y medición (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminAuth: { Authorization: string };
  let supportAuth: { Authorization: string };
  let owner: VerifiedUser;
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  const emails: string[] = [];
  const contracts: { a: string; b: string } = { a: '', b: '' };
  const customers: { a: string; b: string; aEmail: string; bEmail: string } = {
    a: '',
    b: '',
    aEmail: '',
    bEmail: '',
  };
  const http = () => request(app.getHttpServer());
  const tenantAuth = () => ({ Authorization: `Bearer ${owner.accessToken}` });

  async function login(email: string, password: string) {
    const res = await http().post('/admin/auth/login').send({ email, password }).expect(200);
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  async function createStory(name: string, extra: Record<string, unknown> = {}) {
    const res = await http()
      .post('/admin/platform/success-stories')
      .set(adminAuth)
      .send({ name, slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${stamp}`, ...extra })
      .expect(201);
    ids.push(res.body.id as string);
    return res.body as { id: string; slug: string };
  }

  async function publishedStory(name: string, blocks: unknown[]) {
    const story = await createStory(name, { summary: 'Un centro de trasteros.' });
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ blocks, isPublished: true })
      .expect(200);
    return story;
  }

  async function waitFor<T>(fn: () => Promise<T | null>, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('waitFor: no llegó');
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const metricsOf = (body: { computedMetrics: { metrics: Metric[] } }) =>
    new Map(body.computedMetrics.metrics.map((m) => [m.key, m]));

  beforeAll(async () => {
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('casos2');
    adminAuth = await login(admin.email, admin.password);
    const support = await seedSuperAdmin('casos2-soporte');
    await db.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    supportAuth = await login(support.email, support.password);
    // Ningún otro caso destacado en la portada (el de otra suite, p. ej.).
    await db.platformSuccessStory.updateMany({ data: { featuredOnHome: false } });

    // Un centro con un local, 4 trasteros y 2 inquilinos con contrato firmado.
    owner = await registerVerifiedUser(app, 'casosdos', { tenantName: 'Trasteros Ribera' });
    // La primera factura no se emite sola al firmar: con el alta a partir del día 20
    // el negocio la emite en el acto (primer pago con el mes siguiente) y las cifras
    // de este caso dependerían del día en que corre la prueba.
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { firstPaymentNextMonthFromDay: null },
    });
    const auth = tenantAuth();
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 4,
      pricePerUnit: 50,
    });
    customers.aEmail = `casos2-a-${stamp}@e2e.local`;
    customers.bEmail = `casos2-b-${stamp}@e2e.local`;
    customers.a = await createCustomer(app, owner.accessToken, { email: customers.aEmail });
    customers.b = await createCustomer(app, owner.accessToken, { email: customers.bEmail });
    for (const [key, customerId, unitId] of [
      ['a', customers.a, unitIds[0]],
      ['b', customers.b, unitIds[1]],
    ] as const) {
      const contract = await http()
        .post('/contracts')
        .set(auth)
        .send({
          customerId,
          unitId,
          startDate: madridToday(-30),
          priceMonthly: 50,
          depositAmount: 0,
        })
        .expect(201);
      await http().post(`/contracts/${contract.body.id}/sign`).set(auth).send({}).expect(200);
      contracts[key] = contract.body.id as string;
    }

    // Accesos: los dos los recibieron solos al firmar; el de B pasa a darlo el equipo.
    const credB = await waitFor(() =>
      db.accessCredential.findFirst({ where: { customerId: customers.b } }),
    );
    await waitFor(() => db.accessCredential.findFirst({ where: { customerId: customers.a } }));
    await db.accessCredential.updateMany({
      where: { customerId: customers.b },
      data: { metadata: { source: 'manual' } },
    });
    expect(credB).toBeTruthy();

    // A entró por la reserva online (su contacto guarda la reserva y el contrato).
    await db.lead.create({
      data: {
        tenantId: owner.tenantId,
        source: 'widget',
        email: customers.aEmail,
        status: 'won',
        bookedAt: new Date(),
        convertedContractId: contracts.a,
      },
    });

    // Hace un año: los 4 trasteros existían y A ya estaba (1 de 4).
    await db.unit.updateMany({
      where: { id: { in: unitIds } },
      data: { createdAt: new Date(Date.now() - 730 * DAY) },
    });
    await db.unitTenancy.updateMany({
      where: { contractId: contracts.a },
      data: { startedOn: new Date(Date.now() - 730 * DAY) },
    });

    // Tres facturas de A: dos emitidas sin nadie del equipo; una cobrada en
    // plazo (con tarjeta, por la pasarela), otra tarde (en efectivo) y otra sin cobrar.
    const inv: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await createDraftInvoice(app, owner.accessToken, customers.a);
      await http().post(`/invoices/${id}/issue`).set(auth).expect(200);
      inv.push(id);
    }
    await db.auditLog.updateMany({
      where: { action: 'invoice.issued', entityId: { in: [inv[0]!, inv[1]!] } },
      data: { userId: null },
    });
    for (const id of [inv[0]!, inv[1]!]) {
      await http()
        .post(`/invoices/${id}/mark-paid`)
        .set(auth)
        .send({ amount: 121, methodType: 'cash' })
        .expect(200);
    }
    await db.invoice.update({
      where: { id: inv[0]! },
      data: {
        dueDate: madridDate(-10),
        paidAt: new Date(madridDate(-12).getTime() + 12 * 3600_000),
      },
    });
    await db.invoice.update({
      where: { id: inv[1]! },
      data: {
        dueDate: madridDate(-20),
        paidAt: new Date(madridDate(-5).getTime() + 12 * 3600_000),
      },
    });
    await db.invoice.update({ where: { id: inv[2]! }, data: { dueDate: madridDate(-15) } });
    await db.payment.updateMany({
      where: { invoiceId: inv[0]! },
      data: { gateway: 'stripe', methodType: 'card' },
    });
  }, 60_000);

  afterAll(async () => {
    await db.platformLead.deleteMany({ where: { email: { in: emails } } });
    await db.platformContactMessage.deleteMany({ where: { email: { in: emails } } });
    await db.platformSuccessStory.deleteMany({ where: { id: { in: ids } } });
    if (owner) await cleanupTenantsById([owner.tenantId]);
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
  });

  it('calcula las cifras con los datos del centro, solo agregados; soporte lee y no calcula', async () => {
    const story = await createStory('Ribera');

    // Sin centro vinculado no se calcula.
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/calculate`)
      .set(adminAuth)
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('story_without_tenant'));
    // Soporte no vincula ni calcula.
    await http()
      .put(`/admin/platform/success-stories/${story.id}/tenant`)
      .set(supportAuth)
      .send({ tenantId: owner.tenantId })
      .expect(403);
    await http()
      .put(`/admin/platform/success-stories/${story.id}/tenant`)
      .set(adminAuth)
      .send({ tenantId: '0190c0de-0000-7000-8000-000000000999' })
      .expect(404);

    const linked = await http()
      .put(`/admin/platform/success-stories/${story.id}/tenant`)
      .set(adminAuth)
      .send({ tenantId: owner.tenantId })
      .expect(200);
    expect(linked.body).toMatchObject({ tenantId: owner.tenantId, tenantName: 'Trasteros Ribera' });

    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/calculate`)
      .set(supportAuth)
      .expect(403);
    const calc = await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/calculate`)
      .set(adminAuth)
      .expect(200);
    const m = metricsOf(calc.body);
    expect(m.get('occupancy_now')).toMatchObject({
      value: 50,
      display: '50 %',
      base: '4 trasteros',
    });
    expect(m.get('occupancy_year_ago')).toMatchObject({ value: 25, display: '25 %' });
    expect(m.get('units')).toMatchObject({ value: 4, display: '4' });
    expect(m.get('facilities')).toMatchObject({ value: 1, display: '1' });
    expect(m.get('online_bookings_pct')).toMatchObject({ value: 50, base: '2 altas' });
    expect(m.get('auto_access_pct')).toMatchObject({ value: 50, base: '2 altas' });
    expect(m.get('auto_invoices_month')).toMatchObject({ value: 2, display: '2' });
    expect(m.get('on_time_pct')!.display).toBe('33 %');
    expect(m.get('auto_collection_pct')).toMatchObject({ value: 50, display: '50 %' });
    for (const metric of m.values()) expect(metric.definition.length).toBeGreaterThan(20);
    // Calcular no publica nada.
    expect(calc.body.highlights).toEqual([]);
    expect(calc.body.metricsAsOf).toBeNull();

    // Solo agregados: nada del inquilino en lo guardado ni en lo que se devuelve.
    const row = await db.platformSuccessStory.findUniqueOrThrow({ where: { id: story.id } });
    const stored = JSON.stringify(row.computedMetrics);
    const returned = JSON.stringify(calc.body);
    for (const text of [stored, returned]) {
      expect(text).not.toContain(customers.aEmail);
      expect(text).not.toContain(customers.a);
      expect(text).not.toContain(contracts.a);
    }
    expect(Object.keys((row.computedMetrics as { values: object[] }).values[0]!).sort()).toEqual([
      'base',
      'key',
      'value',
    ]);

    // Soporte lo ve.
    const read = await http()
      .get(`/admin/platform/success-stories/${story.id}`)
      .set(supportAuth)
      .expect(200);
    expect(read.body.computedMetrics.metrics).toHaveLength(9);

    // Queda en el registro de acciones del panel admin.
    const audit = await waitFor(async () => {
      const rows = await db.superAdminAuditLog.findMany({
        where: {
          action: {
            in: [
              'admin.platform.success_story_tenant_linked',
              'admin.platform.success_story_metrics_calculated',
            ],
          },
          occurredAt: { gte: new Date(Date.now() - 60_000) },
        },
      });
      return rows.length >= 2 ? rows : null;
    });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'admin.platform.success_story_tenant_linked',
        'admin.platform.success_story_metrics_calculated',
      ]),
    );
  });

  it('publica las elegidas fijadas con su fecha; no cambian solas y «Recalcular» las actualiza', async () => {
    const story = await createStory('Ribera fijadas', {
      highlights: [{ value: '[cifra]', label: 'de las altas, por la reserva online' }],
      blocks: [
        fullBlock('reservas', {
          metric: { value: '[cifra]', label: 'de las altas entran por la reserva online' },
        }),
        fullBlock('ocupacion'),
      ],
    });
    await http()
      .put(`/admin/platform/success-stories/${story.id}/tenant`)
      .set(adminAuth)
      .send({ tenantId: owner.tenantId })
      .expect(200);
    // Sin calcular, no se publica nada.
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/apply`)
      .set(adminAuth)
      .send({ placements: [{ key: 'units', target: { kind: 'highlight', index: null } }] })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('metrics_not_calculated'));
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/calculate`)
      .set(adminAuth)
      .expect(200);
    // Dos cifras en el mismo sitio: no.
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/apply`)
      .set(adminAuth)
      .send({
        placements: [
          { key: 'units', target: { kind: 'block', blockKey: 'ocupacion' } },
          { key: 'occupancy_now', target: { kind: 'block', blockKey: 'ocupacion' } },
        ],
      })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('duplicate_target'));
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/apply`)
      .set(supportAuth)
      .send({ placements: [{ key: 'units', target: { kind: 'highlight', index: null } }] })
      .expect(403);

    const applied = await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/apply`)
      .set(adminAuth)
      .send({
        placements: [
          { key: 'online_bookings_pct', target: { kind: 'highlight', index: 0 } },
          { key: 'online_bookings_pct', target: { kind: 'block', blockKey: 'reservas' } },
          { key: 'occupancy_now', target: { kind: 'block', blockKey: 'ocupacion' } },
          { key: 'units', target: { kind: 'highlight', index: null } },
        ],
      })
      .expect(200);
    expect(applied.body.highlights).toEqual([
      {
        value: '50 %',
        label: 'de las altas, por la reserva online',
        source: 'online_bookings_pct',
      },
      { value: '4', label: 'trasteros', source: 'units' },
    ]);
    const blockOf = (body: { blocks: { key: string; metric: unknown }[] }, key: string) =>
      body.blocks.find((b) => b.key === key)!.metric;
    expect(blockOf(applied.body, 'reservas')).toEqual({
      value: '50 %',
      label: 'de las altas entran por la reserva online',
      source: 'online_bookings_pct',
    });
    expect(blockOf(applied.body, 'ocupacion')).toEqual({
      value: '50 %',
      label: 'de ocupación',
      source: 'occupancy_now',
    });
    expect(applied.body.metricsAsOf).toBe(madridToday());

    // Publicado, la web dice de cuándo son los datos.
    await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(200);
    const pub = await http().get(`/platform-success-stories/${story.slug}`).expect(200);
    expect(pub.body.metricsAsOf).toBe(madridToday());
    expect(pub.body.highlights[0]).toMatchObject({ value: '50 %', source: 'online_bookings_pct' });

    // Cambian los datos (B también reservó online): las publicadas no cambian solas…
    await db.lead.create({
      data: {
        tenantId: owner.tenantId,
        source: 'widget',
        email: customers.bEmail,
        status: 'won',
        bookedAt: new Date(),
        convertedContractId: contracts.b,
      },
    });
    const again = await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/calculate`)
      .set(adminAuth)
      .expect(200);
    expect(metricsOf(again.body).get('online_bookings_pct')!.display).toBe('100 %');
    expect(blockOf(again.body, 'reservas')).toMatchObject({ value: '50 %' });
    expect(again.body.highlights[0]).toMatchObject({ value: '50 %' });

    // …y «Recalcular» las actualiza (las de siempre igual).
    await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/recalculate`)
      .set(supportAuth)
      .expect(403);
    const re = await http()
      .post(`/admin/platform/success-stories/${story.id}/metrics/recalculate`)
      .set(adminAuth)
      .expect(200);
    expect(re.body.updated).toBe(2);
    expect(re.body.highlights[0]).toMatchObject({ value: '100 %', source: 'online_bookings_pct' });
    expect(blockOf(re.body, 'reservas')).toMatchObject({ value: '100 %' });
    expect(blockOf(re.body, 'ocupacion')).toMatchObject({ value: '50 %' });
    expect(re.body.metricsAsOf).toBe(madridToday());

    // Una cifra cambiada a mano deja de ser calculada y «Recalcular» no la toca.
    const manual = await http()
      .patch(`/admin/platform/success-stories/${story.id}`)
      .set(adminAuth)
      .send({ highlights: [{ value: '9 de cada 10', label: 'altas online' }] })
      .expect(200);
    expect(manual.body.highlights).toEqual([{ value: '9 de cada 10', label: 'altas online' }]);
  });

  it('destaca un caso a la vez en la portada, y solo si está publicado', async () => {
    const empty = await http().get('/platform-success-stories/featured').expect(200);
    expect(empty.body).toEqual({ story: null });

    const one = await publishedStory('Portada uno', [fullBlock('reservas')]);
    const two = await createStory('Portada dos', { blocks: [fullBlock('reservas')] });
    await http()
      .patch(`/admin/platform/success-stories/${one.id}`)
      .set(supportAuth)
      .send({ featuredOnHome: true })
      .expect(403);
    await http()
      .patch(`/admin/platform/success-stories/${one.id}`)
      .set(adminAuth)
      .send({ featuredOnHome: true })
      .expect(200);
    const featured = await http().get('/platform-success-stories/featured').expect(200);
    expect(featured.body.story).toMatchObject({ slug: one.slug, name: 'Portada uno' });

    // El segundo, en borrador: queda marcado pero la portada no lo enseña (y quita el primero).
    const marked = await http()
      .patch(`/admin/platform/success-stories/${two.id}`)
      .set(adminAuth)
      .send({ featuredOnHome: true })
      .expect(200);
    expect(marked.body.featuredOnHome).toBe(true);
    const first = await http()
      .get(`/admin/platform/success-stories/${one.id}`)
      .set(adminAuth)
      .expect(200);
    expect(first.body.featuredOnHome).toBe(false);
    expect((await http().get('/platform-success-stories/featured')).body).toEqual({ story: null });

    await http()
      .patch(`/admin/platform/success-stories/${two.id}`)
      .set(adminAuth)
      .send({ isPublished: true })
      .expect(200);
    expect((await http().get('/platform-success-stories/featured')).body.story.slug).toBe(two.slug);
    await http()
      .patch(`/admin/platform/success-stories/${two.id}`)
      .set(adminAuth)
      .send({ featuredOnHome: false })
      .expect(200);
  });

  it('las funcionalidades enlazadas desde un bloque publicado tienen su recuadro', async () => {
    const story = await publishedStory('Funcionalidades', [
      fullBlock('reservas', { featureSlug: 'reserva-online' }),
      fullBlock('impagos', { featureSlug: 'gestion-de-impagos', enabled: false }),
    ]);
    const uses = await http().get('/platform-success-stories/features/reserva-online').expect(200);
    expect(uses.body).toEqual(
      expect.arrayContaining([
        {
          storySlug: story.slug,
          storyName: 'Funcionalidades',
          blockKey: 'reservas',
          blockTitle: 'Título reservas',
          excerpt: 'Las reservas llegan solas por la web.',
          logoUrl: null,
          logoAlt: 'Logo de Funcionalidades',
        },
      ]),
    );
    // Un bloque apagado no cuenta, ni una funcionalidad que no existe, ni un borrador.
    const off = await http()
      .get('/platform-success-stories/features/gestion-de-impagos')
      .expect(200);
    expect((off.body as { storySlug: string }[]).some((u) => u.storySlug === story.slug)).toBe(
      false,
    );
    expect((await http().get('/platform-success-stories/features/no-existe')).body).toEqual([]);
    const draft = await createStory('Borrador func', {
      blocks: [fullBlock('accesos', { featureSlug: 'control-de-accesos' })],
    });
    const acc = await http().get('/platform-success-stories/features/control-de-accesos');
    expect((acc.body as { storySlug: string }[]).some((u) => u.storySlug === draft.slug)).toBe(
      false,
    );
  });

  it('mide visitas, clics y formularios; resultados con los leads que crearon cuenta o pagan', async () => {
    const story = await publishedStory('Medicion', [fullBlock('reservas')]);
    const draft = await createStory('Medicion borrador', { blocks: [fullBlock('reservas')] });
    for (const type of ['visit', 'visit', 'demo_click', 'trial_click', 'website_click']) {
      await http()
        .post(`/platform-success-stories/${story.slug}/events`)
        .send({ type })
        .expect(204);
    }
    // No cuentan: un tipo desconocido, un borrador o un caso que no existe.
    await http()
      .post(`/platform-success-stories/${story.slug}/events`)
      .send({ type: 'otro' })
      .expect(204);
    await http()
      .post(`/platform-success-stories/${draft.slug}/events`)
      .send({ type: 'visit' })
      .expect(204);
    await http()
      .post('/platform-success-stories/no-existe/events')
      .send({ type: 'visit' })
      .expect(204);
    // Sin datos de quien visita: solo el recuento del día.
    const rows = await db.platformSuccessStoryStat.findMany({ where: { storyId: story.id } });
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(
      ['day', 'demoClicks', 'id', 'storyId', 'trialClicks', 'visits', 'websiteClicks'].sort(),
    );
    expect(await db.platformSuccessStoryStat.count({ where: { storyId: draft.id } })).toBe(0);

    // Dos formularios desde el caso: uno acaba creando cuenta y pagando.
    const emailA = `medicion-a-${stamp}@e2e.local`;
    const emailB = `medicion-b-${stamp}@e2e.local`;
    emails.push(emailA, emailB);
    for (const email of [emailA, emailB]) {
      await http()
        .post('/platform-contact')
        .send({
          kind: 'success_story',
          storySlug: story.slug,
          name: 'Visitante',
          email,
          acceptPrivacy: true,
        })
        .expect(204);
    }
    const leadA = await waitFor(() => db.platformLead.findFirst({ where: { email: emailA } }));
    await waitFor(() => db.platformLead.findFirst({ where: { email: emailB } }));
    expect(leadA.utmCampaign).toBe(`caso-${story.slug}`);
    await db.platformLead.update({
      where: { id: leadA.id },
      data: { status: 'customer', trialAt: new Date(), customerAt: new Date() },
    });

    const expected = {
      visits: 2,
      demoClicks: 1,
      trialClicks: 1,
      websiteClicks: 1,
      formSubmissions: 2,
      leads: 2,
      withAccount: 1,
      paying: 1,
    };
    const res = await http()
      .get(`/admin/platform/success-stories/${story.id}/stats?period=30`)
      .set(adminAuth)
      .expect(200);
    expect(res.body).toMatchObject({ period: '30', ...expected });
    // Soporte lo lee; «Todo» sin fecha de inicio.
    const all = await http()
      .get(`/admin/platform/success-stories/${story.id}/stats?period=all`)
      .set(supportAuth)
      .expect(200);
    expect(all.body).toMatchObject({ period: 'all', from: null, ...expected });

    // Un día de hace 100 días solo cuenta en «Todo».
    await db.platformSuccessStoryStat.create({
      data: {
        storyId: story.id,
        day: new Date(`${madridToday(-100)}T00:00:00.000Z`),
        visits: 5,
      },
    });
    const ninety = await http()
      .get(`/admin/platform/success-stories/${story.id}/stats?period=90`)
      .set(adminAuth)
      .expect(200);
    expect(ninety.body.visits).toBe(2);
    const everything = await http()
      .get(`/admin/platform/success-stories/${story.id}/stats?period=all`)
      .set(adminAuth)
      .expect(200);
    expect(everything.body.visits).toBe(7);
  });
});
