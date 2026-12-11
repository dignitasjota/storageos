import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  type AccountNoticePrefsDto,
  formatAuditDate,
  renderAdminEmail,
  superAdminAuditLabel,
  SUPER_ADMIN_ROLE_LABELS,
  type SuperAdminRoleValue,
  type UpdateAccountNoticePrefsInput,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { delicateAction, deviceLabel, grantsFullAccess, networkKey } from './account-notices.rules';
import {
  type RecordSuperAdminAuditArgs,
  SUPER_ADMIN_ACTION_EVENT,
} from './super-admin-audit.service';

import type { Env } from '../../config/env.schema';

interface Person {
  id: string;
  email: string;
  fullName: string;
  role: string;
}

interface Notice {
  type: string;
  title: string;
  body: string;
  /** Ruta del panel; por defecto, la seguridad de su cuenta. */
  link?: string;
}

/** Cambios en la cuenta de otra persona: a ella ya le llega el aviso de su cuenta. */
const CHANGES_TO_AN_ACCOUNT = new Set([
  'admin.super_admin.role_changed',
  'admin.super_admin.deactivated',
  'admin.super_admin.reactivated',
  'admin.super_admin.two_factor_reset',
  'admin.super_admin.updated',
  'admin.super_admin.owner_changed',
  'admin.sales.rep_two_factor_changed',
]);

const PERSON = { id: true, email: true, fullName: true, role: true } as const;
const HOUR = 3_600_000;
const NOT_ME = 'Si no has sido tú, cambia tu contraseña y cierra las sesiones abiertas.';

/**
 * Avisos sobre la cuenta de cada super admin (campana, móvil y correo):
 *
 * - **Los de su propia cuenta** (entrada desde un dispositivo o IP nuevos,
 *   contraseña, verificación en dos pasos, código de recuperación, cambios que
 *   le hace otra persona). Van siempre: no hay forma de silenciarlos.
 * - **Acciones delicadas de otra persona del panel**, para el superadmin que lo
 *   haya encendido.
 *
 * Son avisos personales (`recipient_id`), así que ni la tabla de canales ni las
 * horas de silencio los retienen. Nunca rompen la acción que los provoca.
 */
@Injectable()
export class AccountNoticesService {
  private readonly logger = new Logger(AccountNoticesService.name);
  /** Una descarga repetida no avisa otra vez en una hora. */
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async getPrefs(superAdminId: string): Promise<AccountNoticePrefsDto> {
    const row = await this.admin.superAdmin.findUniqueOrThrow({
      where: { id: superAdminId },
      select: { delicateActionNotices: true },
    });
    return { delicateActions: row.delicateActionNotices };
  }

  async updatePrefs(
    superAdminId: string,
    input: UpdateAccountNoticePrefsInput,
  ): Promise<AccountNoticePrefsDto> {
    await this.admin.superAdmin.update({
      where: { id: superAdminId },
      data: { delicateActionNotices: input.delicateActions },
    });
    return this.getPrefs(superAdminId);
  }

  @OnEvent(SUPER_ADMIN_ACTION_EVENT)
  async onAction(args: RecordSuperAdminAuditArgs): Promise<void> {
    try {
      await this.ownAccount(args);
    } catch (err) {
      this.logger.error(`Aviso de cuenta (${args.action}): ${(err as Error).message}`);
    }
    try {
      await this.delicate(args);
    } catch (err) {
      this.logger.error(`Aviso de acción delicada (${args.action}): ${(err as Error).message}`);
    }
  }

  // ------------------------------------------------------------- tu cuenta

