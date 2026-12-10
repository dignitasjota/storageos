import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { EmailWatchService } from '../src/modules/admin/email-watch.service';
import { EmailService } from '../src/modules/email/email.service';
import { PlatformEmailSettingsService } from '../src/modules/email/platform-email-settings.service';
import { RoutingEmailProvider } from '../src/modules/email/providers/routing.provider';
import { SenderDomainStatusService } from '../src/modules/email/sender-domain-status.service';
import { BrevoDomainsClient } from '../src/modules/email-domains/brevo-domains.client';
import { EmailEventsService } from '../src/modules/email-events/email-events.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { SendEmailArgs } from '../src/modules/email/providers/email-provider';
import type { DeliveryEvent } from '../src/modules/email-events/email-events.parse';
import type { INestApplication } from '@nestjs/common';

/** Ids de mensaje propios de esta ejecución (el historial no se vacía). */
const RUN = Date.now();

const REJECTED =
  'Rechazado por el proveedor: Sending has been rejected because the sender you used is not valid';

/**
 * Correo saliente: prueba con seguimiento, reenvío por el otro proveedor tras un
 * rechazo y vigilancia con un aviso por problema. Sin red: en las pruebas no hay
 * claves y se simulan los proveedores.
 */
describe('Correo saliente: prueba, reenvío y vigilancia (e2e)', () => {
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
    await db.securityAlertState.deleteMany({ where: { kind: 'email_watch' } });
    app = await createTestApp();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await db.platformEmailSettings.deleteMany();
    await db.securityAlertState.deleteMany({ where: { kind: 'email_watch' } });
    await db.superAdminNotification.deleteMany({ where: { type: 'email.watch' } });
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  const get = <T>(type: new (...args: never[]) => T): T => app.get<T>(type, { strict: false });

  /** Hace como que hay clave de Brevo y de Resend, sin salir a la red. */
  function bothProviders(): SendEmailArgs[] {
    const sent: SendEmailArgs[] = [];
    jest.spyOn(get(PlatformEmailSettingsService), 'isConfigured').mockReturnValue(true);
    jest.spyOn(get(SenderDomainStatusService), 'cached').mockResolvedValue({
      brevo: 'authenticated',
      resend: 'authenticated',
      brevoRecords: [],
    });
    jest.spyOn(get(RoutingEmailProvider), 'send').mockImplementation(async (args) => {
      sent.push(args);
      return {
        providerMessageId: `msg-${Date.now()}-${sent.length}`,
        provider: args.forceProvider ?? 'brevo',
      };
    });
    return sent;
  }

  const rejection = (
    messageId: string,
    provider: 'brevo' | 'resend',
    outcome: DeliveryEvent['outcome'] = 'failed',
    reason: string = REJECTED,
  ): DeliveryEvent => ({
    provider,
    messageId,
    outcome,
    recipient: null,
    reason,
    suppressReason: null,
    occurredAt: new Date(),
  });

  it('manda la prueba con el remitente elegido y sigue su entrega', async () => {
    const admin = await seedSuperAdmin('email-outbound');
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    const auth = { Authorization: `Bearer ${login.body.accessToken as string}` };

    const noKey = await request(app.getHttpServer())
      .post('/admin/email-settings/test')
      .set(auth)
      .send({ to: 'prueba@e2e.local', provider: 'resend' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('email_provider_not_configured');

    const res = await request(app.getHttpServer())
      .post('/admin/email-settings/test')
      .set(auth)
      .send({ to: 'prueba@e2e.local', sender: 'billing' });
    expect(res.status).toBe(200);
    expect(res.body.logId).toEqual(expect.any(String));

    const url = `/admin/email-settings/test/${res.body.logId as string}`;
    const pending = await request(app.getHttpServer()).get(url).set(auth);
    expect(pending.body).toMatchObject({ status: 'sent', deliveredAt: null });

    await db.platformEmailLog.update({
      where: { id: res.body.logId as string },
      data: { providerMessageId: `prueba-${RUN}` },
    });
    await get(EmailEventsService).apply([
      { ...rejection(`prueba-${RUN}`, 'brevo', 'delivered'), reason: null },
    ]);
    const done = await request(app.getHttpServer()).get(url).set(auth);
    expect(done.body.status).toBe('delivered');
    await request(app.getHttpServer()).get(url).expect(401);
  });

  it('reenvía una sola vez por el otro proveedor un correo de la plataforma rechazado', async () => {
    const sent = bothProviders();
    const mail = get(EmailService);
    const events = get(EmailEventsService);
    const to = `reenvio-${Date.now()}@e2e.local`;
    const first = await mail.sendRendered({
      to,
      kind: 'welcome',
      aboutTenantId: null,
      subject: 'Bienvenida',
      html: '<p>Hola</p>',
      text: 'Hola',
    });

    // Un rebote del destinatario no se reenvía.
    await events.apply([rejection(first.providerMessageId!, 'brevo', 'bounced', 'Rebote')]);
    expect(sent).toHaveLength(1);

    await events.apply([rejection(first.providerMessageId!, 'brevo')]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ to, forceProvider: 'resend', subject: 'Bienvenida' });
    const rows = await db.platformEmailLog.findMany({
      where: { recipient: to },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows[1]!.resendOfId).toBe(rows[0]!.id);
    expect(rows.every((r) => r.autoRetriedAt)).toBe(true);

    // Ni el aviso repetido ni el fallo del reenvío vuelven a enviar nada.
    await events.apply([rejection(first.providerMessageId!, 'brevo')]);
    await events.apply([rejection(rows[1]!.providerMessageId!, 'resend')]);
    expect(sent).toHaveLength(2);
  });

  it('un correo de acceso a la cuenta no se guarda, así que no se reenvía', async () => {
    const sent = bothProviders();
    const res = await get(EmailService).sendRendered({
      to: `cuenta-${Date.now()}@e2e.local`,
      kind: 'password_reset',
      aboutTenantId: null,
      subject: 'Contraseña',
      html: '<p>enlace</p>',
      text: 'enlace',
    });
    await get(EmailEventsService).apply([rejection(res.providerMessageId!, 'brevo')]);
    expect(sent).toHaveLength(1);
  });

  it('el correo a un inquilino vuelve a salir por el otro proveedor', async () => {
    const owner = await registerVerifiedUser(app, 'emailretry');
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const comm = await db.communication.create({
      data: {
        tenantId: tenant.id,
        recipient: 'inquilino@e2e.local',
        subject: 'Tu factura',
        bodyText: 'Hola',
        status: 'sent',
        provider: 'brevo',
        providerMessageId: `comm-${RUN}`,
        sentAt: new Date(),
      },
    });
    const sent = bothProviders();

    await get(EmailEventsService).apply([rejection(`comm-${RUN}`, 'brevo')]);
    let row = await db.communication.findUniqueOrThrow({ where: { id: comm.id } });
    for (let i = 0; i < 50 && row.status !== 'sent'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      row = await db.communication.findUniqueOrThrow({ where: { id: comm.id } });
    }
    expect(row).toMatchObject({ status: 'sent', provider: 'resend', retryProvider: 'resend' });
    expect(row.autoRetriedAt).not.toBeNull();
    expect(sent.filter((s) => s.to === 'inquilino@e2e.local')).toHaveLength(1);

    // Si el segundo proveedor también lo rechaza, queda fallido y se avisa.
    await get(EmailEventsService).apply([rejection(row.providerMessageId!, 'resend')]);
    row = await db.communication.findUniqueOrThrow({ where: { id: comm.id } });
    expect(row.status).toBe('failed');
    expect(sent.filter((s) => s.to === 'inquilino@e2e.local')).toHaveLength(1);
    const notice = await db.notification.findFirst({
      where: { tenantId: tenant.id, type: 'communication.undelivered' },
    });
    expect(notice).not.toBeNull();
  });

  it('avisa una vez de cada problema y vuelve a avisar si reaparece', async () => {
    jest
      .spyOn(get(PlatformEmailSettingsService), 'isConfigured')
      .mockImplementation((p) => p === 'brevo');
    jest.spyOn(get(SenderDomainStatusService), 'check').mockResolvedValue({
      brevo: 'authenticated',
      resend: 'no_key',
      brevoRecords: [],
    });
    // En el prototipo: el cliente lo registran dos módulos.
    const account = jest
      .spyOn(BrevoDomainsClient.prototype, 'account')
      .mockResolvedValue({ credits: 10, plan: 'free' });
    const watch = get(EmailWatchService);

    const first = await watch.check();
    expect(first.problems).toEqual([expect.stringContaining('quedan 10 envíos')]);
    expect((await watch.check()).problems).toEqual([]);

    account.mockResolvedValue({ credits: 300, plan: 'free' });
    expect((await watch.check()).problems).toEqual([]);
    account.mockResolvedValue({ credits: 3, plan: 'free' });
    expect((await watch.check()).problems).toHaveLength(1);

    expect(await db.superAdminNotification.count({ where: { type: 'email.watch' } })).toBe(2);
  });

  it('sin claves de proveedor no vigila nada', async () => {
    expect((await get(EmailWatchService).check()).problems).toEqual([]);
  });
});
