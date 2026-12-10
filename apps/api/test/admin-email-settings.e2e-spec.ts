import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BrevoDomainsClient } from '../src/modules/email-domains/brevo-domains.client';
import { EmailDomainsService } from '../src/modules/email-domains/email-domains.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Correo saliente de la plataforma: el super admin elige Brevo o Resend y el
 * respaldo. En test no hay claves de API → el orden efectivo es la variable
 * (smtp/Mailpit), y la prueba se entrega por Mailpit.
 */
describe('Admin: correo saliente (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.DATABASE_ADMIN_URL ??
          'postgresql://storageos:storageos@localhost:5433/storageos?schema=public',
      },
    },
  });

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.platformEmailSettings.deleteMany();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.platformEmailSettings.deleteMany();
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  async function loginAs(role: 'superadmin' | 'support') {
    const admin = await seedSuperAdmin(`email-${role}`);
    if (role === 'support') {
      await db.superAdmin.update({ where: { id: admin.id }, data: { role: 'support' } });
    }
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    return { Authorization: `Bearer ${login.body.accessToken as string}` };
  }

  it('lee, cambia el proveedor y manda una prueba', async () => {
    await request(app.getHttpServer()).get('/admin/email-settings').expect(401);
    const auth = await loginAs('superadmin');

    const initial = await request(app.getHttpServer()).get('/admin/email-settings').set(auth);
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      provider: null,
      fallbackEnabled: true,
      configured: { brevo: false, resend: false },
      effectiveOrder: ['smtp'],
    });

    const upd = await request(app.getHttpServer())
      .put('/admin/email-settings')
      .set(auth)
      .send({ provider: 'resend', fallbackEnabled: false });
    expect(upd.status).toBe(200);
    expect(upd.body.provider).toBe('resend');
    expect(upd.body.fallbackEnabled).toBe(false);
    // Sin RESEND_API_KEY no se puede usar: sigue la variable.
    expect(upd.body.effectiveOrder).toEqual(['smtp']);

    await request(app.getHttpServer())
      .put('/admin/email-settings')
      .set(auth)
      .send({ provider: 'mailchimp', fallbackEnabled: true })
      .expect(400);

    const to = `email-test-${Date.now()}@e2e.local`;
    const test = await request(app.getHttpServer())
      .post('/admin/email-settings/test')
      .set(auth)
      .send({ to });
    expect(test.status).toBe(200);
    expect(test.body.provider).toBe('smtp');
    expect(test.body.viaFallback).toBe(false);
    expect(test.body.from).toMatch(/@/);
    await waitForEmail(to, { subjectIncludes: 'Prueba de correo' });
  });

  it('lista los dominios de Brevo que ya no usa ningún tenant y permite borrarlos', async () => {
    const auth = await loginAs('superadmin');
    const owner = await registerVerifiedUser(app, 'brevounused');
    await setTenantPlan(owner.slug, 'pro');
    const tAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const stamp = Date.now().toString(36);
    const oldDomain = `viejo-${stamp}.es`;
    const newDomain = `nuevo-${stamp}.es`;

    // El tenant da de alta un dominio y luego lo cambia por otro: el viejo
    // sigue en Brevo (la app nunca lo borra) y ya no lo usa nadie.
    for (const domain of [oldDomain, newDomain]) {
      await request(app.getHttpServer())
        .put('/settings/tenant/email-domain')
        .set(tAuth)
        .send({ domain })
        .expect(200);
    }

    // Estado del dominio del remitente de la plataforma en cada proveedor.
    const platform = await request(app.getHttpServer())
      .get('/admin/email-settings/platform-domain')
      .set(auth)
      .expect(200);
    const first = (platform.body as { domain: string; brevo: string; resend: string }[])[0]!;
    expect(first.domain).toMatch(/\./);
    expect(first.brevo).toBe('authenticated'); // stub de Brevo en test
    expect(first.resend).toBe('no_key');

    const list = await request(app.getHttpServer())
      .get('/admin/email-settings/brevo-domains/unused')
      .set(auth)
      .expect(200);
    const names = (list.body as { domain: string }[]).map((d) => d.domain);
    expect(names).toContain(oldDomain);
    expect(names).not.toContain(newDomain);

    // Uno en uso no se puede borrar.
    const inUse = await request(app.getHttpServer())
      .delete(`/admin/email-settings/brevo-domains/${newDomain}`)
      .set(auth);
    expect(inUse.status).toBe(409);
    expect(inUse.body.code).toBe('email_domain_in_use');

    await request(app.getHttpServer())
      .delete(`/admin/email-settings/brevo-domains/${oldDomain}`)
      .set(auth)
      .expect(204);
    const after = await request(app.getHttpServer())
      .get('/admin/email-settings/brevo-domains/unused')
      .set(auth);
    expect((after.body as { domain: string }[]).map((d) => d.domain)).not.toContain(oldDomain);

    await request(app.getHttpServer())
      .delete('/admin/email-settings/brevo-domains/no%20valido')
      .set(auth)
      .expect(400);
  });

  it('remitentes por tipo: herencia y aplicados a un correo real de la plataforma', async () => {
    const auth = await loginAs('superadmin');
    try {
      const saved = await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({
          default: { name: 'Equipo TrasterOS · {tipo}', replyTo: 'soporte@trasteros-e2e.local' },
          account: { email: 'cuentas@trasteros-e2e.local' },
          subscription: { email: 'bienvenida@trasteros-e2e.local' },
          billing: { email: 'facturacion@trasteros-e2e.local', replyTo: '' },
          tipoLabels: { password_reset: 'Recuperar acceso', welcome: '' },
        })
        .expect(200);
      expect(saved.body.effective.account).toEqual({
        name: 'Equipo TrasterOS · {tipo}',
        email: 'cuentas@trasteros-e2e.local',
        replyTo: 'soporte@trasteros-e2e.local',
      });
      expect(saved.body.kinds.password_reset).toMatchObject({
        tipo: 'Recuperar acceso',
        isDefault: false,
        fromName: 'Equipo TrasterOS · Recuperar acceso',
      });
      expect(saved.body.kinds.welcome).toMatchObject({
        fromName: 'Equipo TrasterOS',
        fromEmail: 'bienvenida@trasteros-e2e.local',
      });
      expect(saved.body.kinds.saas_invoice).toMatchObject({
        tipo: 'Factura',
        isDefault: true,
        fromEmail: 'facturacion@trasteros-e2e.local',
      });
      expect(saved.body.effective.billing.replyTo).toBe('soporte@trasteros-e2e.local');
      expect(saved.body.categories.admin_messages).toEqual({
        name: null,
        email: null,
        replyTo: null,
      });

      // Dominios a comprobar: uno por dirección distinta.
      const domains = await request(app.getHttpServer())
        .get('/admin/email-settings/platform-domain')
        .set(auth)
        .expect(200);
      expect((domains.body as { domain: string }[]).map((d) => d.domain)).toContain(
        'trasteros-e2e.local',
      );

      // Un correo de tipo «cuenta» sale con su remitente y respuesta.
      const owner = await registerVerifiedUser(app, 'senders');
      await request(app.getHttpServer())
        .post('/auth/password/forgot')
        .send({ tenantSlug: owner.slug, email: owner.email })
        .expect(204);
      const mail = await waitForEmail(owner.email, { subjectIncludes: 'Restablece' });
      expect(mail.From.Address).toBe('cuentas@trasteros-e2e.local');
      expect(mail.From.Name).toBe('Equipo TrasterOS · Recuperar acceso');
      expect(mail.ReplyTo?.[0]?.Address).toBe('soporte@trasteros-e2e.local');

      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: { email: 'no es un email' } })
        .expect(400);
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: {}, tipoLabels: { no_existe: 'x' } })
        .expect(400);
    } finally {
      const reset = Object.fromEntries(
        [
          'verify_email',
          'password_reset',
          'invitation',
          'welcome',
          'trial_ending',
          'saas_invoice',
          'payment_pending',
          'admin_message',
          'staff_notice',
          'monthly_report',
        ].map((k) => [k, null]),
      );
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: {}, tipoLabels: reset });
    }
  }, 90_000);

  it('pide confirmación antes de guardar un remitente de un dominio sin autenticar', async () => {
    const auth = await loginAs('superadmin');
    // En el Brevo simulado, un dominio `fail…` nunca se autentica.
    const body = { default: { email: 'hola@fail-remitente.es' } };
    try {
      const rejected = await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send(body)
        .expect(409);
      expect(rejected.body.code).toBe('sender_domain_unauthenticated');

      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ ...body, confirmUnauthenticated: true })
        .expect(200);
      // Ya guardada, cambiar otra cosa no vuelve a preguntar.
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: { ...body.default, name: 'Equipo' } })
        .expect(200);
    } finally {
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: {} });
    }
  });

  it('un dominio que usa un remitente no sale como «sin uso» ni se puede borrar', async () => {
    const auth = await loginAs('superadmin');
    const owner = await registerVerifiedUser(app, 'senderdomain');
    await setTenantPlan(owner.slug, 'pro');
    const tAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const stamp = Date.now().toString(36);
    const senderDomain = `remitente-${stamp}.es`;
    for (const domain of [senderDomain, `otro-${stamp}.es`]) {
      await request(app.getHttpServer())
        .put('/settings/tenant/email-domain')
        .set(tAuth)
        .send({ domain })
        .expect(200);
    }
    const unused = async () => {
      const res = await request(app.getHttpServer())
        .get('/admin/email-settings/brevo-domains/unused')
        .set(auth)
        .expect(200);
      return (res.body as { domain: string }[]).map((d) => d.domain);
    };
    expect(await unused()).toContain(senderDomain);
    try {
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: {}, billing: { email: `facturas@${senderDomain}` } })
        .expect(200);
      expect(await unused()).not.toContain(senderDomain);
      const del = await request(app.getHttpServer())
        .delete(`/admin/email-settings/brevo-domains/${senderDomain}`)
        .set(auth)
        .expect(400);
      expect(del.body.code).toBe('domain_not_allowed');
    } finally {
      await request(app.getHttpServer())
        .put('/admin/email-settings/senders')
        .set(auth)
        .send({ default: {} });
    }
  });

  it('un dominio borrado en Brevo deja de estar verificado y se recupera al guardarlo', async () => {
    const owner = await registerVerifiedUser(app, 'gonedomain');
    await setTenantPlan(owner.slug, 'pro');
    const tAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const domain = `gone-${Date.now().toString(36)}.es`;
    const put = () =>
      request(app.getHttpServer())
        .put('/settings/tenant/email-domain')
        .set(tAuth)
        .send({ domain })
        .expect(200);
    await put();
    await request(app.getHttpServer())
      .post('/settings/tenant/email-domain/verify')
      .set(tAuth)
      .expect(200);
    const status = async () =>
      (await db.tenantEmailDomain.findUniqueOrThrow({ where: { domain } })).status;
    expect(await status()).toBe('verified');

    await app.get(BrevoDomainsClient).deleteDomain(domain);
    await app.get(EmailDomainsService).recheckAll();
    expect(await status()).toBe('failed');

    await put();
    await app.get(EmailDomainsService).recheckAll();
    expect(await status()).toBe('verified');
  });

  it('«por el respaldo» cuenta solo los correos marcados, y los ajustes son un registro', async () => {
    const auth = await loginAs('superadmin');
    const usage = async () =>
      (await request(app.getHttpServer()).get('/admin/email-settings/usage').set(auth).expect(200))
        .body as { viaFallback: number };
    const before = (await usage()).viaFallback;
    const base = { recipient: `fb-${Date.now()}@e2e.local`, subject: 'x', status: 'sent' };
    // Otro proveedor que el principal (p. ej. un dominio propio en Brevo) no es respaldo.
    await db.platformEmailLog.create({ data: { ...base, provider: 'brevo' } });
    await db.platformEmailLog.create({ data: { ...base, provider: 'resend', viaFallback: true } });
    expect((await usage()).viaFallback).toBe(before + 1);
    await db.platformEmailLog.deleteMany({ where: { recipient: base.recipient } });

    await db.platformEmailSettings.deleteMany();
    await db.platformEmailSettings.create({ data: {} });
    await expect(db.platformEmailSettings.create({ data: {} })).rejects.toThrow();
  });

  it('el rol support puede ver pero no cambiar ni probar', async () => {
    const auth = await loginAs('support');
    await request(app.getHttpServer()).get('/admin/email-settings').set(auth).expect(200);
    await request(app.getHttpServer())
      .put('/admin/email-settings')
      .set(auth)
      .send({ provider: 'brevo', fallbackEnabled: true })
      .expect(403);
    await request(app.getHttpServer())
      .post('/admin/email-settings/test')
      .set(auth)
      .send({ to: 'x@e2e.local' })
      .expect(403);
    await request(app.getHttpServer())
      .get('/admin/email-settings/brevo-domains/unused')
      .set(auth)
      .expect(200);
    await request(app.getHttpServer())
      .delete('/admin/email-settings/brevo-domains/cualquiera.es')
      .set(auth)
      .expect(403);
    await request(app.getHttpServer()).get('/admin/email-settings/senders').set(auth).expect(200);
    await request(app.getHttpServer())
      .put('/admin/email-settings/senders')
      .set(auth)
      .send({ default: {} })
      .expect(403);
  });
});