  private async ownAccount(args: RecordSuperAdminAuditArgs): Promise<void> {
    const actorId = args.superAdminId;
    if (!actorId) return;
    const from = origin(args);
    switch (args.action) {
      case 'admin.login.success':
        return this.login(actorId, args);
      case 'admin.password.changed':
      case 'admin.password.reset':
        return this.tell(actorId, {
          type: 'account.password_changed',
          title:
            args.action === 'admin.password.reset'
              ? 'Se ha restablecido la contraseña de tu cuenta'
              : 'Ha cambiado la contraseña de tu cuenta',
          body: `${from} ${NOT_ME}`,
        });
      case 'admin.2fa.enabled':
      case 'admin.2fa.disabled':
      case 'admin.2fa.recovery_codes_regenerated': {
        const title = {
          'admin.2fa.enabled': 'Se ha activado la verificación en dos pasos en tu cuenta',
          'admin.2fa.disabled': 'Se ha desactivado la verificación en dos pasos de tu cuenta',
          'admin.2fa.recovery_codes_regenerated':
            'Se han generado códigos de recuperación nuevos en tu cuenta',
        }[args.action];
        return this.tell(actorId, {
          type: 'account.two_factor_changed',
          title,
          body: `${from} ${NOT_ME}`,
        });
      }
      case 'admin.2fa.challenge.success': {
        if (args.changes?.method !== 'recovery_code') return;
        const left = await this.admin.superAdminRecoveryCode.count({
          where: { superAdminId: actorId, usedAt: null },
        });
        return this.tell(actorId, {
          type: 'account.recovery_code_used',
          title: 'Se ha usado un código de recuperación de tu cuenta',
          body: `${from} ${left === 1 ? 'Te queda 1 código.' : `Te quedan ${left} códigos.`} ${NOT_ME}`,
        });
      }
      case 'admin.super_admin.role_changed':
      case 'admin.super_admin.deactivated':
      case 'admin.super_admin.reactivated':
      case 'admin.super_admin.two_factor_reset':
      case 'admin.super_admin.sessions_closed':
      case 'admin.super_admin.updated':
      case 'admin.super_admin.owner_changed':
      case 'admin.sales.rep_two_factor_changed': {
        const targetId = args.targetId;
        if (!targetId || targetId === actorId) return;
        const who = await this.nameOf(actorId);
        const role = SUPER_ADMIN_ROLE_LABELS[args.changes?.role as SuperAdminRoleValue];
        const what = {
          'admin.super_admin.role_changed': `ha cambiado el rol de tu cuenta${role ? ` a ${role}` : ''}`,
          'admin.super_admin.deactivated': 'ha desactivado tu cuenta',
          'admin.super_admin.reactivated': 'ha reactivado tu cuenta',
          'admin.super_admin.two_factor_reset':
            'ha quitado la verificación en dos pasos de tu cuenta: vuelve a activarla',
          'admin.super_admin.sessions_closed':
            args.changes?.sessionId !== undefined
              ? 'ha cerrado una de tus sesiones'
              : 'ha cerrado tus sesiones',
          'admin.super_admin.updated': args.changes?.pendingEmail
            ? 'ha pedido cambiar el email de tu cuenta'
            : args.changes?.email
              ? 'ha cambiado el email de tu cuenta'
              : 'ha cambiado los datos de tu cuenta',
          'admin.super_admin.owner_changed': 'ha hecho de tu cuenta la cuenta propietaria',
          'admin.sales.rep_two_factor_changed':
            args.changes?.required === false
              ? 'ha quitado la verificación en dos pasos obligatoria de tu cuenta'
              : 'ha hecho obligatoria la verificación en dos pasos en tu cuenta',
        }[args.action];
        return this.tell(targetId, {
          type: 'account.access_changed',
          title: `${who} ${what}`,
          body: `El ${formatAuditDate(new Date().toISOString())}. Si no lo esperabas, háblalo con quien administra la plataforma.`,
        });
      }
      default:
        return;
    }
  }

  /** Avisa si la IP o el dispositivo no se habían visto nunca en esta cuenta. */
  private async login(superAdminId: string, args: RecordSuperAdminAuditArgs): Promise<void> {
    const keys = keysOf(args.ipAddress, args.userAgent);
    let known: { kind: string; value: string }[] = await this.admin.superAdminKnownDevice.findMany({
      where: { superAdminId },
      select: { kind: true, value: true },
    });
    if (known.length === 0) known = await this.learnFromSessions(superAdminId);
    const unseen = keys.filter(
      (k) =>
        known.some((x) => x.kind === k.kind) &&
        !known.some((x) => x.kind === k.kind && x.value === k.value),
    );
    for (const key of keys) {
      await this.admin.superAdminKnownDevice.upsert({
        where: { superAdminId_kind_value: { superAdminId, ...key } },
        create: { superAdminId, ...key },
        update: { lastSeenAt: new Date() },
      });
    }
    if (unseen.length === 0) return;
    const newDevice = unseen.some((k) => k.kind === 'device');
    const newIp = unseen.some((k) => k.kind === 'ip');
    await this.tell(superAdminId, {
      type: 'account.new_login',
      title:
        newDevice && newIp
          ? 'Entrada a tu cuenta desde un dispositivo y una IP nuevos'
          : newDevice
            ? 'Entrada a tu cuenta desde un dispositivo nuevo'
            : 'Entrada a tu cuenta desde una IP nueva',
      body: `${origin(args)} ${NOT_ME}`,
    });
  }

