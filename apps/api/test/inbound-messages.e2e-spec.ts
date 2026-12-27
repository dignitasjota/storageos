import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const VERIFY_TOKEN = 'verify-token-e2e';
const EMAIL_SECRET = 'email-inbound-secret-e2e';

/**
 * Inbound de mensajes: respuestas del inquilino por WhatsApp/email que entran
 * al hilo de chat del cliente. El WABA/email es global → se resuelve el
 * customer por el remitente.
 */
describe('Inbound de mensajes (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Los secrets del inbound los fija `env-setup.ts` (el ConfigModule cachea).
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('verifica el webhook de WhatsApp (GET hub.challenge)', async () => {
    const ok = await request(app.getHttpServer()).get('/webhooks/whatsapp').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': VERIFY_TOKEN,
      'hub.challenge': '123456',
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('123456');

    // Token incorrecto → 403.
    await request(app.getHttpServer())
      .get('/webhooks/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'malo', 'hub.challenge': 'x' })
      .expect(403);
  });

  it('un WhatsApp entrante del inquilino aparece en su chat', async () => {
    const owner = await registerVerifiedUser(app, 'inbound-wa');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const customer = await request(app.getHttpServer()).post('/customers').set(auth).send({
      customerType: 'individual',
      firstName: 'Wasap',
      lastName: 'Cliente',
      phone: '+34600123456',
      country: 'ES',
    });
    const customerId = customer.body.id as string;

    // Meta postea con el teléfono del remitente (formato internacional sin +).
    const webhook = await request(app.getHttpServer())
      .post('/webhooks/whatsapp')
      .send({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    { from: '34600123456', type: 'text', text: { body: 'Hola, ¿está libre?' } },
                  ],
                },
              },
            ],
          },
        ],
      });
    expect(webhook.status).toBe(200);
    expect(webhook.body.received).toBe(true);

    // El staff ve el mensaje en el hilo del cliente, con canal whatsapp.
    const thread = await request(app.getHttpServer())
      .get(`/customers/${customerId}/messages`)
      .set(auth);
    expect(thread.status).toBe(200);
    expect(thread.body).toHaveLength(1);
    expect(thread.body[0]).toMatchObject({
      senderType: 'customer',
      channel: 'whatsapp',
      body: 'Hola, ¿está libre?',
    });
  });

  it('un email entrante (con secret) aparece en el chat; sin secret da 403', async () => {
    const owner = await registerVerifiedUser(app, 'inbound-email');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const customer = await request(app.getHttpServer()).post('/customers').set(auth).send({
      customerType: 'individual',
      firstName: 'Mail',
      lastName: 'Cliente',
      email: 'mail-inbound@e2e.local',
      country: 'ES',
    });
    const customerId = customer.body.id as string;

    // Sin secret → 403.
    await request(app.getHttpServer())
      .post('/webhooks/email-inbound')
      .send({ from: 'mail-inbound@e2e.local', text: 'Respondo por correo' })
      .expect(403);
    // Y no se llega a analizar el cuerpo: uno roto daría 400.
    await request(app.getHttpServer())
      .post('/webhooks/email-inbound')
      .type('application/json')
      .send('{roto')
      .expect(403);

    // Con el secret correcto → registrado.
    const ok = await request(app.getHttpServer())
      .post('/webhooks/email-inbound')
      .set('X-Inbound-Secret', EMAIL_SECRET)
      .send({ from: 'MAIL-INBOUND@e2e.local', text: 'Respondo por correo' });
    expect(ok.status).toBe(200);
    expect(ok.body.received).toBe(true);

    const thread = await request(app.getHttpServer())
      .get(`/customers/${customerId}/messages`)
      .set(auth);
    expect(thread.body).toHaveLength(1);
    // Sin veredicto DMARC del proveedor → entra, pero marcado como no verificado
    // (el `From` de un email lo puede falsificar cualquiera).
    expect(thread.body[0]).toMatchObject({
      senderType: 'customer',
      channel: 'email',
      senderVerified: false,
    });

    // Con DMARC pass (cabecera Authentication-Results cruda) → verificado.
    await request(app.getHttpServer())
      .post('/webhooks/email-inbound')
      .set('X-Inbound-Secret', EMAIL_SECRET)
      .send({
        from: 'mail-inbound@e2e.local',
        text: 'Este sí es mío',
        authenticationResults:
          'mx.proveedor.com; spf=pass; dkim=pass header.d=e2e.local; dmarc=pass (p=reject)',
      })
      .expect(200);
    const thread2 = await request(app.getHttpServer())
      .get(`/customers/${customerId}/messages`)
      .set(auth);
    const verified = (thread2.body as Array<{ body: string; senderVerified: boolean }>).find(
      (m) => m.body === 'Este sí es mío',
    );
    expect(verified?.senderVerified).toBe(true);

    // La notificación al staff del mensaje no verificado lo avisa en el título.
    const notifs = await request(app.getHttpServer()).get('/notifications').set(auth);
    const titles = (notifs.body.items as Array<{ title: string }>).map((n) => n.title);
    expect(titles.some((t) => t.includes('remitente no verificado'))).toBe(true);
  });

  it('teléfono ambiguo entre 2 tenants sin conversación previa → se descarta (no adivina)', async () => {
    const tenantA = await registerVerifiedUser(app, 'inbound-amb-a');
    const tenantB = await registerVerifiedUser(app, 'inbound-amb-b');
    const phone = '+34611222333';

    const custA = await request(app.getHttpServer())
      .post('/customers')
      .set({ Authorization: `Bearer ${tenantA.accessToken}` })
      .send({
        customerType: 'individual',
        firstName: 'A',
        lastName: 'Cliente',
        phone,
        country: 'ES',
      });
    const custB = await request(app.getHttpServer())
      .post('/customers')
      .set({ Authorization: `Bearer ${tenantB.accessToken}` })
      .send({
        customerType: 'individual',
        firstName: 'B',
        lastName: 'Cliente',
        phone,
        country: 'ES',
      });

    const webhook = await request(app.getHttpServer())
      .post('/webhooks/whatsapp')
      .send({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [{ from: '34611222333', type: 'text', text: { body: 'Ambiguo' } }],
                },
              },
            ],
          },
        ],
      });
    expect(webhook.status).toBe(200);

    // Ninguno de los dos tenants debe ver el mensaje (sin señal fiable para elegir).
    const threadA = await request(app.getHttpServer())
      .get(`/customers/${custA.body.id}/messages`)
      .set({ Authorization: `Bearer ${tenantA.accessToken}` });
    const threadB = await request(app.getHttpServer())
      .get(`/customers/${custB.body.id}/messages`)
      .set({ Authorization: `Bearer ${tenantB.accessToken}` });
    expect(threadA.body).toHaveLength(0);
    expect(threadB.body).toHaveLength(0);
  });

  it('teléfono ambiguo entre 2 tenants CON conversación previa → resuelve al tenant correcto', async () => {
    const tenantA = await registerVerifiedUser(app, 'inbound-tie-a');
    const tenantB = await registerVerifiedUser(app, 'inbound-tie-b');
    const phone = '+34622333444';

    const custA = await request(app.getHttpServer())
      .post('/customers')
      .set({ Authorization: `Bearer ${tenantA.accessToken}` })
      .send({
        customerType: 'individual',
        firstName: 'A',
        lastName: 'Cliente',
        phone,
        country: 'ES',
      });
    const custB = await request(app.getHttpServer())
      .post('/customers')
      .set({ Authorization: `Bearer ${tenantB.accessToken}` })
      .send({
        customerType: 'individual',
        firstName: 'B',
        lastName: 'Cliente',
        phone,
        country: 'ES',
      });

    // Solo el tenant B le ha escrito antes por WhatsApp → tiene una conversación activa.
    await request(app.getHttpServer())
      .post('/communications')
      .set({ Authorization: `Bearer ${tenantB.accessToken}` })
      .send({
        channel: 'whatsapp',
        recipient: phone,
        customerId: custB.body.id,
        bodyText: 'Hola, tu trastero está listo',
      })
      .expect(201);

    const webhook = await request(app.getHttpServer())
      .post('/webhooks/whatsapp')
      .send({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [{ from: '34622333444', type: 'text', text: { body: 'Gracias!' } }],
                },
              },
            ],
          },
        ],
      });
    expect(webhook.status).toBe(200);

    const threadA = await request(app.getHttpServer())
      .get(`/customers/${custA.body.id}/messages`)
      .set({ Authorization: `Bearer ${tenantA.accessToken}` });
    const threadB = await request(app.getHttpServer())
      .get(`/customers/${custB.body.id}/messages`)
      .set({ Authorization: `Bearer ${tenantB.accessToken}` });
    expect(threadA.body).toHaveLength(0);
    expect(threadB.body).toHaveLength(1);
    expect(threadB.body[0]).toMatchObject({
      senderType: 'customer',
      channel: 'whatsapp',
      body: 'Gracias!',
    });
  });
});
