import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { WorkerModule } from '../src/worker.module';

/**
 * Los eventos no cruzan procesos: un oyente que solo está en el API no se entera
 * de lo que pasa en el worker (un cobro resuelto, una factura anulada).
 */
const API_SRC = join(__dirname, '../../api/src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

/** Solo escuchan cosas que ocurren en el API (peticiones y webhooks). */
const API_ONLY = [
  // Sus eventos solo salen de peticiones al panel, la web o el alta, o de tareas del API.
  'AccountNoticesService',
  'ChatAlertsService',
  'PlatformLeadsWatchService',
  'PlatformLegalNoticeService',
  'TenantLifecycleEmailsService',
];

const DOUBLED = [
  'AiScheduledService',
  'BlogImagesCleanupService',
  'CatalogPriceChangesCron',
  'CollectionsExtrasService',
  'CronMonitorService',
  'CustomerMessagesReminderCron',
  'ExtraUnitsCron',
  'HelpImagesCleanupService',
  'LeadAutomationsCron',
  'LeadRetentionCron',
  'LeadUnattendedCron',
  'MarketingRenewalsCron',
  'NoticeDigestService',
  'PaymentPlansService',
  'PlatformDunningCron',
  'PlatformInvoicesRepairCron',
  'PlatformRedsysCron',
  'PlatformRenewalNoticeCron',
  'PlatformSepaAutoCron',
  'ProductUpdateImagesCleanupService',
  'SaasCancelRequestCron',
  'SuperAdminPushCron',
];

describe('Reparto entre API y worker', () => {
  it('están todos los del API, salvo las excepciones justificadas', async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      DATABASE_ADMIN_URL: 'postgresql://admin:pass@localhost:5432/db',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      JWT_2FA_PENDING_SECRET: 'b'.repeat(32),
      MASTER_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
      MINIO_ACCESS_KEY: 'minio',
      MINIO_SECRET_KEY: 'minio12345',
      LOG_PRETTY: 'false',
    });
    const context = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    const loaded = new Set<string>();
    for (const module of context.get(ModulesContainer, { strict: false }).values()) {
      for (const provider of module.providers.values()) {
        if (provider.metatype) loaded.add(provider.metatype.name);
      }
    }
    await context.close();

    // Tareas que se disparan en los dos procesos: el módulo las registra sin el
    // flag. Cada una tiene reclamo diario o reserva por fila; una nueva tiene que
    // llevar el flag o anotarse aquí después de comprobarlo.
    const sources = files(API_SRC).map((f) => readFileSync(f, 'utf8'));
    const gated = sources
      .flatMap((s) => [...s.matchAll(/WORKERS_ENABLED_IN_API\s*\?\s*\[([^\]]*)\]/g)])
      .map((m) => m[1])
      .join(' ');
    const doubled = sources
      .filter((s) => /^\s+@Cron\(/m.test(s))
      .map((s) => /export class (\w+)/.exec(s)?.[1] ?? '?')
      .filter((n) => loaded.has(n) && !new RegExp(`\\b${n}\\b`).test(gated))
      .sort();
    expect(doubled).toEqual(DOUBLED);

    const listeners = files(API_SRC)
      .map((f) => readFileSync(f, 'utf8'))
      .filter((source) => /^\s+@OnEvent\(/m.test(source))
      .map((source) => /export class (\w+)/.exec(source)?.[1] ?? '?');
    expect(listeners.filter((n) => !loaded.has(n) && !API_ONLY.includes(n))).toEqual([]);
  });
});
