import { randomBytes } from 'node:crypto';

import request from 'supertest';

import { CryptoService } from '../src/common/crypto/crypto.service';
import { reencryptSecrets } from '../src/common/crypto/reencrypt-secrets';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const IBAN = 'ES9121000418450200051332';

describe('Cambio de clave de cifrado (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let master: CryptoService;
  let next: CryptoService;
  let back: CryptoService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    master = app.get(CryptoService);
    const K2 = randomBytes(32).toString('base64');
    const ring = (env: Record<string, string>) => {
      const all: Record<string, string> = {
        MASTER_ENCRYPTION_KEY: process.env.MASTER_ENCRYPTION_KEY as string,
        ENCRYPTION_KEYS: `e2e:${K2}`,
        ...env,
      };
      return new CryptoService({ get: (key: string) => all[key] } as never);
    };
    next = ring({ ENCRYPTION_ACTIVE_KEY: 'e2e' });
    back = ring({});
  });

  afterAll(async () => {
    // Que nada quede con una clave que las demás suites no tienen.
    await reencryptSecrets(db, back, { apply: true, forPreviousVersion: true });
    await app.close();
    await cleanupTestTenants();
  });

  it('pasa los secretos a la clave nueva, se puede repetir y deshacer', async () => {
    const owner = await registerVerifiedUser(app, 'recifra');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const http = () => request(app.getHttpServer());
    await http()
      .put('/sepa/settings')
      .set(auth)
      .send({
        creditorName: 'Trasteros SL',
        creditorId: 'ES97ZZZB12345678',
        creditorIban: IBAN,
        enabled: true,
      })
      .expect(200);
    const customerId = await createCustomer(app, owner.accessToken);
    await http()
      .post('/sepa/mandates')
      .set(auth)
      .send({ customerId, iban: IBAN, signedOutside: true, signedAt: '2026-01-15' })
      .expect(201);
    await http()
      .post('/settings/webhooks')
      .set(auth)
      .send({ name: 'Hook', url: 'https://example.test/hook', events: ['invoice.paid'] })
      .expect(201);

    const where = { tenantId: owner.tenantId };
    const stored = async () => ({
      creditor: (await db.sepaSettings.findFirstOrThrow({ where })).creditorIbanEncrypted,
      mandate: (await db.sepaMandate.findFirstOrThrow({ where })).ibanEncrypted,
      hook: (await db.webhook.findFirstOrThrow({ where })).secret,
    });
    const before = await stored();
    const iban = () => master.decryptString(before.mandate, owner.tenantId);
    expect(iban()).toBe(IBAN);

    const mine = (column: string, report: Awaited<ReturnType<typeof reencryptSecrets>>) =>
      report.columns.find((c) => c.column === column)!;

    // Solo contar no cambia nada.
    const dry = await reencryptSecrets(db, next, { apply: false });
    expect(mine('sepa_mandates.iban_encrypted', dry).pending).toBeGreaterThan(0);
    expect(await stored()).toEqual(before);
    expect(dry.unknown).toEqual([]);

    const report = await reencryptSecrets(db, next, { apply: true });
    for (const column of [
      'sepa_settings.creditor_iban_encrypted',
      'sepa_mandates.iban_encrypted',
      'webhooks.secret',
    ]) {
      expect(mine(column, report).failed).toEqual([]);
    }
    const moved = await stored();
    for (const value of Object.values(moved)) expect(value.startsWith('v2.e2e.')).toBe(true);
    expect(next.decryptString(moved.mandate, owner.tenantId)).toBe(IBAN);

    const again = await reencryptSecrets(db, next, { apply: true });
    expect(mine('sepa_mandates.iban_encrypted', again).pending).toBe(0);
    expect(await stored()).toEqual(moved);

    await reencryptSecrets(db, back, { apply: true });
    const restored = await stored();
    for (const value of Object.values(restored)) expect(value.split('.')).toHaveLength(3);
    // La app sin variables nuevas (como la versión anterior) vuelve a leerlo.
    expect(master.decryptString(restored.mandate, owner.tenantId)).toBe(IBAN);
    const settings = await http().get('/sepa/settings').set(auth).expect(200);
    expect(settings.body.creditorIbanLast4).toBe('1332');
  });

  it('también el certificado, que va en una columna binaria', async () => {
    const owner = await registerVerifiedUser(app, 'recifra-cert');
    const where = { tenantId: owner.tenantId };
    await db.tenantAeatCredential.create({
      data: {
        ...where,
        certP12Encrypted: Buffer.from(master.encryptString('p12', owner.tenantId), 'utf8'),
        certPasswordEncrypted: master.encryptString('clave', owner.tenantId),
        certCommonName: 'Prueba',
        certNif: 'B12345674',
        certIssuer: 'Prueba',
        certValidFrom: new Date('2026-01-01'),
        certValidTo: new Date('2030-01-01'),
        uploadedById: owner.userId,
      },
    });
    const stored = async () =>
      Buffer.from(
        (await db.tenantAeatCredential.findFirstOrThrow({ where })).certP12Encrypted,
      ).toString('utf8');

    await reencryptSecrets(db, next, { apply: true });
    expect((await stored()).startsWith('v2.e2e.')).toBe(true);
    expect(next.decryptString(await stored(), owner.tenantId)).toBe('p12');
    await reencryptSecrets(db, back, { apply: true });
    expect(master.decryptString(await stored(), owner.tenantId)).toBe('p12');
  });

  it('el secreto de Telegram se cifra y puede volver a quedar en claro', async () => {
    await db.platformTelegramSettings.deleteMany();
    await db.platformTelegramSettings.create({ data: { webhookSecret: 'en-claro' } });
    const secret = async () =>
      (await db.platformTelegramSettings.findFirstOrThrow()).webhookSecret!;

    await reencryptSecrets(db, back, { apply: true });
    expect((await secret()).split('.')).toHaveLength(3);
    // Telegram sigue mandando el que ya tenía registrado.
    await request(app.getHttpServer())
      .post('/webhooks/telegram')
      .set('x-telegram-bot-api-secret-token', 'en-claro')
      .send({ update_id: 1 })
      .expect(200);
    await reencryptSecrets(db, back, { apply: true, forPreviousVersion: true });
    expect(await secret()).toBe('en-claro');
    await db.platformTelegramSettings.deleteMany();
  });
});
