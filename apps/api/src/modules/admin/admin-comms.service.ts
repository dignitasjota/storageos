import { randomBytes, randomUUID } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  type AnnouncementSegment,
  fillAdminMessageVariables,
  MESSAGE_ATTACHMENT_MAX_BYTES,
  type PlatformEmailKind,
  renderAdminEmail,
  replyAddressOf,
  retentionPlaybookEmail,
  type RetentionPlaybookReason,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { todayInTimezone } from '../../common/format';
import {
  platformUnsubscribeFooter,
  type PlatformUnsubscribeFooter,
} from '../../common/marketing/platform-unsubscribe';
import { unsubscribeKey } from '../../common/marketing/unsubscribe-token';
import { assertRecoveryWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailSuppressionsService } from '../email/email-suppressions.service';
import { EmailService } from '../email/email.service';
import { FilesService } from '../files/files.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AdminSegmentService, type SegmentRecipient } from './admin-segment.service';
import { AdminTenantFollowupsService } from './admin-tenant-followups.service';
import { AdminTenantInteractionsService } from './admin-tenant-interactions.service';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Env } from '../../config/env.schema';
import type {
  AdminTenantEmailRecipientDto,
  TenantPlatformMessageDto,
  TenantPlatformMessagesPageDto,
  AdminBroadcastInput,
  AdminBroadcastResultDto,
  AdminEmailTenantInput,
  AdminEmailTenantResultDto,
  RetentionPlaybookResultDto,
} from '@storageos/shared';

/** Título del seguimiento que abre el playbook de retención. */
const RETENTION_FOLLOWUP_TITLE = 'Retención: contactar al cliente';
/** No se repite el playbook antes de estos días. */
const RETENTION_PLAYBOOK_COOLDOWN_DAYS = 14;

interface ActionMeta {
  superAdminId: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

interface QueuedEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  announcementId?: string;
  /** Destinatario guardado del anuncio (y su ronda: el id del trabajo es fijo). */
  recipientId?: string;
  round?: number;
  /** Tipo en «Correos enviados» (por defecto, correo directo). */
  kind?: PlatformEmailKind;
  /** Tenant al que se refiere (historial de correos). */
  aboutTenantId?: string | null;
}

/** «Reanudar» solo toca pendientes que llevan este rato esperando (no los recién encolados). */
const RESUME_MIN_WAIT_MS = 2 * 60_000;
/** Una reserva de un trabajo más antigua que esto es de un trabajo que se cayó. */
const RESUME_CLAIM_STALE_MS = 10 * 60_000;

/** Un anuncio sin nadie a quien enviarlo no se da por enviado. */
export const ANNOUNCEMENT_NO_RECIPIENTS = 'announcement_no_recipients';

/** Fichero adjunto a un mensaje de TrasterOS (bucket privado `uploads`). */
interface StoredFile {
  key: string;
  name: string;
  mimeType: string;
  size: number;
}

/**
 * Comunicación del super admin con los tenants: email directo a un tenant y
 * anuncios masivos (broadcast). Envía a los **owners verificados activos** de
 * cada tenant (fallback al `billingEmail`). Cross-tenant vía `PrismaAdminService`
 * + `EmailService.sendRendered`. Audita en `super_admin_audit_logs`.
 */
@Injectable()
export class AdminCommsService {
  private readonly webBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly unsubscribeKey: Buffer;
  private readonly inboundDomain: string | undefined;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly interactions: AdminTenantInteractionsService,
    private readonly followups: AdminTenantFollowupsService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    private readonly segments: AdminSegmentService,
    private readonly files: FilesService,
    config: ConfigService<Env, true>,
    private readonly suppressions: EmailSuppressionsService,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.unsubscribeKey = unsubscribeKey(config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
    this.inboundDomain = config.get('INBOUND_EMAIL_DOMAIN', { infer: true }) || undefined;
  }

  /** Pie de un anuncio comercial con el enlace de baja del usuario. */
  private unsubscribeFooter(userId: string): PlatformUnsubscribeFooter {
    return platformUnsubscribeFooter({
      key: this.unsubscribeKey,
      webBaseUrl: this.webBaseUrl,
      apiBaseUrl: this.apiBaseUrl,
      userId,
    });
  }