  /**
   * La primera vez, lo ya conocido sale de las sesiones que tenía: así la
   * primera entrada desde fuera después de estrenar esto también avisa. Una
   * cuenta sin sesiones anteriores solo aprende.
   */
  private async learnFromSessions(superAdminId: string) {
    const sessions = await this.admin.superAdminSession.findMany({
      // La de esta misma entrada no cuenta.
      where: { superAdminId, createdAt: { lt: new Date(Date.now() - 60_000) } },
      select: { ipAddress: true, userAgent: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const keys = sessions.flatMap((s) => keysOf(s.ipAddress, s.userAgent));
    if (keys.length > 0) {
      await this.admin.superAdminKnownDevice.createMany({
        data: keys.map((k) => ({ superAdminId, ...k })),
        skipDuplicates: true,
      });
    }
    return keys;
  }

  // ------------------------------------------------- acciones delicadas

  private async delicate(args: RecordSuperAdminAuditArgs): Promise<void> {
    const actorId = args.superAdminId;
    if (!actorId) return;
    const rule = delicateAction(args.action, args.changes);
    if (!rule) return;
    const everyone = grantsFullAccess(args.action, args.changes);
    const alreadyTold =
      CHANGES_TO_AN_ACCOUNT.has(args.action) && args.targetId ? [args.targetId] : [];
    const recipients = await this.admin.superAdmin.findMany({
      where: {
        id: { notIn: [...(everyone ? [] : [actorId]), ...alreadyTold] },
        isActive: true,
        role: 'superadmin',
        ...(everyone ? {} : { delicateActionNotices: true }),
      },
      select: PERSON,
    });
    if (recipients.length === 0) return;
    const key = [actorId, args.action, args.targetId ?? args.targetTenantId ?? ''].join('|');
    if (rule.download) {
      if ((this.recent.get(key) ?? 0) > Date.now()) return;
      if (this.recent.size > 2_000) this.recent.clear();
      this.recent.set(key, Date.now() + HOUR);
    }
    const [who, subject] = await Promise.all([this.nameOf(actorId), this.subjectOf(args)]);
    const notice: Notice = {
      type: 'team.delicate_action',
      title: `${who}: ${superAdminAuditLabel(args.action)}`,
      body: `${subject ? `Sobre ${subject}. ` : ''}El ${formatAuditDate(new Date().toISOString())}.`,
      link: args.targetTenantId
        ? `/admin/audit-logs?tenant=${args.targetTenantId}`
        : '/admin/audit-logs',
    };
    for (const person of recipients) await this.send(person, notice);
  }

  private async subjectOf(args: RecordSuperAdminAuditArgs): Promise<string | null> {
    if (args.targetTenantId) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: args.targetTenantId },
        select: { name: true },
      });
      if (tenant) return clean(tenant.name);
    }
    if (!args.targetId) return null;
    const person = await this.admin.superAdmin.findUnique({
      where: { id: args.targetId },
      select: { fullName: true },
    });
    return person ? clean(person.fullName) : null;
  }

  // ------------------------------------------------------------- envío

  private async nameOf(superAdminId: string): Promise<string> {
    const row = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { fullName: true },
    });
    return clean(row?.fullName ?? 'Alguien del panel');
  }

  private async tell(superAdminId: string, notice: Notice): Promise<void> {
    const person = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: PERSON,
    });
    if (person) await this.send(person, notice);
  }

  /** Campana (y de ahí, el móvil) y correo. El correo no hace esperar a la acción. */
  private async send(person: Person, notice: Notice): Promise<void> {
    const link =
      person.role === 'sales' ? '/admin/sales/notifications' : (notice.link ?? '/admin/security');
    await this.admin.superAdminNotification.create({
      data: {
        type: notice.type,
        title: notice.title,
        body: notice.body,
        link,
        recipientId: person.id,
      },
    });
    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}${link}`;
    const { html, text } = renderAdminEmail(
      [
        `Hola, ${clean(person.fullName)}:`,
        `${notice.title}.`,
        notice.body,
        `[[boton: Verlo en el panel | ${url}]]`,
      ].join('\n\n'),
    );
    void this.email
      .sendRendered({
        to: person.email,
        kind: 'admin_alert',
        aboutTenantId: null,
        subject: notice.title.slice(0, 200),
        html,
        text,
      })
      .catch((err: unknown) => {
        this.logger.warn(`Correo del aviso de cuenta: ${(err as Error).message}`);
      });
  }
}

/** Los nombres y el navegador los elige quien sea: sin las marcas del formato del correo. */
function clean(value: string): string {
  return value
    .replace(/[[\]*\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
}

function keysOf(ip: string | null | undefined, userAgent: string | null | undefined) {
  return [
    ...(ip ? [{ kind: 'ip', value: networkKey(ip) }] : []),
    ...(userAgent ? [{ kind: 'device', value: clean(deviceLabel(userAgent)) }] : []),
  ];
}

/** «Chrome en Mac, IP 1.2.3.4, el 10/12/2026, 12:00:00.» */
function origin(args: RecordSuperAdminAuditArgs): string {
  const parts = [
    args.userAgent ? clean(deviceLabel(args.userAgent)) : null,
    args.ipAddress ? `IP ${clean(args.ipAddress)}` : null,
    `el ${formatAuditDate(new Date().toISOString())}`,
  ].filter(Boolean);
  const text = parts.join(', ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
