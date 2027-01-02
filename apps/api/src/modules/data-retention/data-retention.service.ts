import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FACILITY_RESTORE_DAYS,
  SEO_GSC_SHORT_RETENTION_GRAINS,
  VIDEO_SURVEILLANCE_RETENTION_DAYS,
} from '@storageos/shared';

import { attachmentKeysOf } from '../../common/message-attachments';
import { afterId, sweep, sweepPages } from '../../common/sweep';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { DIGEST_DONE_PREFIX } from '../product-updates/digest-done-prefix';

import type { Env } from '../../config/env.schema';

/**
 * Retención de datos: borra filas antiguas de las tablas de crecimiento
 * ilimitado (audit_logs, access_logs, communications, notifications) para no
 * llenar el disco del VPS ni degradar inserts/backups. Cross-tenant vía
 * `PrismaAdminService` (bypass RLS) — es mantenimiento global por antigüedad, no
 * una operación de tenant. Los plazos son configurables por env; el de
 * audit_logs es conservador (24 meses) por su valor de compliance.
 *
 * NO incluye tablas con obligación fiscal (invoices, payments) ni las que ya
 * tienen su propio cleanup (security_events 90d, webhook_deliveries, stripe_events).
 */
/** Origen de los preavisos SEPA en `communications`. */
const SEPA_PRENOTICE_SOURCE = 'customer_email.sepa_prenotification';
/** Las exportaciones de datos del tenant se borran a los 2 días (el enlace dura 1 h). */
const EXPORT_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
/** `<tenant>/accountant/…`: el Excel enviado a la asesoría vive lo que su enlace (60 días) y uno más. */
const ACCOUNTANT_REPORT_RETENTION_MS = 61 * 24 * 60 * 60 * 1000;

/** Días que se conserva una invitación no aceptada tras caducar o revocarse. */
const STALE_INVITATION_DAYS = 90;

/** Días que se guardan las conversaciones del chat de la web. */
/** Una reserva de hace más de esto ya no evita nada. */
const CRON_RUNS_DAYS = 120;
/** Órdenes a las controladoras de puertas: historial para soporte. */
const ACCESS_ORDERS_DAYS = 90;
/** Registros del agente del gateway pedidos desde el panel (GATEWAY_SUPPORT_LOGS_DAYS). */
const GATEWAY_SUPPORT_LOGS_RETENTION_DAYS = 7;
const WEB_CHAT_RETENTION_DAYS = 90;
/** Notificaciones del panel del super admin (decisión del dueño, 2026-12-05). */
const SUPER_ADMIN_NOTIFICATIONS_RETENTION_DAYS = 180;
/** Historial de los avisos al super admin y la memoria de lo ya avisado. */
const ALERT_HISTORY_RETENTION_DAYS = 180;
/** Tipos de `security_alert_states` que se identifican por un email o una IP. */
const SECURITY_ALERT_STATE_KINDS = ['email', 'ip', 'reuse'];

/** Días que se guarda la IP de quien escribe por el formulario de contacto. */
const CONTACT_IP_DAYS = 90;
/** Un chat esperando a una persona sin movimiento en este tiempo vuelve al asistente. */
const STALE_HANDOFF_DAYS = 2;

/** Horas que se espera a que un adjunto subido llegue a enviarse. */
const ORPHAN_ATTACHMENT_HOURS = 24;

/** Días que se guardan los datos de quien empezó una reserva online y no la firmó. */
export const ABANDONED_BOOKING_DAYS = 30;
const ANONYMIZED = '*** ANONIMIZADO ***';
/** Filas por borrado en las tablas grandes. */
export const DELETE_BATCH = 5000;

