import { hash as argonHash } from '@node-rs/argon2';
import request from 'supertest';

import {
  emailEquals,
  insensitiveContains,
  insensitiveEquals,
  literalContains,
} from '../src/common/insensitive-match';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const MAILPIT = process.env.MAILPIT_API_URL ?? 'http://127.0.0.1:8026/api/v1';
const INBOUND_SECRET = 'email-inbound-secret-e2e';
const INBOUND_DOMAIN = 'r.trasteros.test';

interface Mail {
  ID: string;
  To: { Address: string }[];
  Subject: string;
}

/**
 * Correos cuyo destinatario es EXACTAMENTE esa dirección. El buscador de
 * Mailpit no vale tal cual: trata `_` como comodín, justo lo que se prueba.
 */
async function mailsTo(address: string): Promise<Mail[]> {
  const res = await fetch(`${MAILPIT}/search?query=${encodeURIComponent(`to:${address}`)}`);
  if (!res.ok) throw new Error(`Mailpit devolvió ${res.status}`);
  const data = (await res.json()) as { messages?: Mail[] };
  return (data.messages ?? []).filter((m) =>
    m.To.some((t) => t.Address.toLowerCase() === address.toLowerCase()),
  );
}

async function waitMailTo(address: string, subjectIncludes: string): Promise<{ Text: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const found = (await mailsTo(address)).find((m) => m.Subject.includes(subjectIncludes));
    if (found) {
      const res = await fetch(`${MAILPIT}/message/${found.ID}`);
      return (await res.json()) as { Text: string };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`No llegó «${subjectIncludes}» a ${address}`);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenIn = (text: string) => text.match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/)?.[1] ?? '';

/**
 * Un guion bajo o un porcentaje en un email (o en una tarjeta, un código…) no
 * es un comodín: `maria_lopez@…` no es `maria.lopez@…`. Recorre los caminos que
 * deciden a quién pertenece algo o a quién se le da acceso.
 */
