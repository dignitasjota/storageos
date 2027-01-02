import { DataRetentionService } from '../data-retention.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { ConfigService } from '@nestjs/config';

const RETENTION: Record<string, number> = {
  RETENTION_AUDIT_LOGS_DAYS: 730,
  RETENTION_ACCESS_LOGS_DAYS: 180,
  RETENTION_COMMUNICATIONS_DAYS: 180,
  RETENTION_NOTIFICATIONS_DAYS: 90,
  RETENTION_SEPA_PRENOTICE_DAYS: 430,
  RETENTION_WHATSAPP_DAYS: 365,
  RETENTION_WEB_EVENTS_DAYS: 480,
  RETENTION_CONTACT_MESSAGES_DAYS: 730,
  RETENTION_VERIFACTU_SUBMISSIONS_DAYS: 1461,
  RETENTION_SEO_GSC_DETAIL_DAYS: 760,
  RETENTION_AI_USAGE_DAYS: 760,
};

function build() {
  const admin = {
    auditLog: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 3 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
    },
    accessLog: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 5 }),
    },
    communication: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 2 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    notification: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 1 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    platformEmailLog: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 4 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
    },
    whatsappConversation: { deleteMany: jest.fn().mockResolvedValue({ count: 6 }) },
    whatsappMessage: {
      deleteMany: jest.fn().mockResolvedValue({ count: 7 }),
      findMany: jest
        .fn()
        .mockResolvedValueOnce([{ mediaKey: 't/whatsapp/c/m.jpg' }])
        .mockResolvedValue(Array.from({ length: 7 }, (_, i) => ({ id: `${i}` }))),
    },
    webEvent: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 8 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 8 }),
    },
    webVisit: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    webPageDaily: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    platformLead: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    superAdminSession: { deleteMany: jest.fn().mockResolvedValue({ count: 9 }) },
    impersonationLog: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    superAdminAuditLog: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    superAdminNotification: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    gatewaySupportLog: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    webChatConversation: {
      deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    webChatMessage: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 3 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
    },
    promoLandingVisit: { deleteMany: jest.fn().mockResolvedValue({ count: 4 }) },
    $executeRaw: jest.fn().mockResolvedValue(2),
    session: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    waitlistEntry: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    verifactuSubmission: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    seoGscMetric: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 10 }, (_, i) => ({ id: `${i}` }))),
      deleteMany: jest.fn().mockResolvedValue({ count: 10 }),
    },
    aiUsageEvent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    platformAiUsageEvent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    platformContactMessage: {
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const config = {
    get: jest.fn((key: string) => RETENTION[key]),
  } as unknown as ConfigService;
  const files = { deleteObjects: jest.fn().mockResolvedValue(undefined) };
  const service = new DataRetentionService(
    admin as unknown as PrismaAdminService,
    config as never,
    files as never,
  );
  return { service, admin, files };
}