  private async namedRecipientsFor(tenantId: string): Promise<SegmentRecipient[]> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, billingEmail: true },
    });
    if (!tenant) return [];
    return this.segments.recipientsFor([tenant], false);
  }

  private async sendTo(
    recipients: string[] | SegmentRecipient[],
    subject: string,
    body: string,
    replyTo?: string | null,
    aboutTenantId?: string,
  ): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    for (const r of recipients) {
      const to = typeof r === 'string' ? r : r.email;
      const filled =
        typeof r === 'string'
          ? { subject, body }
          : {
              subject: fillAdminMessageVariables(subject, {
                empresa: r.tenantName,
                nombre: r.fullName,
              }),
              body: fillAdminMessageVariables(body, { empresa: r.tenantName, nombre: r.fullName }),
            };
      const { html, text } = renderAdminEmail(filled.body);
      try {
        const result = await this.email.sendRendered({
          to,
          kind: 'admin_message',
          subject: filled.subject,
          html,
          text,
          ...(replyTo ? { replyTo: { email: replyTo } } : {}),
          aboutTenantId: typeof r === 'string' ? (aboutTenantId ?? null) : r.tenantId,
        });
        // Dirección bloqueada (rebote permanente): no ha salido.
        if (result.suppressed) failed += 1;
        else sent += 1;
      } catch {
        failed += 1;
      }
    }
    return { sent, failed };
  }

  /**
   * Correo directo: abre un ticket «esperando tu respuesta» con el mensaje del
   * admin (para responderlo desde el panel). Marcado como abierto por el admin:
   * no cuenta en los tiempos de respuesta del soporte.
   */
  private async openDirectTicket(
    tenantId: string,
    input: { subject: string; body: string },
    superAdminId: string,
  ): Promise<{ id: string; replyTo: string | null }> {
    // Con dirección propia desde el primer correo: lo que conteste vuelve al ticket.
    const replyToken = this.inboundDomain ? randomBytes(16).toString('hex') : null;
    const ticket = await this.admin.supportTicket.create({
      data: {
        tenantId,
        ...(replyToken ? { replyToken } : {}),
        subject: input.subject,
        priority: 'normal',
        status: 'waiting_user',
        waitingSince: new Date(),
        openedByAdmin: true,
        messages: {
          create: { authorAdminId: superAdminId, body: input.body, isInternal: false },
        },
      },
      select: { id: true },
    });
    return {
      id: ticket.id,
      replyTo:
        replyToken && this.inboundDomain
          ? replyAddressOf('t', replyToken, this.inboundDomain)
          : null,
    };
  }

  /** Tras enviarlo: queda en «Mensajes de TrasterOS» y avisa en el panel. */
  private async recordDirectMessage(
    tenantId: string,
    ticketId: string | null,
    input: { subject: string; body: string },
    superAdminId: string,
    attachments: StoredFile[] = [],
  ): Promise<void> {
    await this.admin.tenantPlatformMessage.create({
      data: {
        tenantId,
        kind: 'direct',
        subject: input.subject,
        body: input.body,
        ticketId,
        superAdminId,
        attachments: attachments as unknown as Prisma.InputJsonValue,
      },
    });
    const notice = {
      type: 'platform.message',
      title: `Mensaje de TrasterOS: ${input.subject}`,
      body: input.body.slice(0, 140),
    };
    // Solo a quien lee los mensajes de TrasterOS (propietario, gestor o con el
    // permiso), también cuando abre un ticket: el resto del equipo no recibe
    // el principio del mensaje en su campana.
    await this.admin.notification
      .createMany({
        data: (await this.platformReaders([tenantId])).map((u) => ({
          ...notice,
          tenantId: u.tenantId,
          userId: u.id,
          link: ticketId ? `/support/${ticketId}` : '/support?tab=trasteros',
        })),
      })
      .catch(() => undefined);
  }

  /** Quien puede leer los mensajes de TrasterOS: propietario, gestor o rol a medida con el permiso. */
  private platformReaders(tenantIds: string[]) {
    return this.admin.user.findMany({
      where: {
        tenantId: { in: tenantIds },
        isActive: true,
        OR: [
          { role: 'owner' },
          { role: 'manager', tenantRoleId: null },
          { tenantRole: { permissions: { has: 'platform_messages:manage' } } },
        ],
      },
      select: { id: true, tenantId: true },
    });
  }

  /** Subida de un adjunto del correo directo (bucket privado). */
  async requestDirectFileUpload(
    tenantId: string,
    input: { fileName: string; mimeType: string; size: number },
  ): Promise<{ uploadUrl: string; key: string; requiredHeaders: Record<string, string> }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const safe = input.fileName.replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'adjunto';
    const key = `${tenantId}/platform-messages/${randomUUID()}/${safe}`;
    const { uploadUrl } = await this.files.getPresignedPutUrl({
      bucket: 'uploads',
      key,
      contentType: input.mimeType,
    });
    return { uploadUrl, key, requiredHeaders: { 'Content-Type': input.mimeType } };
  }

  private async checkFiles(tenantId: string, files: StoredFile[]): Promise<StoredFile[]> {
    const prefix = `${tenantId}/platform-messages/`;
    for (const f of files) {
      if (!f.key.startsWith(prefix) || f.key.includes('..')) {
        throw new BadRequestException({ code: 'invalid_attachment', message: 'Adjunto no válido' });
      }
      await this.files.assertObjectMimeType(
        'uploads',
        f.key,
        [f.mimeType],
        MESSAGE_ATTACHMENT_MAX_BYTES,
        // Un adjunto que nunca se subió no se guarda (saldría roto en su panel).
        { mustExist: true },
      );
    }
    return files.map((f) => ({ ...f, name: f.name.replace(/[\r\n"]/g, ' ').slice(0, 200) }));
  }

  /** URL firmada (10 min) de un adjunto de un mensaje de TrasterOS del tenant. */
  async platformMessageFileUrl(
    tenantId: string,
    messageId: string,
    index: number,
  ): Promise<string> {
    const row = await this.admin.tenantPlatformMessage.findFirst({
      where: { id: messageId, tenantId },
      select: { attachments: true },
    });
    const file = (row?.attachments as unknown as StoredFile[] | undefined)?.[index];
    if (!file) {
      throw new NotFoundException({
        code: 'attachment_not_found',
        message: 'Adjunto no encontrado',
      });
    }
    return this.files.getPresignedGetUrl('uploads', file.key, 600, file.name);
  }

  /** Anuncio o correo de retención: queda en el panel de cada tenant y le avisa. */
  private async recordBroadcast(
    tenantIds: string[],
    input: { subject: string; body: string },
    superAdminId: string | null,
    kind: 'announcement' | 'retention' = 'announcement',
  ): Promise<void> {
    await this.recordBroadcastTx(
      this.admin,
      tenantIds.map((tenantId) => ({ tenantId, ...input })),
      superAdminId,
      kind,
    );
  }

  private async recordBroadcastTx(
    db: Prisma.TransactionClient,
    messages: { tenantId: string; subject: string; body: string }[],
    superAdminId: string | null,
    kind: 'announcement' | 'retention' = 'announcement',
  ): Promise<void> {
    if (messages.length === 0) return;
    await db.tenantPlatformMessage.createMany({
      data: messages.map((m) => ({
        tenantId: m.tenantId,
        kind,
        subject: m.subject,
        body: m.body,
        superAdminId,
      })),
    });
    const byTenant = new Map(messages.map((m) => [m.tenantId, m]));
    const readers = await db.user.findMany({
      where: {
        tenantId: { in: [...byTenant.keys()] },
        isActive: true,
        OR: [
          { role: 'owner' },
          { role: 'manager', tenantRoleId: null },
          { tenantRole: { permissions: { has: 'platform_messages:manage' } } },
        ],
      },
      select: { id: true, tenantId: true },
    });
    await db.notification.createMany({
      data: readers.map((u) => {
        const m = byTenant.get(u.tenantId)!;
        return {
          tenantId: u.tenantId,
          userId: u.id,
          type: 'platform.message',
          title: `Mensaje de TrasterOS: ${m.subject}`,
          body: m.body.slice(0, 140),
          link: '/support?tab=trasteros',
        };
      }),
    });
  }

  /** Mensajes de TrasterOS al tenant (cara tenant, Soporte), de 30 en 30. */
  async listForTenant(
    tenantId: string,
    userId: string,
    cursor?: string,
  ): Promise<TenantPlatformMessagesPageDto> {
    const take = 30;
    const readUntil = await this.platformReadUntil(tenantId, userId);
    const [rows, unread] = await Promise.all([
      this.admin.tenantPlatformMessage.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      this.admin.tenantPlatformMessage.count({
        where: { tenantId, createdAt: { gt: readUntil } },
      }),
    ]);
    const page = rows.slice(0, take);
    return {
      items: page.map((r) => ({
        id: r.id,
        kind: r.kind as TenantPlatformMessageDto['kind'],
        subject: r.subject,
        body: r.body,
        ticketId: r.ticketId,
        attachments: ((r.attachments as unknown as StoredFile[] | null) ?? []).map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          size: f.size,
        })),
        readAt: r.createdAt <= readUntil ? readUntil.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor: rows.length > take ? (page[page.length - 1]?.id ?? null) : null,
      unread,
    };
  }

  /** Hasta cuándo ha leído esta persona (o desde su alta: no hereda lo anterior). */
  private async platformReadUntil(tenantId: string, userId: string): Promise<Date> {
    const [read, user] = await Promise.all([
      this.admin.tenantPlatformMessageRead.findUnique({ where: { userId } }),
      this.admin.user.findFirst({ where: { id: userId, tenantId }, select: { createdAt: true } }),
    ]);
    return read?.lastReadAt ?? user?.createdAt ?? new Date(0);
  }

  /** Mensajes de TrasterOS sin leer por esta persona (aviso del menú «Soporte»). */
  async unreadCountForTenant(tenantId: string, userId: string): Promise<number> {
    const readUntil = await this.platformReadUntil(tenantId, userId);
    return this.admin.tenantPlatformMessage.count({
      where: { tenantId, createdAt: { gt: readUntil } },
    });
  }

  /** Abrir la pestaña deja todo leído para quien la abre, no para el resto del equipo. */
  async markReadForTenant(tenantId: string, userId: string): Promise<void> {
    const now = new Date();
    await this.admin.tenantPlatformMessageRead.upsert({
      where: { userId },
      create: { userId, tenantId, lastReadAt: now },
      update: { lastReadAt: now },
    });
  }

  private async enqueueRendered(emails: QueuedEmail[]): Promise<void> {
    if (emails.length === 0) return;
    await this.emailQueue.addBulk(
      emails.map((e) => ({
        name: JOB_EMAIL_SEND,
        data: {
          to: e.to,
          kind: e.kind ?? 'admin_message',
          ...(e.aboutTenantId !== undefined ? { aboutTenantId: e.aboutTenantId } : {}),
          subject: e.subject,
          html: e.html,
          text: e.text,
          ...(e.headers ? { headers: e.headers } : {}),
          ...(e.announcementId ? { announcementId: e.announcementId } : {}),
          ...(e.recipientId ? { announcementRecipientId: e.recipientId } : {}),
        },
        // Un id fijo por destinatario y ronda: encolar dos veces no duplica.
        ...(e.recipientId ? { opts: { jobId: `ann-${e.recipientId}-${e.round ?? 0}` } } : {}),
      })),
    );
  }

  async emailTenant(
    tenantId: string,
    input: AdminEmailTenantInput,
    meta: ActionMeta,
  ): Promise<AdminEmailTenantResultDto> {
    assertRecoveryWriteAllowed('enviar un correo a un negocio');
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    let recipients = await this.namedRecipientsFor(tenantId);
    // Direcciones elegidas en el panel: solo las de ese tenant.
    if (input.recipients?.length) {
      const allowed = new Map(
        (await this.emailRecipients(tenantId)).map((r) => [r.email, r] as const),
      );
      const wrong = input.recipients.filter((e) => !allowed.has(e));
      if (wrong.length > 0) {
        throw new BadRequestException({
          code: 'invalid_recipient',
          message: `No son direcciones de este tenant: ${wrong.join(', ')}`,
        });
      }
      const tenantName = (
        await this.admin.tenant.findUnique({ where: { id: tenantId }, select: { name: true } })
      )?.name;
      recipients = [...new Set(input.recipients)].map((email) => ({
        tenantId,
        tenantName: tenantName ?? '',
        email,
        userId: null,
        fullName: allowed.get(email)?.fullName ?? null,
        optedOut: false,
      }));
    }
    if (recipients.length === 0) {
      throw new BadRequestException({
        code: 'no_recipients',
        message: 'El tenant no tiene destinatarios (owner verificado o email de facturación).',
      });
    }
    const files = await this.checkFiles(tenantId, input.attachments ?? []);
    // El texto guardado lleva las variables con los datos del tenant.
    const tenantName = recipients[0]?.tenantName ?? '';
    // `{nombre}`: el del primer propietario (el email de facturación no tiene
    // nombre); sin ninguno, la variable desaparece en vez de dejar «Hola ,».
    const ownerName = recipients.find((r) => r.fullName)?.fullName ?? '';
    const stored = {
      subject: fillAdminMessageVariables(input.subject, {
        empresa: tenantName,
        nombre: ownerName,
      }),
      body: fillAdminMessageVariables(input.body, {
        empresa: tenantName,
        nombre: ownerName,
      }),
    };
    // El ticket hace falta antes de enviar (el correo lleva su enlace). Si el
    // correo no sale a nadie, se borra: el tenant no debe ver un mensaje que no
    // le ha llegado. Un aviso sin respuesta necesaria no abre ticket.
    const replyExpected = input.replyExpected !== false;
    const ticket = replyExpected
      ? await this.openDirectTicket(tenantId, stored, meta.superAdminId)
      : null;
    const ticketId = ticket?.id ?? null;
    const footer = ticketId
      ? `Puedes responder desde tu panel: ${this.webBaseUrl}/support/${ticketId}`
      : `Lo tienes también en tu panel, en Soporte → Mensajes de TrasterOS: ${this.webBaseUrl}/support?tab=trasteros`;
    const filesNote =
      files.length > 0
        ? `\n\nAdjuntos (descárgalos en tu panel, en Soporte → Mensajes de TrasterOS): ${files.map((f) => f.name).join(', ')}`
        : '';
    const { sent, failed } = await this.sendTo(
      recipients,
      input.subject,
      `${input.body}${filesNote}\n\n—\n${footer}`,
      ticket?.replyTo ?? null,
      tenantId,
    );
    if (sent === 0) {
      if (ticketId) {
        await this.admin.supportTicket.delete({ where: { id: ticketId } }).catch(() => undefined);
      }
      throw new BadGatewayException({
        code: 'email_send_failed',
        message:
          'No se ha podido enviar el correo a ninguno de sus destinatarios. No se ha guardado nada; revisa «Correos enviados».',
      });
    }
    await this.recordDirectMessage(tenantId, ticketId, stored, meta.superAdminId, files);
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId,
      action: 'admin.tenant.email_sent',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: { subject: input.subject, sent, failed, replyExpected, attachments: files.length },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    // Dejar constancia del email en el histórico de conversaciones del tenant
    // (best-effort: el email ya se envió, no rompemos la respuesta si falla).
    try {
      await this.interactions.create({
        tenantId,
        superAdminId: meta.superAdminId,
        input: { type: 'email', content: `Asunto: ${stored.subject}\n\n${stored.body}` },
      });
    } catch {
      /* el registro es secundario */
    }
    return { recipients: sent, failed };
  }

  /**
   * A quién puede llegar un correo del admin a este tenant: propietarios, email
   * de facturación y el resto de usuarios activos, con los que reciben por
   * defecto marcados y las direcciones bloqueadas (rebote o queja) señaladas.
   */
  async emailRecipients(tenantId: string): Promise<AdminTenantEmailRecipientDto[]> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, deletedAt: true, billingEmail: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const users = await this.admin.user.findMany({
      where: { tenantId, isActive: true },
      select: { email: true, fullName: true, role: true, emailVerifiedAt: true },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    });
    const defaults = new Set((await this.namedRecipientsFor(tenantId)).map((r) => r.email));
    const ROLE_LABEL: Record<string, string> = {
      owner: 'Propietario',
      manager: 'Gestor',
      staff: 'Personal',
      readonly: 'Solo lectura',
    };
    const out = new Map<string, AdminTenantEmailRecipientDto>();
    for (const u of users) {
      const email = u.email.toLowerCase();
      if (out.has(email)) continue;
      out.set(email, {
        email,
        label: ROLE_LABEL[u.role] ?? u.role,
        kind: u.role === 'owner' ? 'owner' : 'user',
        fullName: u.fullName,
        defaultSelected: defaults.has(email),
        verified: !!u.emailVerifiedAt,
        blocked: null,
      });
    }
    if (tenant.billingEmail) {
      const email = tenant.billingEmail.toLowerCase();
      const known = out.get(email);
      if (known) known.label = `${known.label} · facturación`;
      else
        out.set(email, {
          email,
          label: 'Email de facturación',
          kind: 'billing',
          fullName: null,
          defaultSelected: defaults.has(email),
          verified: true,
          blocked: null,
        });
    }
    // Primero los propietarios, luego facturación y el resto del equipo.
    const rank = { owner: 0, billing: 1, user: 2 } as const;
    const list = [...out.values()].sort((a, b) => rank[a.kind] - rank[b.kind]);
    for (const r of list) {
      const block = await this.suppressions.blockedForAll(r.email).catch(() => null);
      r.blocked = block ? block.label : null;
    }
    return list;
  }

  /** Anuncio inmediato (Anuncios y acción masiva de Tenants): queda en el historial. */
  async broadcast(input: AdminBroadcastInput, meta: ActionMeta): Promise<AdminBroadcastResultDto> {
    assertRecoveryWriteAllowed('enviar un anuncio');
    const segment: AnnouncementSegment = {
      audience: input.audience,
      ...(input.tenantIds?.length ? { tenantIds: input.tenantIds } : {}),
      ...(input.tag && !input.tenantIds?.length ? { tag: input.tag } : {}),
    };
    const row = await this.admin.platformAnnouncement.create({
      data: {
        subject: input.subject,
        body: input.body,
        segment: segment as unknown as Prisma.InputJsonValue,
        commercial: input.commercial,
        // Mensaje uno a uno (Tenants, Pruebas): fuera del historial de Anuncios.
        origin: 'direct',
        status: 'sending',
        sendingStartedAt: new Date(),
        createdById: meta.superAdminId,
      },
      select: { id: true },
    });
    try {
      return await this.deliverAnnouncement(row.id, meta);
    } catch (err) {
      // Sin nadie a quien enviarlo no queda un «Enviado» vacío en el historial.
      const resolved = await this.admin.platformAnnouncement.findUnique({
        where: { id: row.id },
        select: { recipientsResolvedAt: true },
      });
      if (!resolved?.recipientsResolvedAt) {
        await this.admin.platformAnnouncement.delete({ where: { id: row.id } }).catch(() => null);
      }
      throw err;
    }
  }

  /**
   * Envía un anuncio del historial. La primera vez fija su público: guarda un
   * destinatario por correo (pendiente, o no enviado por baja o dirección
   * bloqueada), la copia en el panel de cada tenant y los recuentos, todo en una
   * transacción y ANTES de encolar. Después encola los pendientes con un id de
   * trabajo fijo (repetir no duplica: el trabajo además reserva su fila). Si ya
   * estaba fijado (un envío que se cortó), solo encola los que faltan.
   */
  async deliverAnnouncement(
    announcementId: string,
    meta: ActionMeta,
  ): Promise<AdminBroadcastResultDto> {
    assertRecoveryWriteAllowed('enviar un anuncio');
    // Un programado sin autor (borrado) sale sin autor.
    const actor = meta.superAdminId || null;
    const ann = await this.admin.platformAnnouncement.findUniqueOrThrow({
      where: { id: announcementId },
    });
    const segment = ann.segment as unknown as AnnouncementSegment;
    const selected = segment.tenantIds ?? [];
    let skippedTenants = 0;
    if (!ann.recipientsResolvedAt) {
      const tenants = await this.segments.tenantsFor(segment, { commercial: ann.commercial });
      const recipients = await this.segments.markBlocked(
        await this.segments.recipientsFor(tenants, ann.commercial),
      );
      const sendable = recipients.filter((r) => !r.optedOut && !r.blocked);
      if (sendable.length === 0) {
        throw new BadRequestException({
          code: ANNOUNCEMENT_NO_RECIPIENTS,
          message:
            recipients.length > 0
              ? 'Nadie de este público puede recibirlo (de baja o con la dirección bloqueada). No se ha enviado.'
              : 'Este público no tiene a nadie a quien enviarlo. No se ha enviado.',
        });
      }
      const reached = new Set(sendable.map((r) => r.tenantId));
      skippedTenants = (selected.length > 0 ? selected.length : tenants.length) - reached.size;
      const optedOut = recipients.filter((r) => r.optedOut).length;
      await this.admin.$transaction(async (tx) => {
        // Otra réplica pudo fijarlo a la vez: solo una lo hace.
        const won = await tx.platformAnnouncement.updateMany({
          where: { id: announcementId, recipientsResolvedAt: null },
          data: {
            recipientsResolvedAt: new Date(),
            tenantsCount: reached.size,
            recipientsCount: sendable.length,
            optedOutCount: optedOut,
          },
        });
        if (won.count === 0) return;
        await tx.platformAnnouncementRecipient.createMany({
          data: recipients.map((r) => ({
            announcementId,
            tenantId: r.tenantId,
            userId: r.userId,
            email: r.email,
            tenantName: r.tenantName,
            fullName: r.fullName,
            status: r.optedOut || r.blocked ? 'skipped' : 'pending',
            reason: r.optedOut ? 'opted_out' : r.blocked ? 'blocked' : null,
          })),
          skipDuplicates: true,
        });
        // La copia del panel se rellena solo con la empresa (no hay un único destinatario).
        const names = new Map(tenants.map((t) => [t.id, t.name]));
        await this.recordBroadcastTx(
          tx,
          [...reached].map((tenantId) => {
            const empresa = names.get(tenantId) ?? '';
            return {
              tenantId,
              subject: fillAdminMessageVariables(ann.subject, { empresa }),
              body: fillAdminMessageVariables(ann.body, { empresa }),
            };
          }),
          actor,
        );
      });
    }

    const queued = await this.enqueuePending(announcementId, { round: 0 });
    const done = await this.admin.platformAnnouncement.update({
      where: { id: announcementId },
      data: {
        status: 'sent',
        sentAt: ann.sentAt ?? new Date(),
        sendingStartedAt: null,
        lastError: null,
      },
      select: { tenantsCount: true, recipientsCount: true, optedOutCount: true },
    });

    await this.superAdminAudit.record({
      superAdminId: actor,
      action: ann.recipientsResolvedAt ? 'admin.broadcast_resumed' : 'admin.broadcast_sent',
      targetType: 'platform',
      targetId: announcementId,
      targetTenantId: null,
      changes: {
        audience: selected.length > 0 ? 'selection' : segment.audience,
        ...(selected.length > 0 ? { selected: selected.length } : {}),
        segment: segment as unknown as Prisma.InputJsonValue,
        commercial: ann.commercial,
        subject: ann.subject,
        tenants: done.tenantsCount,
        recipients: done.recipientsCount,
        queued,
        optedOut: done.optedOutCount,
      },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return {
      tenants: done.tenantsCount,
      recipients: done.recipientsCount,
      failed: 0,
      skipped: skippedTenants,
      optedOut: done.optedOutCount,
    };
  }

  /**
   * Reenvío a quien falló (después de los reintentos de la cola): vuelven a
   * pendientes en una sola sentencia (dos clics a la vez: el segundo no
   * encuentra a nadie) y se encolan en una ronda nueva.
   */
  async resendFailed(announcementId: string, meta: ActionMeta): Promise<AdminBroadcastResultDto> {
    assertRecoveryWriteAllowed('reenviar un anuncio');
    const rows = await this.admin.$queryRaw<{ id: string; tenant_id: string | null }[]>`
      UPDATE "platform_announcement_recipients"
      SET "status" = 'pending', "round" = "round" + 1, "reason" = NULL,
          "claimed_at" = NULL, "updated_at" = now()
      WHERE "announcement_id" = ${announcementId}::uuid AND "status" = 'failed'
      RETURNING "id", "tenant_id"`;
    if (rows.length === 0) return { tenants: 0, recipients: 0, failed: 0, skipped: 0, optedOut: 0 };
    await this.enqueuePending(announcementId, { ids: rows.map((r) => r.id) });
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId || null,
      action: 'admin.broadcast_resent',
      targetType: 'platform',
      targetId: announcementId,
      targetTenantId: null,
      changes: { recipients: rows.length },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return {
      tenants: new Set(rows.map((r) => r.tenant_id)).size,
      recipients: rows.length,
      failed: 0,
      skipped: 0,
      optedOut: 0,
    };
  }

  /**
   * «Reanudar»: vuelve a encolar los destinatarios pendientes cuyo trabajo no
   * ha salido (la cola se vació, el worker se cayó). Solo los que llevan un rato
   * esperando y nadie está enviando; van en una ronda nueva (otro id de
   * trabajo) y cada trabajo reserva su fila antes de enviar, así que si el
   * trabajo viejo aún existe nadie lo recibe dos veces.
   */
  async resumePending(
    announcementId: string,
    meta: ActionMeta,
    minWaitMs = RESUME_MIN_WAIT_MS,
  ): Promise<AdminBroadcastResultDto> {
    assertRecoveryWriteAllowed('reanudar un anuncio');
    const waitedBefore = new Date(Date.now() - minWaitMs);
    const claimStale = new Date(Date.now() - RESUME_CLAIM_STALE_MS);
    const rows = await this.admin.$queryRaw<{ id: string; tenant_id: string | null }[]>`
      UPDATE "platform_announcement_recipients"
      SET "round" = "round" + 1, "claimed_at" = NULL, "updated_at" = now()
      WHERE "announcement_id" = ${announcementId}::uuid AND "status" = 'pending'
        AND "updated_at" < ${waitedBefore}
        AND ("claimed_at" IS NULL OR "claimed_at" < ${claimStale})
      RETURNING "id", "tenant_id"`;
    if (rows.length > 0) await this.enqueuePending(announcementId, { ids: rows.map((r) => r.id) });
    // Un «Enviando» con su público fijado queda enviado al encolar lo que falta.
    await this.admin.platformAnnouncement.updateMany({
      where: { id: announcementId, status: 'sending', recipientsResolvedAt: { not: null } },
      data: { status: 'sent', sentAt: new Date(), sendingStartedAt: null, lastError: null },
    });
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId || null,
      action: 'admin.broadcast_resumed',
      targetType: 'platform',
      targetId: announcementId,
      targetTenantId: null,
      changes: { recipients: rows.length, manual: true },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return {
      tenants: new Set(rows.map((r) => r.tenant_id)).size,
      recipients: rows.length,
      failed: 0,
      skipped: 0,
      optedOut: 0,
    };
  }

  /** Encola los destinatarios pendientes (o los indicados) con su correo ya rellenado. */
  private async enqueuePending(
    announcementId: string,
    only: { round?: number; ids?: string[] },
  ): Promise<number> {
    const ann = await this.admin.platformAnnouncement.findUniqueOrThrow({
      where: { id: announcementId },
      select: { subject: true, body: true, commercial: true },
    });
    const rows = await this.admin.platformAnnouncementRecipient.findMany({
      where: {
        announcementId,
        status: 'pending',
        ...(only.ids ? { id: { in: only.ids } } : {}),
      },
    });
    const footer = `¿Dudas? Escríbenos desde Soporte en tu panel: ${this.webBaseUrl}/support`;
    const emails: QueuedEmail[] = rows.map((r) => {
      const vars = { empresa: r.tenantName, nombre: r.fullName };
      const subject = fillAdminMessageVariables(ann.subject, vars);
      const body = `${fillAdminMessageVariables(ann.body, vars)}\n\n—\n${footer}`;
      const base = {
        to: r.email,
        subject,
        announcementId,
        recipientId: r.id,
        round: r.round,
        kind: 'announcement' as const,
        aboutTenantId: r.tenantId,
      };
      if (ann.commercial && r.userId) {
        const unsub = this.unsubscribeFooter(r.userId);
        return { ...base, ...renderAdminEmail(body, unsub), headers: unsub.headers };
      }
      return { ...base, ...renderAdminEmail(body) };
    });
    await this.enqueueRendered(emails);
    return emails.length;
  }

  /**
   * «Enviarme una prueba»: el anuncio tal como lo recibiría `sample` (sus
   * `{empresa}` y `{nombre}`), al email del super admin que lo pide, con
   * «[Prueba]» en el asunto. No cuenta como envío del anuncio ni queda en el
   * panel del tenant; en lo comercial, el pie de baja va sin enlace (no da de
   * baja a nadie).
   */
  async sendAnnouncementTest(args: {
    to: string;
    subject: string;
    body: string;
    commercial: boolean;
    sample: { tenantName: string; fullName: string | null };
  }): Promise<{ suppressed: string | null }> {
    assertRecoveryWriteAllowed('enviar la prueba de un anuncio');
    const vars = { empresa: args.sample.tenantName, nombre: args.sample.fullName };
    const footer = `¿Dudas? Escríbenos desde Soporte en tu panel: ${this.webBaseUrl}/support`;
    const body = `${fillAdminMessageVariables(args.body, vars)}\n\n—\n${footer}`;
    const why = 'Recibes este correo porque usas TrasterOS.';
    const rendered = args.commercial
      ? renderAdminEmail(body, {
          footerHtml: `${why} <span style="color:#64748b;text-decoration:underline">Darme de baja de las novedades y ofertas</span> (en la prueba el enlace no funciona)<br>`,
          footerText: `${why}\nDarme de baja de las novedades y ofertas: (en la prueba el enlace no funciona)`,
        })
      : renderAdminEmail(body);
    const res = await this.email.sendRendered({
      to: args.to,
      kind: 'admin_message',
      subject: `[Prueba] ${fillAdminMessageVariables(args.subject, vars)}`,
      ...rendered,
      aboutTenantId: null,
    });
    return { suppressed: res.suppressed ?? null };
  }

  /**
   * Playbook de retención en 1 clic (desde /admin/at-risk o /admin/health):
   * hace las 3 gestiones típicas a la vez sobre un tenant en riesgo:
   *   1) crea un **seguimiento** (dueDate = hoy + 3 días) para contactar,
   *   2) encola un **email de retención** a los owners verificados que no se
   *      dieron de baja de las novedades y ofertas (es comercial: lleva su
   *      enlace de baja y la baja de un clic), y
   *   3) registra la gestión como una **interacción** (una sola).
   *
   * Orden y best-effort: el seguimiento y la interacción SIEMPRE se crean; el
   * email es best-effort — si el tenant no tiene owner verificado (o todos se
   * dieron de baja), se encolan 0 correos y el playbook NO falla (emailRecipients=0).
   *
   * DECISIÓN: NO reutilizamos `emailTenant` (que lanza `no_recipients` y crea su
   * propia interacción de tipo `email`), precisamente para (a) no romper el
   * best-effort sin destinatario y (b) no duplicar el registro — aquí dejamos
   * una única interacción `note` que resume el playbook. Usamos los
   * destinatarios comerciales del segmento y la cola BullMQ `email`.
   */
  async launchRetentionPlaybook(
    tenantId: string,
    superAdminId: string,
    meta: {
      note?: string | null;
      /** Motivo por el que está en riesgo: elige el texto del correo. */
      reason?: RetentionPlaybookReason | null;
      /** Mensaje propio del admin al principio del correo. */
      message?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    } = {},
  ): Promise<RetentionPlaybookResultDto> {
    assertRecoveryWriteAllowed('lanzar el plan de retención');
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, deletedAt: true, status: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    if (tenant.status === 'suspended' || tenant.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_not_live',
        message: 'El tenant está suspendido o de baja: la retención no aplica.',
      });
    }
    // Un playbook ya en marcha no se repite: seguimiento de retención pendiente
    // o lanzado hace menos de 14 días.
    const since = new Date(Date.now() - RETENTION_PLAYBOOK_COOLDOWN_DAYS * 86_400_000);
    const [pending, recent] = await Promise.all([
      this.admin.tenantFollowup.count({
        where: { tenantId, status: 'pending', title: RETENTION_FOLLOWUP_TITLE },
      }),
      this.admin.tenant.count({ where: { id: tenantId, retentionPlaybookAt: { gte: since } } }),
    ]);
    if (pending > 0 || recent > 0) {
      throw new ConflictException({
        code: 'retention_playbook_running',
        message:
          pending > 0
            ? 'Ya hay un seguimiento de retención pendiente con este tenant.'
            : `Ya se le lanzó el playbook de retención en los últimos ${RETENTION_PLAYBOOK_COOLDOWN_DAYS} días.`,
      });
    }

    // 1) Seguimiento a +3 días para que el equipo contacte al cliente.
    // Dentro de 3 días en hora de España (no en UTC).
    const today = todayInTimezone('Europe/Madrid');
    const dueDate = new Date(today.getTime() + 3 * 86_400_000).toISOString().slice(0, 10);
    const followup = await this.followups.create({
      tenantId,
      superAdminId,
      input: {
        title: RETENTION_FOLLOWUP_TITLE,
        dueDate,
        ...(meta.note ? { note: meta.note } : {}),
      },
    });

    // 2) Email de retención (best-effort: 0 destinatarios no rompe el playbook).
    // Es comercial (ofrece ayuda y descuentos): solo a propietarios sin la baja
    // de novedades y ofertas, cada uno con su enlace de baja.
    const { reachable: recipients } = await this.playbookRecipients(tenantId);
    const { subject, body } = retentionPlaybookEmail(
      await this.playbookReason(tenantId, meta.reason),
      {
        webBaseUrl: this.webBaseUrl,
        message: meta.message ?? null,
      },
    );
    await this.enqueueRendered(
      recipients.map((r) => {
        const unsub = this.unsubscribeFooter(r.userId!);
        return {
          to: r.email,
          subject,
          ...renderAdminEmail(body, unsub),
          headers: unsub.headers,
          kind: 'retention' as const,
          aboutTenantId: tenantId,
        };
      }),
    );
    const emailRecipients = recipients.length;
    // Sin nadie a quien escribir, el mensaje tampoco queda en su panel.
    if (emailRecipients > 0) {
      await this.recordBroadcast([tenantId], { subject, body }, superAdminId, 'retention');
    }

    // 3) Registro de la gestión como una única interacción.
    await this.interactions.create({
      tenantId,
      superAdminId,
      input: {
        type: 'note',
        content:
          `Playbook de retención lanzado: seguimiento creado (vence ${dueDate}) + ` +
          `email de retención encolado a ${emailRecipients} destinatario(s).` +
          (meta.note ? `\nNota: ${meta.note}` : ''),
      },
    });

    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { retentionPlaybookAt: new Date() },
    });

    // 4) Auditoría (acción sensible → @RequireSuperadmin en el endpoint).
    await this.superAdminAudit.record({
      superAdminId,
      action: 'admin.tenant.retention_playbook',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: { followupId: followup.id, emailRecipients, dueDate, reason: meta.reason ?? null },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return { followupId: followup.id, emailRecipients };
  }

  /**
   * Vista previa del correo del playbook (según el motivo y el mensaje del
   * admin) y a quién iría, antes de lanzarlo.
   */
  /**
   * Una prueba que ya venció y la tarea nocturna aún no ha cerrado sale en
   * «Pruebas por terminar»: su correo es el de la prueba terminada, no el de
   * «acaba pronto».
   */
  private async playbookReason(
    tenantId: string,
    reason: RetentionPlaybookReason | null | undefined,
  ): Promise<RetentionPlaybookReason | null | undefined> {
    if (reason !== 'trial_expiring') return reason;
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { trialEndsAt: true },
    });
    return t?.trialEndsAt && t.trialEndsAt.getTime() <= Date.now() ? 'trial_expired' : reason;
  }

  async previewRetentionPlaybook(
    tenantId: string,
    reason: RetentionPlaybookReason | null | undefined,
    message: string | null | undefined,
  ): Promise<{ subject: string; body: string; recipients: string[]; optedOut: string[] }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const email = retentionPlaybookEmail(await this.playbookReason(tenantId, reason), {
      webBaseUrl: this.webBaseUrl,
      message: message ?? null,
    });
    const { reachable, optedOut } = await this.playbookRecipients(tenantId);
    return {
      ...email,
      recipients: reachable.map((r) => r.email),
      optedOut: optedOut.map((r) => r.email),
    };
  }

  /**
   * Destinatarios del correo de retención: propietarios verificados (nunca el
   * email de facturación, que no tiene enlace de baja) y, aparte, los que se
   * dieron de baja de las novedades y ofertas.
   */
  private async playbookRecipients(
    tenantId: string,
  ): Promise<{ reachable: SegmentRecipient[]; optedOut: SegmentRecipient[] }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, billingEmail: true },
    });
    if (!tenant) return { reachable: [], optedOut: [] };
    const all = (await this.segments.recipientsFor([tenant], true)).filter((r) => r.userId);
    return {
      reachable: all.filter((r) => !r.optedOut),
      optedOut: all.filter((r) => r.optedOut),
    };
  }
}
