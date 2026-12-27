import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';

import { PlatformRedsysWebhookController } from '../../modules/billing-saas/platform-redsys/platform-redsys.controller';
import { CameraIngestController } from '../../modules/cameras/camera-ingest.controller';
import { EmailEventsController } from '../../modules/email-events/email-events.controller';
import { WhatsAppInboundController } from '../../modules/inbound-messages/whatsapp-inbound.controller';
import { GoCardlessWebhookController } from '../../modules/payments/gocardless/gocardless-webhook.controller';
import { RedsysWebhookController } from '../../modules/payments/redsys/redsys-webhook.controller';
import { StripeConnectWebhookController } from '../../modules/payments/stripe-connect/stripe-connect-webhook.controller';
import { StripeWebhookController } from '../../modules/payments/stripe-webhook.controller';
import { TelegramWebhookController } from '../../modules/telegram/telegram.controllers';
import { WEBHOOK_LIMIT_PER_MINUTE } from '../decorators/throttle-presets';

import type { INestApplication } from '@nestjs/common';

const SRC = join(__dirname, '../..');

/**
 * Cómo se protege cada controlador bajo `webhooks/`. Uno nuevo tiene que
 * apuntarse aquí: ninguno puede quedar sin límite.
 */
const EXPECTED: Record<string, string> = {
  'modules/billing-saas/platform-redsys/platform-redsys.controller.ts': '@ThrottleWebhook()',
  'modules/cameras/camera-ingest.controller.ts': '@ThrottleCameraIngest()',
  'modules/email-events/email-events.controller.ts': '@ThrottleWebhook()',
  // Los fallos se cuentan en `inboundEmailBodyParser`; los demás, límite general.
  'modules/inbound-messages/email-inbound.controller.ts': '',
  'modules/inbound-messages/whatsapp-inbound.controller.ts': '@ThrottleWebhook()',
  'modules/payments/gocardless/gocardless-webhook.controller.ts': '@ThrottleWebhook()',
  'modules/payments/redsys/redsys-webhook.controller.ts': '@ThrottleWebhook()',
  'modules/payments/stripe-connect/stripe-connect-webhook.controller.ts': '@ThrottleWebhook()',
  'modules/payments/stripe-webhook.controller.ts': '@ThrottleWebhook()',
  'modules/telegram/telegram.controllers.ts': '@ThrottleWebhook()',
};

function controllers(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return controllers(path);
    return /\.controllers?\.ts$/.test(e.name) ? [path] : [];
  });
}

describe('límite de peticiones de los webhooks', () => {
  it('todo controlador de webhooks tiene su límite y ninguno se lo salta', () => {
    const found = controllers(SRC)
      .filter((f) => /@Controller\([^)]*['"]webhooks[/'"]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(found.sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const file of found) {
      const source = readFileSync(join(SRC, file), 'utf8');
      expect({ file, skips: source.includes('@SkipThrottle(') }).toEqual({ file, skips: false });
      expect({ file, limited: source.includes(EXPECTED[file]!) }).toEqual({ file, limited: true });
    }
  });

  describe('con el límite general de 60 activo', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 60 }])],
        controllers: [
          CameraIngestController,
          EmailEventsController,
          GoCardlessWebhookController,
          PlatformRedsysWebhookController,
          RedsysWebhookController,
          StripeConnectWebhookController,
          StripeWebhookController,
          TelegramWebhookController,
          WhatsAppInboundController,
        ],
        providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
      })
        // Lo que responda el controlador da igual: se mira solo si se corta.
        .useMocker((token) => (token === ConfigService ? { get: () => '' } : {}))
        .compile();
      app = moduleRef.createNestApplication({ logger: false });
      await app.listen(0, '127.0.0.1');
    });

    afterAll(() => app.close());

    it.each([
      '/webhooks/cameras/events',
      '/webhooks/email-events/brevo',
      '/webhooks/gocardless/tenant',
      '/webhooks/redsys/platform',
      '/webhooks/redsys',
      '/webhooks/stripe-connect',
      '/webhooks/stripe',
      '/webhooks/telegram',
      '/webhooks/whatsapp',
    ])('%s admite 100 avisos en un minuto', async (path) => {
      const statuses = new Set<number>();
      for (let i = 0; i < 100; i++) {
        statuses.add((await request(app.getHttpServer()).post(path).send({})).status);
      }
      expect(statuses.has(429)).toBe(false);
    });

    it('sigue habiendo un tope', async () => {
      let last = 0;
      for (let i = 100; i <= WEBHOOK_LIMIT_PER_MINUTE; i++) {
        last = (await request(app.getHttpServer()).post('/webhooks/redsys').send({})).status;
      }
      expect(last).toBe(429);
    });
  });
});