describe('DataRetentionService', () => {
  it('borra de las 4 tablas por su plazo de retención y suma los conteos', async () => {
    const { service, admin, files } = build();
    const before = Date.now();
    const result = await service.runCleanup();

    // Cada tabla se poda por su campo de fecha y su plazo (días → cutoff).
    const auditCutoff = admin.auditLog.findMany.mock.calls[0]![0].where.occurredAt.lt as Date;
    const expectedAudit = before - 730 * 24 * 60 * 60 * 1000;
    expect(Math.abs(auditCutoff.getTime() - expectedAudit)).toBeLessThan(5000);

    // access_logs y audit_logs usan `occurredAt`; communications/notifications `createdAt`.
    expect(admin.accessLog.findMany.mock.calls[0]![0].where.occurredAt.lt).toBeInstanceOf(Date);
    expect(admin.communication.findMany.mock.calls[0]![0].where.createdAt.lt).toBeInstanceOf(Date);
    expect(admin.notification.findMany.mock.calls[0]![0].where.createdAt.lt).toBeInstanceOf(Date);

    // Las notificaciones del super admin se borran a los 180 días.
    const adminNotifCutoff = admin.superAdminNotification.deleteMany.mock.calls[0]![0].where
      .createdAt.lt as Date;
    expect(Math.abs(adminNotifCutoff.getTime() - (before - 180 * 86_400_000))).toBeLessThan(5000);

    // Los registros del agente del gateway, a los 7 días.
    const logsCutoff = admin.gatewaySupportLog.deleteMany.mock.calls[0]![0].where.createdAt
      .lt as Date;
    expect(Math.abs(logsCutoff.getTime() - (before - 7 * 86_400_000))).toBeLessThan(5000);

    // Los preavisos SEPA solo se borran pasado su propio plazo (430 días).
    const commsWhere = admin.communication.findMany.mock.calls[0]![0].where;
    expect(commsWhere.OR[1]).toEqual({
      source: { not: 'customer_email.sepa_prenotification' },
    });
    const prenoticeCutoff = commsWhere.OR[2].createdAt.lt as Date;
    expect(Math.abs(prenoticeCutoff.getTime() - (before - 430 * 86_400_000))).toBeLessThan(5000);

    // Las visitas de la web se guardan 480 días.
    const webCutoff = admin.webEvent.findMany.mock.calls[0]![0].where.createdAt.lt as Date;
    expect(Math.abs(webCutoff.getTime() - (before - 480 * 86_400_000))).toBeLessThan(5000);

    // Los archivos de WhatsApp de los mensajes borrados salen del almacenamiento.
    expect(files.deleteObjects).toHaveBeenCalledWith('uploads', ['t/whatsapp/c/m.jpg']);
    expect(result).toEqual({
      auditLogs: 3,
      accessLogs: 5,
      communications: 2,
      notifications: 1,
      platformEmails: 4,
      whatsappConversations: 6,
      whatsappMessages: 7,
      webEvents: 8,
      webChatConversations: 2,
      webChatMessages: 3,
      promoLandingVisits: 4,
      waitlistEntries: 1,
      contactMessages: 1,
      platformLeads: 2,
      adminSessions: 9,
      impersonationLogs: 1,
      superAdminAuditLogs: 1,
      verifactuSubmissions: 2,
      seoGscDetails: 10,
    });
    // SEO Avanzado: solo los cruces grandes, a los 25 meses.
    const seoWhere = admin.seoGscMetric.findMany.mock.calls[0]![0].where;
    expect(seoWhere.grain).toEqual({ in: ['query_page', 'query_country'] });
    expect(
      Math.abs((seoWhere.date.lt as Date).getTime() - (before - 760 * 86_400_000)),
    ).toBeLessThan(5000);
    // Los envíos a la AEAT se guardan 4 años.
    const vfCutoff = admin.verifactuSubmission.deleteMany.mock.calls[0]![0].where.sentAt.lt as Date;
    expect(Math.abs(vfCutoff.getTime() - (before - 1461 * 86_400_000))).toBeLessThan(5000);
    // Formulario de contacto: 730 días; la IP se quita a los 90.
    const contactCutoff = admin.platformContactMessage.deleteMany.mock.calls[0]![0].where.createdAt
      .lt as Date;
    expect(Math.abs(contactCutoff.getTime() - (before - 730 * 86_400_000))).toBeLessThan(5000);
    expect(admin.platformContactMessage.updateMany.mock.calls[0]![0].data).toEqual({
      ipAddress: null,
    });
    // Chat de la web: los mensajes se borran por su propia fecha (90 días)…
    const chatCutoff = admin.webChatMessage.findMany.mock.calls[0]![0].where.createdAt.lt as Date;
    expect(Math.abs(chatCutoff.getTime() - (before - 90 * 86_400_000))).toBeLessThan(5000);
    // …y los que esperan a una persona sin movimiento en 2 días vuelven al asistente.
    expect(admin.webChatConversation.updateMany.mock.calls[0]![0].data).toEqual({
      mode: 'ai',
      staffUnread: 0,
    });
    // Visitas de las landings: el plazo de las de la web (480 días).
    const promoCutoff = admin.promoLandingVisit.deleteMany.mock.calls[0]![0].where.createdAt
      .lt as Date;
    expect(Math.abs(promoCutoff.getTime() - (before - 480 * 86_400_000))).toBeLessThan(5000);
    expect(admin.$executeRaw).toHaveBeenCalledTimes(2);
  });
});

