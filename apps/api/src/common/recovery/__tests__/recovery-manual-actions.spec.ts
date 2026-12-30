import { ServiceUnavailableException } from '@nestjs/common';

import { AdminCommsService } from '../../../modules/admin/admin-comms.service';
import { AdminTenantResetService } from '../../../modules/admin/admin-tenant-reset.service';
import { AdminTenantsService } from '../../../modules/admin/admin-tenants.service';
import { TenantLifecycleEmailsService } from '../../../modules/admin/tenant-lifecycle-emails.service';
import { PlatformDunningService } from '../../../modules/billing-saas/platform-dunning.service';
import { CommunicationsService } from '../../../modules/communications/communications.service';
import { CustomerMergeService } from '../../../modules/customers/customer-merge.service';
import { RgpdService } from '../../../modules/rgpd/rgpd.service';

type Ctor = { prototype: object };
const CASES: [string, Ctor, string][] = [
  ['vaciado', AdminTenantResetService, 'reset'],
  ['anonimizar negocio', AdminTenantsService, 'anonymize'],
  ['anonimizar inquilino', RgpdService, 'anonymizeCustomer'],
  ['fusionar', CustomerMergeService, 'merge'],
  ['correo a negocio', AdminCommsService, 'emailTenant'],
  ['retención', AdminCommsService, 'launchRetentionPlaybook'],
  ['ciclo de vida', TenantLifecycleEmailsService, 'run'],
  ['impagos', PlatformDunningService, 'run'],
  ['recordatorio', PlatformDunningService, 'remindNow'],
  ['reintentar', CommunicationsService, 'retry'],
];

describe('recuperación: acciones manuales bloqueadas antes de tocar nada', () => {
  const before = process.env.RECOVERY_WORKER_MODE;
  beforeAll(() => {
    process.env.RECOVERY_WORKER_MODE = 'true';
  });
  afterAll(() => {
    if (before === undefined) delete process.env.RECOVERY_WORKER_MODE;
    else process.env.RECOVERY_WORKER_MODE = before;
  });

  it.each(CASES)('%s responde 503', async (_name, service, method) => {
    // Sin dependencias: si la guarda no fuera lo primero, fallaría con otro error.
    const fn = (service.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>)[
      method
    ]!;
    await expect(fn.call({}, {}, {}, {})).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
