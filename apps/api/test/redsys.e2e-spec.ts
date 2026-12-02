import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import {
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';

async function configureRedsys(app: INestApplication, token: string) {
  const res = await request(app.getHttpServer())
    .put('/settings/redsys')
    .set('Authorization', `Bearer ${token}`)
    .send({
      merchantCode: '999008881',
      terminal: '1',
      secretKey: TEST_KEY,
      environment: 'test',
      enabled: true,
    });
  if (res.status !== 200)
    throw new Error(`config failed ${res.status}: ${JSON.stringify(res.body)}`);
}

async function issuedInvoice(app: INestApplication, token: string): Promise<string> {
  const customerId = await createCustomer(app, token);
  const invoiceId = await createDraftInvoice(app, token, customerId, { unitPrice: 100 });
  const issue = await request(app.getHttpServer())
    .post(`/invoices/${invoiceId}/issue`)
    .set('Authorization', `Bearer ${token}`);
  if (issue.status !== 201 && issue.status !== 200) {
    throw new Error(`issue failed ${issue.status}: ${JSON.stringify(issue.body)}`);
  }
  return invoiceId;
}

describe('Redsys (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('settings: por defecto deshabilitado y sin clave', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-default');
    const res = await request(app.getHttpServer())
      .get('/settings/redsys')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: false, hasSecretKey: false });
  });

  it('settings: activar sin clave → 400', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-nokey');
    const res = await request(app.getHttpServer())
      .put('/settings/redsys')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ merchantCode: '999008881', terminal: '1', environment: 'test', enabled: true });
    expect(res.status).toBe(400);
  });

  it('redirect genera formulario firmado y la notificación válida marca pagada', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-pay');
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    const redirect = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({});
    expect(redirect.status).toBe(200);
    expect(redirect.body.url).toContain('redsys.es');
    expect(redirect.body.signature.length).toBeGreaterThan(20);

    const params = JSON.parse(
      Buffer.from(redirect.body.merchantParameters, 'base64').toString('utf8'),
    );
    const order = params.DS_MERCHANT_ORDER as string;
    expect(params.DS_MERCHANT_AMOUNT).toBe('12100'); // 100 + 21% IVA
    // Cobro lanzado por el equipo desde el panel: vuelve a la factura, en la
    // plataforma (no a la web del negocio ni como pago de un cliente).
    expect(params.DS_MERCHANT_URLOK).toMatch(new RegExp(`/invoices/${invoiceId}\\?redsys=ok$`));
    expect(params.DS_MERCHANT_URLKO).toMatch(new RegExp(`/invoices/${invoiceId}\\?redsys=ko$`));

    // Simula la notificación servidor-a-servidor de Redsys (pago aprobado).
    const notif = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Response: '0000',
      Ds_Amount: '12100',
    });
    const signature = signRequest(notif, order, TEST_KEY);
    const webhook = await request(app.getHttpServer()).post('/webhooks/redsys').send({
      Ds_SignatureVersion: 'HMAC_SHA256_V1',
      Ds_MerchantParameters: notif,
      Ds_Signature: signature,
    });
    expect(webhook.status).toBe(200);

    const detail = await request(app.getHttpServer())
      .get(`/invoices/${invoiceId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(detail.body.status).toBe('paid');
    const paymentsAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const pays1 = await request(app.getHttpServer())
      .get(`/payments?invoiceId=${invoiceId}`)
      .set(paymentsAuth);
    const countAfter1 = (pays1.body as unknown[]).length;

    // Idempotencia: Redsys reentrega notificaciones. La MISMA notificación otra
    // vez → order ya 'paid' → no crea un segundo Payment.
    const dup = await request(app.getHttpServer()).post('/webhooks/redsys').send({
      Ds_SignatureVersion: 'HMAC_SHA256_V1',
      Ds_MerchantParameters: notif,
      Ds_Signature: signature,
    });
    expect(dup.status).toBe(200);
    const pays2 = await request(app.getHttpServer())
      .get(`/payments?invoiceId=${invoiceId}`)
      .set(paymentsAuth);
    expect((pays2.body as unknown[]).length).toBe(countAfter1);
  });

  it('notificación con firma inválida NO marca pagada', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-badsig');
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    const redirect = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({});
    const params = JSON.parse(
      Buffer.from(redirect.body.merchantParameters, 'base64').toString('utf8'),
    );
    const order = params.DS_MERCHANT_ORDER as string;

    const notif = encodeMerchantParameters({ Ds_Order: order, Ds_Response: '0000' });
    const webhook = await request(app.getHttpServer()).post('/webhooks/redsys').send({
      Ds_SignatureVersion: 'HMAC_SHA256_V1',
      Ds_MerchantParameters: notif,
      Ds_Signature: 'firmaInvalida==',
    });
    expect(webhook.status).toBe(200); // se acusa recibo pero no se procesa

    const detail = await request(app.getHttpServer())
      .get(`/invoices/${invoiceId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(detail.body.status).toBe('issued');
  });

  it('Bizum: sin activar → 400; activado → el redirect fuerza PAYMETHODS z', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-bizum');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken); // enabled, bizum off por defecto
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    // Bizum desactivado → 400 bizum_not_enabled.
    const denied = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({ payMethod: 'bizum' });
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('bizum_not_enabled');

    // Activar Bizum.
    const upd = await request(app.getHttpServer()).put('/settings/redsys').set(auth).send({
      merchantCode: '999008881',
      terminal: '1',
      environment: 'test',
      enabled: true,
      bizumEnabled: true,
    });
    expect(upd.status).toBe(200);
    expect(upd.body.bizumEnabled).toBe(true);

    // Redirect con payMethod bizum → DS_MERCHANT_PAYMETHODS = 'z'.
    const redirect = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({ payMethod: 'bizum' });
    expect(redirect.status).toBe(200);
    const params = JSON.parse(
      Buffer.from(redirect.body.merchantParameters, 'base64').toString('utf8'),
    );
    expect(params.DS_MERCHANT_PAYMETHODS).toBe('z');

    // Redirect con tarjeta → 'C'.
    const card = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({ payMethod: 'card' });
    const cardParams = JSON.parse(
      Buffer.from(card.body.merchantParameters, 'base64').toString('utf8'),
    );
    expect(cardParams.DS_MERCHANT_PAYMETHODS).toBe('C');

    // Vuelve a Bizum y paga: el cobro queda anotado como Bizum (no como tarjeta).
    const again = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({ payMethod: 'bizum' });
    const order = JSON.parse(Buffer.from(again.body.merchantParameters, 'base64').toString('utf8'))
      .DS_MERCHANT_ORDER as string;
    const notif = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Response: '0000',
      Ds_Amount: '12100',
    });
    await request(app.getHttpServer())
      .post('/webhooks/redsys')
      .send({
        Ds_SignatureVersion: 'HMAC_SHA256_V1',
        Ds_MerchantParameters: notif,
        Ds_Signature: signRequest(notif, order, TEST_KEY),
      })
      .expect(200);
    const pays = await request(app.getHttpServer())
      .get(`/payments?invoiceId=${invoiceId}`)
      .set(auth);
    expect((pays.body as { methodType: string }[]).map((p) => p.methodType)).toEqual(['bizum']);
  });

  it('portal (pago tras firmar la reserva): disponibilidad de Bizum + redirect del propio inquilino', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-portal-bizum');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken);
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);

    // Sesión de portal del inquilino (la firma remota devuelve una equivalente).
    const link = await request(app.getHttpServer())
      .post(`/customers/${customerId}/portal-link`)
      .set(auth);
    const token = new URL(link.body.url).searchParams.get('token')!;
    const consume = await request(app.getHttpServer())
      .post('/portal/login/consume')
      .send({ token });
    const portal = { Authorization: `Bearer ${consume.body.accessToken}` };

    const before = await request(app.getHttpServer())
      .get('/portal/me/redsys/enabled')
      .set(portal)
      .expect(200);
    expect(before.body).toEqual({
      enabled: true,
      bizumEnabled: false,
      cardEnabled: true,
      cardOnFileEnabled: false,
    });
    const denied = await request(app.getHttpServer())
      .post(`/portal/me/invoices/${invoiceId}/redsys-redirect`)
      .set(portal)
      .send({ payMethod: 'bizum' });
    expect(denied.body.code).toBe('bizum_not_enabled');

    await request(app.getHttpServer())
      .put('/settings/redsys')
      .set(auth)
      .send({
        merchantCode: '999008881',
        terminal: '1',
        environment: 'test',
        enabled: true,
        bizumEnabled: true,
      })
      .expect(200);
    const after = await request(app.getHttpServer())
      .get('/portal/me/redsys/enabled')
      .set(portal)
      .expect(200);
    expect(after.body.bizumEnabled).toBe(true);

    const redirect = await request(app.getHttpServer())
      .post(`/portal/me/invoices/${invoiceId}/redsys-redirect`)
      .set(portal)
      .send({ payMethod: 'bizum' });
    expect(redirect.status).toBe(200);
    const params = JSON.parse(
      Buffer.from(redirect.body.merchantParameters, 'base64').toString('utf8'),
    );
    expect(params.DS_MERCHANT_PAYMETHODS).toBe('z');
  });

  it('vuelta del pago: al origen desde el que se paga si es del negocio, con contexto, idioma y un identificador de un solo uso', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-return');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken);
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);
    const link = await request(app.getHttpServer())
      .post(`/customers/${customerId}/portal-link`)
      .set(auth);
    const platform = new URL(link.body.url);
    const token = platform.searchParams.get('token')!;
    const consume = await request(app.getHttpServer())
      .post('/portal/login/consume')
      .send({ token });
    const portal = { Authorization: `Bearer ${consume.body.accessToken}` };

    const urlOk = async (body: Record<string, unknown>) => {
      const res = await request(app.getHttpServer())
        .post(`/portal/me/invoices/${invoiceId}/redsys-redirect`)
        .set(portal)
        .send(body);
      expect(res.status).toBe(200);
      const p = JSON.parse(Buffer.from(res.body.merchantParameters, 'base64').toString('utf8'));
      return new URL(p.DS_MERCHANT_URLOK as string);
    };

    // Un origen ajeno no vale: vuelve a la plataforma (sin dominio ni subdominio listo).
    const foreign = await urlOk({ returnOrigin: 'https://evil.example' });
    expect(foreign.origin).toBe(platform.origin);
    expect(foreign.pathname).toBe('/pay/redsys/ok');
    expect(foreign.searchParams.get('t')).toBe(owner.slug);
    // Una cuota o factura normal no es una venta.
    expect(foreign.searchParams.get('c')).toBe('invoice');
    expect(foreign.searchParams.get('r')).toMatch(/^[a-f0-9]{16}$/);
    expect(foreign.searchParams.get('l')).toBeNull();

    // Su subdominio: vuelve ahí (mismo protocolo que la plataforma).
    const subdomain = `${platform.protocol}//${owner.slug}.${platform.host}`;
    const sub = await urlOk({ returnOrigin: subdomain, locale: 'en' });
    expect(sub.origin).toBe(subdomain);
    expect(sub.searchParams.get('l')).toBe('en');
    // El subdominio de otro negocio no.
    const other = await urlOk({
      returnOrigin: `${platform.protocol}//otro-negocio.${platform.host}`,
    });
    expect(other.origin).toBe(platform.origin);

    // Con el subdominio listo y sin origen: el subdominio.
    await admin.tenant.update({
      where: { slug: owner.slug },
      data: { subdomainReadyAt: new Date() },
    });
    const ready = await urlOk({});
    expect(ready.origin).toBe(subdomain);

    // Con dominio propio verificado: su dominio (y el origen pedido si es él).
    const domain = `${owner.slug}.rev2-medicion.example`;
    await admin.tenant.update({
      where: { slug: owner.slug },
      data: { customDomain: domain, customDomainVerifiedAt: new Date() },
    });
    expect((await urlOk({})).origin).toBe(`https://${domain}`);
    expect((await urlOk({ returnOrigin: `https://${domain}` })).origin).toBe(`https://${domain}`);
    expect((await urlOk({ returnOrigin: platform.origin })).origin).toBe(platform.origin);
    // http en un dominio propio no.
    expect((await urlOk({ returnOrigin: `http://${domain}` })).origin).toBe(`https://${domain}`);

    // Primer pago de una contratación (borrador que se emite al cobrarse): `c=booking`.
    const firstId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 50,
    });
    await admin.invoice.update({ where: { id: firstId }, data: { issueOnPayment: true } });
    const first = await request(app.getHttpServer())
      .post(`/portal/me/invoices/${firstId}/redsys-redirect`)
      .set(portal)
      .send({});
    expect(first.status).toBe(200);
    const fp = JSON.parse(Buffer.from(first.body.merchantParameters, 'base64').toString('utf8'));
    expect(new URL(fp.DS_MERCHANT_URLOK as string).searchParams.get('c')).toBe('booking');
  });

  it('doble clic (2 redirects seguidos, sin pagar) reutiliza la MISMA orden pendiente — no crea dos', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-doubleclick');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    const first = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({});
    const second = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({});
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const paramsA = JSON.parse(
      Buffer.from(first.body.merchantParameters, 'base64').toString('utf8'),
    );
    const paramsB = JSON.parse(
      Buffer.from(second.body.merchantParameters, 'base64').toString('utf8'),
    );
    expect(paramsB.DS_MERCHANT_ORDER).toBe(paramsA.DS_MERCHANT_ORDER);

    const orders = await admin.redsysOrder.findMany({ where: { invoiceId } });
    expect(orders).toHaveLength(1);
    expect(orders[0]?.status).toBe('pending');
  });

  it('si lo pendiente cambia, la orden pendiente se sustituye por otra con el importe nuevo', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-replace');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);
    const decode = (mp: string) =>
      JSON.parse(Buffer.from(mp, 'base64').toString('utf8')) as Record<string, string>;

    const first = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({})
      .expect(200);
    // Paga 21 € en efectivo en el local mientras tanto.
    await request(app.getHttpServer())
      .post(`/invoices/${invoiceId}/mark-paid`)
      .set(auth)
      .send({ amount: 21, methodType: 'cash' })
      .expect(200);
    const second = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({})
      .expect(200);
    const a = decode(first.body.merchantParameters);
    const b = decode(second.body.merchantParameters);
    expect(b.DS_MERCHANT_ORDER).not.toBe(a.DS_MERCHANT_ORDER);
    expect(b.DS_MERCHANT_AMOUNT).toBe('10000');
    const old = await admin.redsysOrder.findUniqueOrThrow({
      where: { order: a.DS_MERCHANT_ORDER! },
    });
    expect(old.status).toBe('replaced');

    // Si aun así el inquilino paga la orden antigua, el aviso se procesa.
    const notif = encodeMerchantParameters({
      Ds_Order: a.DS_MERCHANT_ORDER!,
      Ds_Response: '0000',
      Ds_Amount: a.DS_MERCHANT_AMOUNT!,
    });
    await request(app.getHttpServer())
      .post('/webhooks/redsys')
      .send({
        Ds_SignatureVersion: 'HMAC_SHA256_V1',
        Ds_MerchantParameters: notif,
        Ds_Signature: signRequest(notif, a.DS_MERCHANT_ORDER!, TEST_KEY),
      })
      .expect(200);
    expect(
      (await admin.redsysOrder.findUniqueOrThrow({ where: { order: a.DS_MERCHANT_ORDER! } }))
        .status,
    ).toBe('paid');
  });

  it('condición de carrera: N redirects CONCURRENTES para la misma factura generan UNA sola orden pendiente', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-race');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    const attempts = 6;
    const responses = await Promise.all(
      Array.from({ length: attempts }, () =>
        request(app.getHttpServer())
          .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
          .set(auth)
          .send({}),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);

    const orderIds = new Set(
      responses.map((r) => {
        const params = JSON.parse(
          Buffer.from(r.body.merchantParameters, 'base64').toString('utf8'),
        );
        return params.DS_MERCHANT_ORDER as string;
      }),
    );
    // Todos los requests concurrentes deben resolver a la MISMA orden — antes
    // del fix, cada uno habría generado la suya (N filas `pending` distintas).
    expect(orderIds.size).toBe(1);

    const orders = await admin.redsysOrder.findMany({ where: { invoiceId } });
    expect(orders).toHaveLength(1);
  });

  it('un pago Redsys confirmado sobre una factura ya saldada por otra vía no se pierde: 200 + notificación al staff', async () => {
    const owner = await registerVerifiedUser(app, 'redsys-overpaid');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await configureRedsys(app, owner.accessToken);
    const invoiceId = await issuedInvoice(app, owner.accessToken);

    // El cliente abre el pago de Redsys (orden A, queda pending sin confirmar)...
    const redirect = await request(app.getHttpServer())
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(auth)
      .send({});
    const params = JSON.parse(
      Buffer.from(redirect.body.merchantParameters, 'base64').toString('utf8'),
    );
    const order = params.DS_MERCHANT_ORDER as string;

    // ...pero mientras tanto, el staff cobra la factura por OTRA vía (efectivo).
    await request(app.getHttpServer())
      .post(`/invoices/${invoiceId}/mark-paid`)
      .set(auth)
      .send({ amount: 121, methodType: 'cash' })
      .expect(200);

    // Ahora el cliente termina de pagar la vieja pestaña de Redsys → notificación aprobada.
    const notif = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Response: '0000',
      Ds_Amount: '12100',
    });
    const signature = signRequest(notif, order, TEST_KEY);
    const webhook = await request(app.getHttpServer()).post('/webhooks/redsys').send({
      Ds_SignatureVersion: 'HMAC_SHA256_V1',
      Ds_MerchantParameters: notif,
      Ds_Signature: signature,
    });
    // Redsys espera un ACK 200 pase lo que pase (si no, reintenta en bucle).
    expect(webhook.status).toBe(200);

    // La factura sigue pagada (el segundo cobro no se aplicó dos veces)...
    const detail = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(detail.body.status).toBe('paid');

    // ...pero el dinero de más NO se pierde en silencio: queda una notificación
    // accionable para que el staff lo reconcilie manualmente.
    const notifications = await request(app.getHttpServer()).get('/notifications').set(auth);
    expect(notifications.status).toBe(200);
    const found = notifications.body.items.find(
      (n: { type: string; link: string | null }) =>
        n.type === 'redsys.overpayment_needs_review' && n.link === `/invoices/${invoiceId}`,
    );
    expect(found).toBeTruthy();
  });
});