describe('Emails con comodines: nunca resuelven a otra persona (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaAdminService;
  let owner: VerifiedUser;
  let auth: { Authorization: string };
  const api = () => request(app.getHttpServer());
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  beforeAll(async () => {
    process.env.INBOUND_EMAIL_DOMAIN = INBOUND_DOMAIN;
    await cleanupTestTenants();
    app = await createTestApp();
    prisma = app.get(PrismaAdminService);
    owner = await registerVerifiedUser(app, 'comodines');
    auth = { Authorization: `Bearer ${owner.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    delete process.env.INBOUND_EMAIL_DOMAIN;
  });

  const rawCustomer = (email: string, firstName = 'Sonda') =>
    prisma.customer.create({
      data: {
        tenantId: owner.tenantId,
        customerType: 'individual',
        firstName,
        lastName: `Comodín ${stamp}`,
        email,
        country: 'ES',
      },
      select: { id: true, email: true },
    });

  it('los helpers contra la base de datos real: igualdad exacta y buscadores literales', async () => {
    const dot = await rawCustomer(`sonda.a-${stamp}@e2e.local`);
    const under = await rawCustomer(`sonda_a-${stamp}@e2e.local`);
    const upper = await rawCustomer(`SONDAxA-${stamp}@e2e.local`);
    const pct = await rawCustomer(`sonda%a-${stamp}@e2e.local`);
    const back = await rawCustomer(`sonda\\a-${stamp}@e2e.local`);
    const idsOf = async (email: object) =>
      (
        await prisma.customer.findMany({
          where: { tenantId: owner.tenantId, email },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
        })
      ).map((r) => r.id);

    // Igualdad: cada dirección solo se encuentra a sí misma.
    expect(await idsOf(emailEquals(`sonda_a-${stamp}@e2e.local`))).toEqual([under.id]);
    expect(await idsOf(emailEquals(`sonda.a-${stamp}@e2e.local`))).toEqual([dot.id]);
    expect(await idsOf(emailEquals(`sonda%a-${stamp}@e2e.local`))).toEqual([pct.id]);
    expect(await idsOf(emailEquals(`sonda\\a-${stamp}@e2e.local`))).toEqual([back.id]);
    // Sin distinguir mayúsculas, en los dos sentidos.
    expect(await idsOf(emailEquals(`  SONDA.A-${stamp.toUpperCase()}@E2E.LOCAL `))).toEqual([
      dot.id,
    ]);
    expect(await idsOf(emailEquals(`sondaxa-${stamp}@e2e.local`))).toEqual([upper.id]);
    // Un comodín suelto no encuentra a nadie.
    expect(await idsOf(emailEquals('%'))).toEqual([]);
    expect(await idsOf(emailEquals(`sonda__-${stamp}@e2e.local`))).toEqual([]);
    expect(await idsOf(insensitiveEquals(`%${stamp}@e2e.local`))).toEqual([]);
    // Una barra invertida al final no rompe la consulta.
    expect(await idsOf(emailEquals('sonda\\'))).toEqual([]);

    // Buscadores: `_`, `%` y `\` se buscan tal cual.
    expect(await idsOf(insensitiveContains(`_a-${stamp}`))).toEqual([under.id]);
    expect(await idsOf(insensitiveContains(`%a-${stamp}`))).toEqual([pct.id]);
    expect(await idsOf(insensitiveContains(`\\a-${stamp}`))).toEqual([back.id]);
    expect(await idsOf(insensitiveContains(`XA-${stamp}`))).toEqual([upper.id]);
    expect(await idsOf(literalContains(`_a-${stamp}`))).toEqual([under.id]);
    expect(await idsOf(literalContains(`xa-${stamp}`))).toEqual([]);

    // Y el buscador de la pantalla de inquilinos, igual.
    const search = await api()
      .get('/customers/page')
      .query({ search: `sonda_a-${stamp}` })
      .set(auth)
      .expect(200);
    expect(search.body.items.map((c: { id: string }) => c.id)).toEqual([under.id]);
    const all = await api().get('/customers/page').query({ search: '%' }).set(auth).expect(200);
    expect(all.body.items.map((c: { id: string }) => c.id)).toEqual([pct.id]);
  });

  it('portal: el enlace de acceso no se resuelve con un guion bajo y va siempre a la dirección de la ficha', async () => {
    // La ficha guarda la dirección con mayúsculas (importaciones antiguas).
    const stored = `Maria.Lopez-${stamp}@e2e.local`;
    const victim = await rawCustomer(stored, 'María');
    const attacker = `maria_lopez-${stamp}@e2e.local`;

    // El atacante pide el enlace con SU dirección, que «se parece».
    await api()
      .post('/portal/login/request')
      .send({ tenantSlug: owner.slug, email: attacker })
      .expect(204);
    // Con un porcentaje, la petición ni siquiera pasa la validación.
    const pct = await api()
      .post('/portal/login/request')
      .send({ tenantSlug: owner.slug, email: `%-${stamp}@e2e.local` });
    expect(pct.status).toBe(400);

    // La inquilina de verdad lo pide escribiendo su email en minúsculas.
    await api()
      .post('/portal/login/request')
      .send({ tenantSlug: owner.slug, email: stored.toUpperCase() })
      .expect(204);
    const mail = await waitMailTo(stored, 'Accede');
    await pause(1500);

    // Al atacante no le ha llegado nada, y a ella un solo correo (el suyo).
    expect(await mailsTo(attacker)).toHaveLength(0);
    expect(await mailsTo(stored)).toHaveLength(1);
    const session = await api()
      .post('/portal/login/consume')
      .send({ token: tokenIn(mail.Text) })
      .expect(200);
    expect(session.body.customerId).toBe(victim.id);
  });

  it('portal: con las dos direcciones dadas de alta, cada una abre su ficha', async () => {
    // Primero la del guion bajo; la del punto, después (más reciente: es la
    // que se elegía cuando el guion bajo valía por cualquier carácter).
    const under = await rawCustomer(`pepe_ruiz-${stamp}@e2e.local`, 'Pepe guion');
    const dot = await rawCustomer(`pepe.ruiz-${stamp}@e2e.local`, 'Pepe punto');

    await api()
      .post('/portal/login/request')
      .send({ tenantSlug: owner.slug, email: under.email })
      .expect(204);
    const mail = await waitMailTo(under.email!, 'Accede');
    await pause(1000);
    expect(await mailsTo(dot.email!)).toHaveLength(0);
    const session = await api()
      .post('/portal/login/consume')
      .send({ token: tokenIn(mail.Text) })
      .expect(200);
    expect(session.body.customerId).toBe(under.id);
  });

  it('portal: restablecer la contraseña y entrar con ella tampoco valen con la dirección parecida', async () => {
    const stored = `rosa.diaz-${stamp}@e2e.local`;
    const victim = await rawCustomer(stored, 'Rosa');
    const attacker = `rosa_diaz-${stamp}@e2e.local`;

    await api()
      .post('/portal/login/forgot')
      .send({ tenantSlug: owner.slug, email: attacker })
      .expect(204);
    await api()
      .post('/portal/login/forgot')
      .send({ tenantSlug: owner.slug, email: stored })
      .expect(204);
    const mail = await waitMailTo(stored, 'contraseña');
    await pause(1500);
    expect(await mailsTo(attacker)).toHaveLength(0);
    expect(await mailsTo(stored)).toHaveLength(1);

    const reset = await api()
      .post('/portal/login/reset')
      .send({ token: tokenIn(mail.Text), password: 'ClaveNueva123' })
      .expect(200);
    expect(reset.body.customerId).toBe(victim.id);

    // Con la contraseña buena y la dirección parecida no se entra.
    const lookalike = await api()
      .post('/portal/login/password')
      .send({ tenantSlug: owner.slug, email: attacker, password: 'ClaveNueva123' });
    expect(lookalike.status).toBe(401);
    expect(lookalike.body.code).toBe('portal_login_failed');
    const real = await api()
      .post('/portal/login/password')
      .send({ tenantSlug: owner.slug, email: stored.toUpperCase(), password: 'ClaveNueva123' })
      .expect(200);
    expect(real.body.customerId).toBe(victim.id);
  });

  it('portal: el cambio de email solo se rechaza si esa dirección exacta es de otra ficha', async () => {
    const other = await rawCustomer(`nuria.sanz-${stamp}@e2e.local`, 'Nuria');
    const me = await rawCustomer(`cambia-${stamp}@e2e.local`, 'Cambia');
    await prisma.customer.update({
      where: { id: me.id },
      data: { portalAccessEnabled: true, portalPasswordHash: await argonHash('ClaveMia123') },
    });
    const login = await api()
      .post('/portal/login/password')
      .send({ tenantSlug: owner.slug, email: me.email, password: 'ClaveMia123' })
      .expect(200);
    const portal = { Authorization: `Bearer ${login.body.accessToken as string}` };

    // La dirección de otra persona (en mayúsculas) sigue sin poder cogerse…
    const taken = await api()
      .post('/portal/me/email-change')
      .set(portal)
      .send({ email: other.email!.toUpperCase(), currentPassword: 'ClaveMia123' });
    expect(taken.status).toBe(400);
    expect(taken.body.code).toBe('email_in_use');
    // …y una parecida, que es de otra persona distinta, sí.
    const lookalike = await api()
      .post('/portal/me/email-change')
      .set(portal)
      .send({ email: `nuria_sanz-${stamp}@e2e.local`, currentPassword: 'ClaveMia123' });
    expect(lookalike.status).toBe(204);
  });

  it('reserva online: con una dirección parecida a la de un inquilino se crea otra ficha, no se cuelga de la suya', async () => {
    const fac = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 3 });
    const victimId = await createCustomer(app, owner.accessToken, {
      email: `ana.garcia-${stamp}@e2e.local`,
    });
    const book = (email: string, documentNumber: string) =>
      api()
        .post(`/public/move-in/book/${owner.slug}`)
        .send({
          facilityId: fac.facilityId,
          unitTypeId: fac.unitTypeId,
          startDate: '2026-03-01',
          customer: {
            firstName: 'Quien',
            lastName: 'Reserva',
            email,
            phone: '600000000',
            documentNumber,
          },
        });

    const lookalike = await book(`ana_garcia-${stamp}@e2e.local`, '12345678Z');
    expect(lookalike.status).toBe(201);
    // Es una persona nueva: sigue en pantalla con su enlace…
    expect(lookalike.body.signingToken).toContain('.');
    expect(lookalike.body.signingLinkSentTo).toBeNull();
    // …y el contrato es de SU ficha, no de la inquilina.
    const contract = await api()
      .get(`/contracts/${lookalike.body.contractId as string}`)
      .set(auth)
      .expect(200);
    expect(contract.body.customerId).not.toBe(victimId);
    const created = await prisma.customer.findUniqueOrThrow({
      where: { id: contract.body.customerId as string },
      select: { email: true },
    });
    expect(created.email).toBe(`ana_garcia-${stamp}@e2e.local`);
    expect(await prisma.contract.count({ where: { customerId: victimId } })).toBe(0);

    // Con su dirección de verdad (en mayúsculas) sigue valiendo lo de siempre:
    // el enlace no se enseña, se le envía a ella.
    const same = await book(`ANA.GARCIA-${stamp}@E2E.local`, '87654321X');
    expect(same.status).toBe(201);
    expect(same.body.signingToken).toBeNull();
    expect(same.body.signingLinkSentTo).toContain('@e2e.local');
    const hers = await api()
      .get(`/contracts/${same.body.contractId as string}`)
      .set(auth)
      .expect(200);
    expect(hers.body.customerId).toBe(victimId);
  });

  it('correo entrante: una dirección parecida no escribe en el hilo de otro inquilino', async () => {
    const stored = `luis.perez-${stamp}@e2e.local`;
    const customerId = await createCustomer(app, owner.accessToken, { email: stored });
    const inbound = (from: string) =>
      api()
        .post('/webhooks/email-inbound')
        .set('X-Inbound-Secret', INBOUND_SECRET)
        .send({ from, text: 'Cambiad mi cuenta del banco', dmarc: 'pass' });

    const lookalike = await inbound(`luis_perez-${stamp}@e2e.local`);
    expect(lookalike.status).toBe(200);
    expect(lookalike.body.received).toBe(false);
    // Un porcentaje no es un email: no pasa la validación.
    expect((await inbound(`%-${stamp}@e2e.local`)).status).toBe(400);
    const empty = await api().get(`/customers/${customerId}/messages`).set(auth).expect(200);
    expect(empty.body).toHaveLength(0);

    const real = await inbound(`LUIS.PEREZ-${stamp}@E2E.local`);
    expect(real.body.received).toBe(true);
    const thread = await api().get(`/customers/${customerId}/messages`).set(auth).expect(200);
    expect(thread.body).toHaveLength(1);
  });

  it('ticket de soporte: por correo solo escribe un usuario del negocio con esa dirección exacta', async () => {
    const ticket = await api()
      .post('/support/tickets')
      .set(auth)
      .send({ subject: 'No puedo facturar', body: 'Me da error', priority: 'normal' })
      .expect(201);
    const id = ticket.body.id as string;
    // La dirección de respuesta del ticket la crea el primer correo que sale de
    // él (en segundo plano); si no hay ninguno, se pone una aquí.
    const currentToken = async () =>
      (await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).replyToken;
    for (let i = 0; i < 20 && !(await currentToken()); i += 1) await pause(150);
    if (!(await currentToken())) {
      const own = `${stamp}${'0'.repeat(32)}`.replace(/[^0-9a-f]/g, 'a').slice(0, 32);
      await prisma.supportTicket.update({ where: { id }, data: { replyToken: own } });
    }
    const reply = async (from: string) =>
      api()
        .post('/webhooks/email-inbound')
        .set('X-Inbound-Secret', INBOUND_SECRET)
        .send({
          from,
          to: `t-${(await currentToken())!}@${INBOUND_DOMAIN}`,
          text: 'Soy yo',
          dmarc: 'pass',
        })
        .expect(200);

    // El email del propietario lleva guiones: se cambia uno por un guion bajo.
    const lookalike = owner.email.replace('-', '_');
    expect(lookalike).not.toBe(owner.email);
    // La dirección parecida no escribe como el usuario: queda solo en una nota
    // interna, que el negocio no ve (la cuenta de abajo lo comprueba).
    expect((await reply(lookalike)).body.received).toBe(true);
    expect(
      await prisma.supportTicketMessage.count({
        where: { ticketId: id, authorUserId: { not: null }, body: 'Soy yo' },
      }),
    ).toBe(0);
    expect((await reply(owner.email.toUpperCase())).body.received).toBe(true);
    const detail = await api().get(`/support/tickets/${id}`).set(auth).expect(200);
    const bodies = (detail.body.messages as { body: string }[]).map((m) => m.body);
    expect(bodies.filter((b) => b === 'Soy yo')).toHaveLength(1);
  });

  it('tarjeta RFID: un comodín no abre la puerta', async () => {
    const fac = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 0 });
    const customerId = await createCustomer(app, owner.accessToken);
    const device = await api()
      .post('/access/devices')
      .set(auth)
      .send({
        facilityId: fac.facilityId,
        type: 'gate',
        name: 'Cancela',
        hardwareId: `rfid-${stamp}`,
      })
      .expect(201);
    const apiKey = device.body.revealedApiKey as string;
    await api()
      .post('/access/credentials')
      .set(auth)
      .send({ allFacilities: true, customerId, method: 'rfid', rfidUid: 'AB12CD34' })
      .expect(201);
    const verify = (credential: string) =>
      api()
        .post('/access/verify')
        .set('X-Device-Key', apiKey)
        .send({ method: 'rfid', credential, deviceId: `rfid-${stamp}` })
        .expect(200);

    expect((await verify('%')).body.allowed).toBe(false);
    expect((await verify('AB12CD3_')).body.allowed).toBe(false);
    expect((await verify('AB%')).body.allowed).toBe(false);
    // La tarjeta de verdad sí, la mande el lector en mayúsculas o en minúsculas.
    expect((await verify('ab12cd34')).body.allowed).toBe(true);
  });

  it('contacto → inquilino: no se enlaza a la ficha de una dirección parecida', async () => {
    const existingId = await createCustomer(app, owner.accessToken, {
      email: `sara.gil-${stamp}@e2e.local`,
    });
    const lead = await api()
      .post('/leads')
      .set(auth)
      .send({ source: 'manual', firstName: 'Sara', email: `sara_gil-${stamp}@e2e.local` })
      .expect(201);
    const converted = await api()
      .post(`/leads/${lead.body.id as string}/convert`)
      .set(auth)
      .send({})
      .expect(201);
    expect(converted.body.convertedCustomerId).toBeTruthy();
    expect(converted.body.convertedCustomerId).not.toBe(existingId);

    // Con la misma dirección (en mayúsculas) sí se enlaza a la ficha que hay.
    const again = await api()
      .post('/leads')
      .set(auth)
      .send({ source: 'manual', firstName: 'Sara', email: `SARA.GIL-${stamp}@e2e.local` })
      .expect(201);
    const linked = await api()
      .post(`/leads/${again.body.id as string}/convert`)
      .set(auth)
      .send({})
      .expect(201);
    expect(linked.body.convertedCustomerId).toBe(existingId);
  });

  it('baja comercial y RGPD: lo de una dirección no arrastra a la parecida', async () => {
    const dot = await rawCustomer(`olga.vera-${stamp}@e2e.local`, 'Olga punto');
    const under = await rawCustomer(`olga_vera-${stamp}@e2e.local`, 'Olga guion');
    const lead = await api()
      .post('/leads')
      .set(auth)
      .send({ source: 'manual', firstName: 'Olga', email: `olga.vera-${stamp}@e2e.local` })
      .expect(201);

    // Se da de baja de las ofertas la del guion bajo: la otra sigue recibiéndolas.
    await api()
      .post(`/customers/${under.id}/marketing`)
      .set(auth)
      .send({ subscribed: false })
      .expect((res) => expect([200, 201, 204]).toContain(res.status));
    const after = await prisma.customer.findMany({
      where: { id: { in: [dot.id, under.id] } },
      select: { id: true, marketingOptOutAt: true },
    });
    expect(after.find((c) => c.id === under.id)?.marketingOptOutAt).not.toBeNull();
    expect(after.find((c) => c.id === dot.id)?.marketingOptOutAt).toBeNull();

    // Se anonimiza la del guion bajo: el contacto de la otra dirección sigue intacto.
    await api().post(`/rgpd/customers/${under.id}/anonymize`).set(auth).expect(204);
    const kept = await prisma.lead.findUniqueOrThrow({
      where: { id: lead.body.id as string },
      select: { email: true, deletedAt: true },
    });
    expect(kept.email).toBe(`olga.vera-${stamp}@e2e.local`);
    expect(kept.deletedAt).toBeNull();
  });

  it('leads de la plataforma: quien escribe o se registra con una dirección parecida no hereda el lead de otro', async () => {
    const original = `demo.lead-${stamp}@e2e.local`;
    const lookalike = `demo_lead-${stamp}@e2e.local`;
    const contact = (email: string, name: string) =>
      api()
        .post('/platform-contact')
        .send({ kind: 'demo', name, email, company: `Trasteros ${name}`, acceptPrivacy: true })
        .expect(204);
    await contact(original, 'Original Uno');
    await contact(lookalike, 'Parecido Dos');
    const leads = await prisma.platformLead.findMany({
      where: { email: { in: [original, lookalike] } },
      select: { email: true, contactName: true },
      orderBy: { createdAt: 'asc' },
    });
    // Dos leads distintos: el segundo no se ha sumado al primero.
    expect(leads).toEqual([
      { email: original, contactName: 'Original Uno' },
      { email: lookalike, contactName: 'Parecido Dos' },
    ]);

    // Una cuenta nueva con una dirección parecida a la de un lead no se lo queda
    // (con él heredaría su comercial y su propuesta).
    const leadEmail = `alta.lead-${stamp}@e2e.local`;
    const signupEmail = `alta_lead-${stamp}@e2e.local`;
    await contact(leadEmail, 'Lead Del Alta');
    const slug = `test-comodin-alta-${stamp}`;
    await api()
      .post('/auth/register')
      .redirects(1)
      .send({
        tenantName: 'Test alta parecida',
        tenantSlug: slug,
        fullName: 'Alta Parecida',
        email: signupEmail,
        password: 'Secret123',
        acceptTerms: true,
      })
      .expect(201);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug }, select: { id: true } });
    let own: { email: string | null } | null = null;
    for (let i = 0; i < 40 && !own; i += 1) {
      own = await prisma.platformLead.findUnique({
        where: { tenantId: tenant.id },
        select: { email: true },
      });
      if (!own) await pause(150);
    }
    expect(own?.email).toBe(signupEmail);
    const untouched = await prisma.platformLead.findMany({
      where: { email: { in: [original, lookalike, leadEmail] } },
      select: { tenantId: true },
    });
    expect(untouched.map((l) => l.tenantId)).toEqual([null, null, null]);
  });
});
