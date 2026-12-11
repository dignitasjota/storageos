import { redactPersonalData } from '../../../common/admin-audit-anonymize';
import { sanitizeAuditValue } from '../../../common/audit-sanitize';
import { ANONYMOUS_FAILURES_PER_HOUR, SuperAdminAuditService } from '../super-admin-audit.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';

const ADMIN_ID = '01999999-0000-7000-8000-000000000001';

function fakeDb(create: jest.Mock) {
  const notify = jest.fn().mockResolvedValue({});
  const db = {
    superAdmin: { findUnique: jest.fn().mockResolvedValue({ fullName: 'Ana', email: 'a@x.es' }) },
    superAdminAuditLog: { create },
    superAdminNotification: { create: notify },
  } as unknown as PrismaAdminService;
  return { service: new SuperAdminAuditService(db), notify };
}

describe('SuperAdminAuditService', () => {
  it('si el detalle no se puede guardar, anota la acción sin él y avisa', async () => {
    const create = jest.fn().mockRejectedValueOnce(new Error('jsonb')).mockResolvedValue({});
    const { service, notify } = fakeDb(create);

    await expect(
      service.record({ superAdminId: ADMIN_ID, action: 'admin.tenant.suspended', changes: {} }),
    ).resolves.toBe(true);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0].data).toMatchObject({
      action: 'admin.tenant.suspended',
      superAdminId: ADMIN_ID,
      changes: { error: 'no se pudo guardar el detalle' },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].data.type).toBe('system.attention');
  });

  it('si no se puede guardar nada, no lanza al anotar pero sí en las lecturas sensibles', async () => {
    const create = jest.fn().mockRejectedValue(new Error('sin base de datos'));
    const { service, notify } = fakeDb(create);

    await expect(service.record({ action: 'admin.tenant.suspended' })).resolves.toBe(false);
    await expect(
      service.recordRequired({ action: 'admin.tenant.sepa_mandate_evidence_viewed' }),
    ).rejects.toMatchObject({ response: { code: 'audit_unavailable' } });
    // Un aviso, no uno por cada fallo.
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('una IP o un identificador que la base de datos no acepta no pierden la entrada', async () => {
    const create = jest.fn().mockResolvedValue({});
    const { service } = fakeDb(create);

    await service.record({
      action: 'admin.queue.paused',
      targetId: 'webhooks',
      ipAddress: 'unknown',
      changes: { reason: 'a\u0000b' },
    });

    expect(create.mock.calls[0]![0].data).toMatchObject({
      targetId: null,
      ipAddress: null,
      changes: { reason: 'ab', invalid: { targetId: 'webhooks', ipAddress: 'unknown' } },
    });
  });

  it('alguien sin sesión no puede llenar el registro de entradas fallidas', async () => {
    const create = jest.fn().mockResolvedValue({});
    const { service } = fakeDb(create);

    for (let i = 0; i < ANONYMOUS_FAILURES_PER_HOUR + 10; i += 1) {
      await service.record({ action: 'admin.login.failed', ipAddress: '203.0.113.7' });
    }
    expect(create).toHaveBeenCalledTimes(ANONYMOUS_FAILURES_PER_HOUR);
    // Las de una cuenta que existe se anotan siempre.
    await service.record({
      action: 'admin.login.failed',
      superAdminId: ADMIN_ID,
      ipAddress: '203.0.113.7',
    });
    expect(create).toHaveBeenCalledTimes(ANONYMOUS_FAILURES_PER_HOUR + 1);
  });
});

describe('limpieza del registro', () => {
  it('quita lo que jsonb rechaza, en claves, valores y listas', () => {
    expect(sanitizeAuditValue({ 'a\u0000': ['b\u0000', { c: 'd\udc00' }], n: 1 })).toEqual({
      a: ['b', { c: 'd�' }],
      n: 1,
    });
  });

  it('al anonimizar se van los datos personales y se queda lo demás', () => {
    expect(
      redactPersonalData({
        from: 'a@x.es',
        reason: 'Lo pide Marta',
        previousOwners: ['b@x.es'],
        values: { contactName: 'Marta', days: 14 },
        previousBillingMode: 'sepa',
        recipients: 3,
      }),
    ).toEqual({
      from: '(anonimizado)',
      reason: '(anonimizado)',
      previousOwners: ['(anonimizado)'],
      values: { contactName: '(anonimizado)', days: 14 },
      previousBillingMode: 'sepa',
      recipients: 3,
    });
  });
});