@Injectable()
export class DataRetentionService {
  private readonly logger = new Logger(DataRetentionService.name);
  /** Tablas que no se han podido limpiar en la pasada en curso. */
  private failed: string[] = [];

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
    private readonly files: FilesService,
  ) {}

  /**
   * Ficheros de informes y exportaciones de datos ya caducados: el enlace de
   * descarga dura poco (informes 7 días, exportaciones 1 h), pero el fichero se
   * quedaba en MinIO para siempre — y una exportación lleva datos personales de
   * todos los inquilinos del tenant.
   */
  /**
   * Adjuntos subidos y nunca enviados (se cerró la conversación con el mensaje a
   * medias): pasado un día nadie los va a usar y solo ocupan espacio.
   */
  async cleanupOrphanAttachments(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ORPHAN_ATTACHMENT_HOURS * 3_600_000);
    const tenants = await this.admin.tenant.findMany({ select: { id: true } });
    let removed = 0;
    for (const { id: tenantId } of tenants) {
      // Justificantes de gastos subidos (o leídos con la IA) y no guardados.
      const receipts = await this.files.listOlderThan('uploads', `${tenantId}/expenses/`, before);
      for (let i = 0; i < receipts.length; i += 500) {
        const batch = receipts.slice(i, i + 500);
        const used = await this.admin.expense.findMany({
          where: { tenantId, receiptKey: { in: batch } },
          select: { receiptKey: true },
        });
        const usedKeys = new Set(used.map((r) => r.receiptKey));
        const orphans = batch.filter((k) => !usedKeys.has(k));
        await this.files.deleteObjects('uploads', orphans);
        removed += orphans.length;
      }
      const keys = [
        ...(await this.files.listOlderThan('uploads', `${tenantId}/chat/`, before)),
        ...(await this.files.listOlderThan('uploads', `${tenantId}/support/`, before)),
      ];
      if (keys.length === 0) continue;
      // Los que van de segundos en un mensaje no se pueden buscar por columna.
      const [chatExtras, ticketExtras] = await Promise.all([
        this.admin.customerMessage.findMany({
          where: { tenantId, NOT: { extraAttachments: { equals: [] } } },
          select: { attachmentKey: true, extraAttachments: true },
        }),
        this.admin.supportTicketMessage.findMany({
          where: { ticket: { tenantId }, NOT: { extraAttachments: { equals: [] } } },
          select: { attachmentKey: true, extraAttachments: true },
        }),
      ]);
      const extras = new Set([...chatExtras, ...ticketExtras].flatMap(attachmentKeysOf));
      for (let i = 0; i < keys.length; i += 500) {
        const batch = keys.slice(i, i + 500);
        const [chat, tickets] = await Promise.all([
          this.admin.customerMessage.findMany({
            where: { tenantId, attachmentKey: { in: batch } },
            select: { attachmentKey: true },
          }),
          this.admin.supportTicketMessage.findMany({
            where: { ticket: { tenantId }, attachmentKey: { in: batch } },
            select: { attachmentKey: true },
          }),
        ]);
        const used = new Set([...chat, ...tickets].map((r) => r.attachmentKey));
        const orphans = batch.filter((k) => !used.has(k) && !extras.has(k));
        await this.files.deleteObjects('uploads', orphans);
        removed += orphans.length;
      }
    }
    return removed;
  }

  /**
   * Adjuntos del correo directo del super admin a un tenant
   * (`<tenant>/platform-messages/…`) que se subieron y nunca se enviaron (se
   * cerró el diálogo o el envío falló): pasado un día, fuera.
   */
  async cleanupOrphanPlatformMessageFiles(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ORPHAN_ATTACHMENT_HOURS * 3_600_000);
    const tenants = await this.admin.tenant.findMany({ select: { id: true } });
    let removed = 0;
    for (const { id: tenantId } of tenants) {
      const keys = await this.files.listOlderThan(
        'uploads',
        `${tenantId}/platform-messages/`,
        before,
      );
      if (keys.length === 0) continue;
      const messages = await this.admin.tenantPlatformMessage.findMany({
        where: { tenantId, NOT: { attachments: { equals: [] } } },
        select: { attachments: true },
      });
      const used = new Set(
        messages.flatMap((m) =>
          Array.isArray(m.attachments)
            ? (m.attachments as { key?: unknown }[])
                .map((f) => (typeof f?.key === 'string' ? f.key : null))
                .filter((k): k is string => !!k)
            : [],
        ),
      );
      const orphans = keys.filter((k) => !used.has(k));
      await this.files.deleteObjects('uploads', orphans);
      removed += orphans.length;
    }
    if (removed > 0) {
      this.logger.log(`[retention] adjuntos del correo directo sin enviar borrados: ${removed}`);
    }
    return removed;
  }

  async cleanupExpiredFiles(): Promise<{ reports: number; exports: number; accountant: number }> {
    const now = new Date();
    let reports = 0;
    await sweepPages(
      {
        logger: this.logger,
        task: 'informes caducados',
        page: (after, take) =>
          this.admin.reportRun.findMany({
            where: { ...afterId(after), expiresAt: { lt: now }, downloadUrl: { not: null } },
            select: { id: true, downloadUrl: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (expired) => {
        const keys = expired
          .map((r) => this.files.keyFromPublicUrl('reports', r.downloadUrl!))
          .filter((k): k is string => !!k);
        await this.files.deleteObjects('reports', keys);
        await this.admin.reportRun.updateMany({
          where: { id: { in: expired.map((r) => r.id) } },
          data: { status: 'expired', downloadUrl: null },
        });
        reports += expired.length;
      },
    );
    // `<tenant>/exports/…`: se conservan 2 días por si hay que repetir la descarga.
    const exports = await this.files.deleteOlderThan(
      'reports',
      new Date(now.getTime() - EXPORT_RETENTION_MS),
      (key) => key.split('/')[1] === 'exports',
    );
    const accountant = await this.files.deleteOlderThan(
      'reports',
      new Date(now.getTime() - ACCOUNTANT_REPORT_RETENTION_MS),
      (key) => key.split('/')[1] === 'accountant',
    );
    if (reports + exports + accountant > 0) {
      this.logger.log(
        `data-retention: ficheros caducados borrados (informes=${reports}, exportaciones=${exports}, asesoría=${accountant})`,
      );
    }
    return { reports, exports, accountant };
  }

  /**
   * Las fotos de un local son públicas: pasado el plazo de la papelera, ya no se
   * puede restaurar y no hay por qué seguir sirviéndolas.
   */
  async cleanupDeletedFacilityImages(): Promise<number> {
    let cleaned = 0;

    await sweep(
      {
        logger: this.logger,
        task: 'fotos de locales borrados',
        page: (after, take) =>
          this.admin.facility.findMany({
            where: {
              ...afterId(after),
              deletedAt: { lt: new Date(Date.now() - FACILITY_RESTORE_DAYS * 24 * 60 * 60 * 1000) },
              NOT: { images: { isEmpty: true } },
            },
            select: { id: true, images: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (facility) => {
        await this.files.deleteObjects('public', facility.images);
        await this.admin.facility.update({
          where: { id: facility.id },
          data: { images: [], imageAlts: {} },
        });
        cleaned += 1;
      },
    );
    return cleaned;
  }

  /**
   * Videovigilancia: los eventos de cámara y sus capturas se borran al mes
   * de captarse (art. 22.3 de la LOPDGDD), salvo los vinculados a una
   * incidencia, que se conservan para acreditar lo ocurrido.
   */
  async cleanupCameraEvents(now = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - VIDEO_SURVEILLANCE_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const where = {
      incidentId: null,
      OR: [{ occurredAt: { lt: cutoff } }, { createdAt: { lt: cutoff } }],
    };
    const snapshots = await this.admin.cameraEvent.findMany({
      where: { ...where, snapshotKey: { not: null } },
      select: { snapshotKey: true },
    });
    const { count } = await this.admin.cameraEvent.deleteMany({ where });
    await this.files.deleteObjects(
      'uploads',
      snapshots.map((e) => e.snapshotKey).filter((k): k is string => !!k),
    );
    if (count > 0) this.logger.log(`data-retention: borrados ${count} eventos de cámara`);
    return count;
  }

  /**
   * Avisos al super admin: el historial y lo que recuerda de lo ya avisado. Lo
   * que lleva emails atacados o IP no se guarda más que los eventos de
   * seguridad de los que sale.
   */
  async cleanupAlertHistory(now = new Date()): Promise<number> {
    const before = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const securityDays = this.config.get('RETENTION_SECURITY_EVENTS_DAYS', { infer: true });
    const [securityLogs, logs, securityStates, states] = await Promise.all([
      this.admin.platformAlertLog.deleteMany({
        where: { kind: 'security', createdAt: { lt: before(securityDays) } },
      }),
      this.admin.platformAlertLog.deleteMany({
        where: { createdAt: { lt: before(ALERT_HISTORY_RETENTION_DAYS) } },
      }),
      this.admin.securityAlertState.deleteMany({
        where: {
          kind: { in: SECURITY_ALERT_STATE_KINDS },
          lastSentAt: { lt: before(securityDays) },
        },
      }),
      this.admin.securityAlertState.deleteMany({
        where: { lastSentAt: { lt: before(ALERT_HISTORY_RETENTION_DAYS) } },
      }),
    ]);
    // La foto con la que se compara el aviso siguiente.
    await this.admin.platformAlertSnapshot.deleteMany({
      where: { day: { lt: before(ALERT_HISTORY_RETENTION_DAYS) } },
    });
    const total = securityLogs.count + logs.count + securityStates.count + states.count;
    if (total > 0) this.logger.log(`data-retention: borrados ${total} registros de avisos`);
    return total;
  }

  /** Un borrado con su propio control: si falla se anota y se sigue. */
  private async step(name: string, run: () => PromiseLike<{ count: number }>) {
    try {
      return await run();
    } catch (err) {
      this.failed.push(name);
      this.logger.error(`data-retention (${name}): ${err instanceof Error ? err.message : err}`);
      return { count: 0 };
    }
  }

  /** Borra por lotes: una tabla grande no se bloquea de una sola vez. */
  private async inBatches<W>(
    model: {
      findMany(args: {
        where: W;
        select: { id: true };
        take: number;
      }): PromiseLike<{ id: string }[]>;
      deleteMany(args: { where: { id: { in: string[] } } }): PromiseLike<{ count: number }>;
    },
    where: W,
  ): Promise<{ count: number }> {
    let count = 0;
    for (;;) {
      const rows = await model.findMany({ where, select: { id: true }, take: DELETE_BATCH });
      if (rows.length === 0) return { count };
      const res = await model.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      count += res.count;
      if (rows.length < DELETE_BATCH || res.count === 0) return { count };
    }
  }

  /** Borra las filas más antiguas que el plazo de retención de cada tabla. */
  /**
   * Reservas online que nunca se firmaron (el trastero se liberó a las 72 h):
   * a los 30 días se anonimiza la ficha del inquilino (nombre, DNI, teléfono,
   * dirección…) y se retira el borrador del contrato. Solo si es todo lo que
   * hay de esa persona: ningún contrato firmado, ninguna factura ni cobro. El
   * contacto sigue en Leads para el seguimiento comercial.
   */
  async anonymizeAbandonedBookings(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - ABANDONED_BOOKING_DAYS * 24 * 60 * 60 * 1000);
    let done = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'reservas sin firmar',
        page: (after, take) =>
          this.admin.customer.findMany({
            where: {
              ...afterId(after),
              deletedAt: null,
              isTest: false,
              createdAt: { lt: cutoff },
              contracts: {
                some: {},
                every: {
                  signedAt: null,
                  status: 'cancelled',
                  firstPaymentDeadline: { not: null },
                  updatedAt: { lt: cutoff },
                },
              },
              invoices: { none: {} },
              payments: { none: {} },
            },
            select: { id: true, tenantId: true, companyName: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (c) => {
        try {
          await this.admin.$transaction([
            this.admin.customer.update({
              where: { id: c.id },
              data: {
                firstName: ANONYMIZED,
                lastName: '',
                companyName: c.companyName ? ANONYMIZED : null,
                email: null,
                phone: null,
                address: null,
                city: null,
                postalCode: null,
                documentNumber: null,
                billToName: null,
                billToTaxId: null,
                billToAddress: null,
                billToPostalCode: null,
                billToCity: null,
                billToCountry: null,
                emergencyContactName: null,
                emergencyContactPhone: null,
                billingEmail: null,
                notes: null,
                tags: [],
                portalAccessEnabled: false,
                portalPasswordHash: null,
                portalSessionVersion: { increment: 1 },
                referralCode: null,
                deletedAt: now,
              },
            }),
            this.admin.contract.updateMany({
              where: { tenantId: c.tenantId, customerId: c.id, signedAt: null },
              data: { deletedAt: now, signingTokenHash: null, signingTokenEncrypted: null },
            }),
          ]);
          done += 1;
        } catch (err) {
          this.logger.warn(
            `[retention] no se pudo anonimizar la reserva abandonada del inquilino ${c.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      },
    );
    if (done > 0) this.logger.log(`[retention] ${done} reservas sin firmar anonimizadas`);
    return done;
  }

  /**
   * Notificaciones del super admin de más de 180 días: llevan nombres de
   * contactos y negocios, y los avisos que se repiten se deduplican con ventanas
   * de 30 días como mucho (sus lecturas se borran en cascada).
   */
  /** Detalle del uso de IA (una fila por consulta y por llamada al modelo). */
  private async cleanupAiUsage(cutoff: (days: number) => Date): Promise<void> {
    const before = cutoff(this.config.get('RETENTION_AI_USAGE_DAYS', { infer: true }));
    const [tenants, platform] = await Promise.all([
      this.admin.aiUsageEvent.deleteMany({ where: { createdAt: { lt: before } } }),
      this.admin.platformAiUsageEvent.deleteMany({ where: { createdAt: { lt: before } } }),
    ]);
    if (tenants.count + platform.count > 0) {
      this.logger.log(
        `data-retention: borradas ${tenants.count + platform.count} filas de uso de IA`,
      );
    }
  }

  private async cleanupSuperAdminNotifications(cutoff: (days: number) => Date): Promise<void> {
    const { count } = await this.admin.superAdminNotification.deleteMany({
      where: { createdAt: { lt: cutoff(SUPER_ADMIN_NOTIFICATIONS_RETENTION_DAYS) } },
    });
    if (count > 0) {
      this.logger.log(`data-retention: borradas ${count} notificaciones del super admin`);
    }
  }

  /**
   * GA4 por el servidor (Measurement Protocol): los envíos se guardan 90 días
   * (para ver qué se mandó y poder contar una devolución) y el identificador de GA4 de una reserva o un alta
   * solo hace falta hasta su primer pago o su verificación (90 días de sobra:
   * el plazo para pagar es de 30 como mucho y las altas sin verificar se borran
   * a los 30).
   */
  private async cleanupGa4Measurement(cutoff: (days: number) => Date): Promise<void> {
    try {
      const [events, contracts, tenants] = await Promise.all([
        this.admin.ga4MeasurementEvent.deleteMany({ where: { createdAt: { lt: cutoff(90) } } }),
        this.admin.contract.updateMany({
          where: { ga4ClientId: { not: null }, createdAt: { lt: cutoff(90) } },
          data: { ga4ClientId: null, ga4SessionId: null },
        }),
        this.admin.tenant.updateMany({
          where: { signupGa4ClientId: { not: null }, createdAt: { lt: cutoff(90) } },
          data: { signupGa4ClientId: null, signupGa4SessionId: null },
        }),
      ]);
      if (events.count + contracts.count + tenants.count > 0) {
        this.logger.log(
          `data-retention: GA4 ${events.count} envíos borrados; identificador quitado de ` +
            `${contracts.count} contratos y ${tenants.count} altas`,
        );
      }
    } catch (err) {
      this.logger.warn(`data-retention: GA4: ${String(err)}`);
    }
  }

  /**
   * La última orden de cada código se conserva siempre: dice qué hay en la controladora.
   */
  private async cleanupAccessOrders(before: Date): Promise<void> {
    await this.admin.$executeRaw`
      DELETE FROM access_orders o
      WHERE o.created_at < ${before}
        AND (o.kind NOT IN ('put', 'remove') OR EXISTS (
          SELECT 1 FROM access_orders n
          WHERE n.controller_id = o.controller_id AND n.ref = o.ref
            AND n.sent_at IS NOT NULL AND n.created_at > o.created_at
        ))`;
  }

  /** Los registros del agente que pide el soporte: 7 días y fuera. */
  private async cleanupGatewaySupportLogs(before: Date): Promise<void> {
    try {
      await this.admin.gatewaySupportLog.deleteMany({ where: { createdAt: { lt: before } } });
    } catch (err) {
      this.logger.warn(`data-retention: registros del gateway: ${String(err)}`);
    }
  }

  /**
   * Reservas de las tareas programadas (unas 150 filas al día). Las marcas de
   * «resumen de novedades ya enviado» se consultan por mes: se conservan.
   */
  private async cleanupCronRuns(before: Date): Promise<void> {
    try {
      await this.admin.cronRun.deleteMany({
        where: { runOn: { lt: before }, NOT: { name: { startsWith: DIGEST_DONE_PREFIX } } },
      });
    } catch (err) {
      this.logger.warn(`data-retention: reservas de tareas: ${String(err)}`);
    }
  }

  /** Historial de las automatizaciones; lo que sigue programado se conserva. */
  private async cleanupAutomationRuns(before: Date): Promise<void> {
    try {
      await this.admin.automationRun.deleteMany({
        where: {
          startedAt: { lt: before },
          OR: [{ scheduledFor: null }, { scheduledFor: { lt: new Date() } }],
        },
      });
    } catch (err) {
      this.logger.warn(`data-retention: ejecuciones de automatizaciones: ${String(err)}`);
    }
  }

  async runCleanup(): Promise<{
    auditLogs: number;
    accessLogs: number;
    communications: number;
    notifications: number;
    platformEmails: number;
    whatsappConversations: number;
    whatsappMessages: number;
    webEvents: number;
    webChatConversations: number;
    webChatMessages: number;
    promoLandingVisits: number;
    waitlistEntries: number;
    adminSessions: number;
    impersonationLogs: number;
    superAdminAuditLogs: number;
    verifactuSubmissions: number;
    seoGscDetails: number;
  }> {
    this.failed = [];
    const now = Date.now();
    const cutoff = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000);

    const auditDays = this.config.get('RETENTION_AUDIT_LOGS_DAYS', { infer: true });
    const accessDays = this.config.get('RETENTION_ACCESS_LOGS_DAYS', { infer: true });
    const commsDays = this.config.get('RETENTION_COMMUNICATIONS_DAYS', { infer: true });
    const notifDays = this.config.get('RETENTION_NOTIFICATIONS_DAYS', { infer: true });
    const whatsappDays = this.config.get('RETENTION_WHATSAPP_DAYS', { infer: true });
    const webEventsDays = this.config.get('RETENTION_WEB_EVENTS_DAYS', { infer: true });
    const waitlistDays = this.config.get('RETENTION_WAITLIST_DAYS', { infer: true });
    const contactDays = this.config.get('RETENTION_CONTACT_MESSAGES_DAYS', { infer: true });
    const adminSessionDays = this.config.get('RETENTION_ADMIN_SESSIONS_DAYS', { infer: true });
    const impersonationDays = this.config.get('RETENTION_IMPERSONATION_LOGS_DAYS', { infer: true });
    const adminAuditDays = this.config.get('RETENTION_SUPER_ADMIN_AUDIT_DAYS', { infer: true });
    const verifactuDays = this.config.get('RETENTION_VERIFACTU_SUBMISSIONS_DAYS', { infer: true });
    const seoDetailDays = this.config.get('RETENTION_SEO_GSC_DETAIL_DAYS', { infer: true });
    const prenoticeDays = Math.max(
      this.config.get('RETENTION_SEPA_PRENOTICE_DAYS', { infer: true }),
      commsDays,
    );

    // Archivos de los mensajes de WhatsApp que se van a borrar.
    const whatsappCutoff = cutoff(whatsappDays);
    const expiredMedia = await this.admin.whatsappMessage.findMany({
      where: {
        mediaKey: { not: null },
        OR: [
          { createdAt: { lt: whatsappCutoff } },
          { conversation: { lastMessageAt: { lt: whatsappCutoff } } },
        ],
      },
      select: { mediaKey: true },
    });

    // Uno detrás de otro (el pool es pequeño) y cada uno con su control: el
    // fallo de una tabla no deja las demás sin limpiar.
    const auditLogs = await this.step('auditLogs', () =>
      this.inBatches(this.admin.auditLog, { occurredAt: { lt: cutoff(auditDays) } }),
    );
    const accessLogs = await this.step('accessLogs', () =>
      this.inBatches(this.admin.accessLog, { occurredAt: { lt: cutoff(accessDays) } }),
    );
    // Los preavisos SEPA se conservan más (prueba ante una devolución).
    const communications = await this.step('communications', () =>
      this.inBatches(this.admin.communication, {
        createdAt: { lt: cutoff(commsDays) },
        OR: [
          { source: null },
          { source: { not: SEPA_PRENOTICE_SOURCE } },
          { createdAt: { lt: cutoff(prenoticeDays) } },
        ],
      }),
    );
    const notifications = await this.step('notifications', () =>
      this.inBatches(this.admin.notification, { createdAt: { lt: cutoff(notifDays) } }),
    );
    // Historial de correos de la plataforma: mismo plazo que Comunicaciones.
    const platformEmails = await this.step('platformEmails', () =>
      this.inBatches(this.admin.platformEmailLog, { createdAt: { lt: cutoff(commsDays) } }),
    );
    // WhatsApp: conversaciones sin movimiento y mensajes pasado el plazo.
    const whatsappConversations = await this.step('whatsappConversations', () =>
      this.admin.whatsappConversation.deleteMany({
        where: { lastMessageAt: { lt: cutoff(whatsappDays) } },
      }),
    );
    const whatsappMessages = await this.step('whatsappMessages', () =>
      this.inBatches(this.admin.whatsappMessage, { createdAt: { lt: cutoff(whatsappDays) } }),
    );
    // Analítica propia de la web de los tenants (eventos y lo ya sumado).
    const webEvents = await this.step('webEvents', () =>
      this.inBatches(this.admin.webEvent, { createdAt: { lt: cutoff(webEventsDays) } }),
    );
    const webVisits = await this.step('webVisits', () =>
      this.admin.webVisit.deleteMany({ where: { day: { lt: cutoff(webEventsDays) } } }),
    );
    const webPageDaily = await this.step('webPageDaily', () =>
      this.admin.webPageDaily.deleteMany({ where: { day: { lt: cutoff(webEventsDays) } } }),
    );
    // Chat con IA de la web: conversaciones sin movimiento en 90 días (con sus
    // mensajes) y, en las que siguen vivas, los mensajes de hace más de 90 días.
    const webChatConversations = await this.step('webChatConversations', () =>
      this.admin.webChatConversation.deleteMany({
        where: { lastMessageAt: { lt: cutoff(WEB_CHAT_RETENTION_DAYS) } },
      }),
    );
    const webChatMessages = await this.step('webChatMessages', () =>
      this.inBatches(this.admin.webChatMessage, {
        createdAt: { lt: cutoff(WEB_CHAT_RETENTION_DAYS) },
      }),
    );
    // Visitas de las landings de promoción: mismo plazo que las de la web.
    const promoLandingVisits = await this.step('promoLandingVisits', () =>
      this.admin.promoLandingVisit.deleteMany({
        where: { createdAt: { lt: cutoff(webEventsDays) } },
      }),
    );
    // Lista de espera: contactos sin ficha cuya entrada ya está cerrada.
    const waitlistEntries = await this.step('waitlistEntries', () =>
      this.admin.waitlistEntry.deleteMany({
        where: {
          customerId: null,
          status: { in: ['converted', 'cancelled', 'expired'] },
          updatedAt: { lt: cutoff(waitlistDays) },
        },
      }),
    );
    // Formulario de contacto de trasteros.pro: datos de visitantes.
    const contactMessages = await this.step('contactMessages', () =>
      this.admin.platformContactMessage.deleteMany({
        where: { createdAt: { lt: cutoff(contactDays) } },
      }),
    );
    // Leads del panel admin que no llegaron a tener cuenta y llevan el mismo
    // plazo sin cambios ni actividad (con su actividad y seguimientos).
    const platformLeads = await this.step('platformLeads', () =>
      this.admin.platformLead.deleteMany({
        where: {
          tenantId: null,
          updatedAt: { lt: cutoff(contactDays) },
          activities: { none: { occurredAt: { gte: cutoff(contactDays) } } },
        },
      }),
    );
    // Sesiones del panel admin ya caducadas (cada refresco crea una fila).
    const adminSessions = await this.step('adminSessions', () =>
      this.admin.superAdminSession.deleteMany({
        where: { expiresAt: { lt: cutoff(adminSessionDays) } },
      }),
    );
    const impersonationLogs = await this.step('impersonationLogs', () =>
      this.admin.impersonationLog.deleteMany({
        where: { createdAt: { lt: cutoff(impersonationDays) } },
      }),
    );
    const superAdminAuditLogs = await this.step('superAdminAuditLogs', () =>
      this.admin.superAdminAuditLog.deleteMany({
        where: { occurredAt: { lt: cutoff(adminAuditDays) } },
      }),
    );
    // Envíos a la AEAT: el CSV de cada factura sigue en la factura.
    const verifactuSubmissions = await this.step('verifactuSubmissions', () =>
      this.admin.verifactuSubmission.deleteMany({
        where: { sentAt: { lt: cutoff(verifactuDays) } },
      }),
    );
    // SEO Avanzado: los cruces grandes de Search Console, 25 meses (los
    // totales y el resto de cruces no caducan).
    const seoGscDetails = await this.step('seoGscDetails', () =>
      this.inBatches(this.admin.seoGscMetric, {
        grain: { in: SEO_GSC_SHORT_RETENTION_GRAINS },
        date: { lt: cutoff(seoDetailDays) },
      }),
    );
    // La IP del visitante solo hace falta los primeros días (abusos).
    await this.admin.platformContactMessage.updateMany({
      where: { ipAddress: { not: null }, createdAt: { lt: cutoff(CONTACT_IP_DAYS) } },
      data: { ipAddress: null },
    });
    // Lo mismo en los contactos de los negocios (web, widget, chat): fuera la IP y el navegador.
    const leadIps = await this.admin.$executeRaw`
      UPDATE "leads"
         SET "metadata" = "metadata" - 'ipAddress' - 'userAgent'
       WHERE "created_at" < ${cutoff(CONTACT_IP_DAYS)}
         AND jsonb_typeof("metadata") = 'object'
         AND ("metadata" ? 'ipAddress' OR "metadata" ? 'userAgent')`;
    // Chats que esperan a una persona sin movimiento en dos días: vuelven al
    // asistente (no se quedan para siempre en «Esperan a una persona»).
    const staleHandoffs = await this.admin.webChatConversation.updateMany({
      where: { mode: 'human', lastMessageAt: { lt: cutoff(STALE_HANDOFF_DAYS) } },
      data: { mode: 'ai', staffUnread: 0 },
    });
    if (leadIps > 0 || staleHandoffs.count > 0) {
      this.logger.log(
        `data-retention: IP quitada de ${leadIps} contactos; ${staleHandoffs.count} chats vuelven al asistente`,
      );
    }

    // Sesiones del equipo caducadas hace más de un mes: ya no sirven ni para
    // detectar que se reutiliza una.
    await this.step('sessions', () =>
      this.admin.session.deleteMany({ where: { expiresAt: { lt: cutoff(30) } } }),
    );

    await this.files.deleteObjects('uploads', expiredMedia.map((m) => m.mediaKey!).filter(Boolean));
    await this.cleanupGa4Measurement(cutoff);
    await this.cleanupSuperAdminNotifications(cutoff);
    await this.cleanupAiUsage(cutoff);
    await this.cleanupCronRuns(cutoff(CRON_RUNS_DAYS));
    await this.cleanupAutomationRuns(cutoff(commsDays));
    await this.cleanupAccessOrders(cutoff(ACCESS_ORDERS_DAYS));
    await this.cleanupGatewaySupportLogs(cutoff(GATEWAY_SUPPORT_LOGS_RETENTION_DAYS));

    const result = {
      auditLogs: auditLogs.count,
      accessLogs: accessLogs.count,
      communications: communications.count,
      notifications: notifications.count,
      platformEmails: platformEmails.count,
      whatsappConversations: whatsappConversations.count,
      whatsappMessages: whatsappMessages.count,
      webEvents: webEvents.count + webVisits.count + webPageDaily.count,
      webChatConversations: webChatConversations.count,
      webChatMessages: webChatMessages.count,
      promoLandingVisits: promoLandingVisits.count,
      waitlistEntries: waitlistEntries.count,
      contactMessages: contactMessages.count,
      platformLeads: platformLeads.count,
      adminSessions: adminSessions.count,
      impersonationLogs: impersonationLogs.count,
      superAdminAuditLogs: superAdminAuditLogs.count,
      verifactuSubmissions: verifactuSubmissions.count,
      seoGscDetails: seoGscDetails.count,
    };
    const total =
      result.auditLogs +
      result.accessLogs +
      result.communications +
      result.notifications +
      result.platformEmails +
      result.whatsappConversations +
      result.whatsappMessages +
      result.webEvents +
      result.webChatConversations +
      result.webChatMessages +
      result.promoLandingVisits +
      result.waitlistEntries +
      result.contactMessages +
      result.platformLeads +
      result.adminSessions +
      result.impersonationLogs +
      result.superAdminAuditLogs +
      result.verifactuSubmissions +
      result.seoGscDetails;
    if (total > 0) {
      this.logger.log(
        `data-retention: borradas ${total} filas ` +
          `(audit=${result.auditLogs}, access=${result.accessLogs}, ` +
          `comms=${result.communications}, notif=${result.notifications}, ` +
          `platform_emails=${result.platformEmails}, ` +
          `whatsapp=${result.whatsappConversations}/${result.whatsappMessages}, ` +
          `web_events=${result.webEvents}, web_chat=${result.webChatConversations}/${result.webChatMessages}, ` +
          `landings=${result.promoLandingVisits}, lista_espera=${result.waitlistEntries}, contacto=${result.contactMessages}, ` +
          `admin_sessions=${result.adminSessions}, impersonations=${result.impersonationLogs}, ` +
          `admin_audit=${result.superAdminAuditLogs}, verifactu=${result.verifactuSubmissions}, ` +
          `seo=${result.seoGscDetails})`,
      );
    }
    // Que conste como tarea fallida (y avise), después de limpiar todo lo demás.
    if (this.failed.length > 0) {
      this.logger.error(`data-retention: no se pudo limpiar: ${this.failed.join(', ')}`);
    }
    return result;
  }

  /**
   * Invitaciones que no se aceptaron (caducadas o revocadas) hace más de
   * 90 días: ya no sirven y solo ensucian la lista del equipo.
   */
  async cleanupStaleInvitations(): Promise<number> {
    const cutoff = new Date(Date.now() - STALE_INVITATION_DAYS * 24 * 60 * 60 * 1000);
    const res = await this.admin.invitation.deleteMany({
      where: {
        acceptedAt: null,
        OR: [{ revokedAt: { lt: cutoff } }, { revokedAt: null, expiresAt: { lt: cutoff } }],
      },
    });
    if (res.count > 0)
      this.logger.log(`data-retention: ${res.count} invitaciones antiguas borradas`);
    return res.count;
  }
}