describe('DataRetentionService.cleanupExpiredFiles', () => {
  it('borra los ficheros de informes caducados y las exportaciones antiguas', async () => {
    const admin = {
      reportRun: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'r1', downloadUrl: 'https://files/storageos-reports/t/aging/r1.pdf' },
          ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const files = {
      keyFromPublicUrl: jest.fn().mockReturnValue('t/aging/r1.pdf'),
      deleteObjects: jest.fn().mockResolvedValue(undefined),
      deleteOlderThan: jest.fn().mockResolvedValue(2),
    };
    const service = new DataRetentionService(
      admin as unknown as PrismaAdminService,
      { get: jest.fn() } as never,
      files as never,
    );
    const result = await service.cleanupExpiredFiles();
    expect(result).toEqual({ reports: 1, exports: 2, accountant: 2 });
    expect(files.deleteObjects).toHaveBeenCalledWith('reports', ['t/aging/r1.pdf']);
    expect(admin.reportRun.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1'] } },
      data: { status: 'expired', downloadUrl: null },
    });
    const filter = files.deleteOlderThan.mock.calls[0]![2] as (k: string) => boolean;
    expect(filter('t/exports/x.xlsx')).toBe(true);
    expect(filter('t/aging/r1.pdf')).toBe(false);
    const accountant = files.deleteOlderThan.mock.calls[1]![2] as (k: string) => boolean;
    expect(accountant('t/accountant/asesoria.xlsx')).toBe(true);
    expect(accountant('t/exports/x.xlsx')).toBe(false);
  });
});

describe('DataRetentionService.cleanupDeletedFacilityImages', () => {
  it('pasada la papelera quita las fotos públicas del local y sus descripciones', async () => {
    const facility = {
      findMany: jest.fn().mockResolvedValue([{ id: 'f1', images: ['t/f1/images/a.jpg'] }]),
      update: jest.fn().mockResolvedValue({}),
    };
    const files = { deleteObjects: jest.fn().mockResolvedValue(undefined) };
    const service = new DataRetentionService(
      { facility } as unknown as PrismaAdminService,
      {} as never,
      files as never,
    );
    const before = Date.now();

    expect(await service.cleanupDeletedFacilityImages()).toBe(1);
    const after = Date.now();

    // 30 días antes del momento de la llamada (entre el antes y el después).
    const limit = facility.findMany.mock.calls[0]![0].where.deletedAt.lt as Date;
    const month = 30 * 24 * 60 * 60 * 1000;
    expect(limit.getTime()).toBeGreaterThanOrEqual(before - month);
    expect(limit.getTime()).toBeLessThanOrEqual(after - month);
    expect(files.deleteObjects).toHaveBeenCalledWith('public', ['t/f1/images/a.jpg']);
    expect(facility.update).toHaveBeenCalledWith({
      where: { id: 'f1' },
      data: { images: [], imageAlts: {} },
    });
  });

  it('borra los eventos de cámara de más de un mes y sus capturas, salvo los de una incidencia', async () => {
    const { service, admin, files } = build();
    const camera = {
      findMany: jest.fn().mockResolvedValue([{ snapshotKey: 't/cameras/e1.jpg' }]),
      deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
    };
    (admin as Record<string, unknown>).cameraEvent = camera;
    const now = new Date('2026-11-11T04:00:00Z');

    expect(await service.cleanupCameraEvents(now)).toBe(3);

    const where = camera.deleteMany.mock.calls[0]![0].where;
    expect(where.incidentId).toBeNull();
    const cutoff = where.OR[0].occurredAt.lt as Date;
    expect(cutoff.toISOString()).toBe('2026-10-12T04:00:00.000Z');
    expect(camera.findMany.mock.calls[0]![0].where.snapshotKey).toEqual({ not: null });
    expect(files.deleteObjects).toHaveBeenCalledWith('uploads', ['t/cameras/e1.jpg']);
  });
});
