import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  isValidSpanishTaxId,
  normalizeTaxId,
  renderAdminEmail,
  type AdminUpdateTenantInput,
} from '@storageos/shared';

import { insensitiveEquals } from '../../common/insensitive-match';
import {
  optInPlatformNews,
  optOutPlatformNews,
  platformNewsOptOutOf,
} from '../../common/marketing/platform-news-opt-out';
import { assertTaxIdFree, lockTaxId, warnSharedTaxId } from '../../common/tax-id-unique';
import { AuditService } from '../auth/audit.service';
import { AuthService, type EmailDelivery, TENANT_OWNER_VERIFIED } from '../auth/auth.service';
import { SessionsService } from '../auth/sessions.service';
import { DOMAIN_EVENTS } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { PlanLimitsService } from '../plan-limits/plan-limits.service';

import { SuperAdminAuditService } from './super-admin-audit.service';

interface ActionMeta {
  superAdminId: string;
  reason?: string | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

/**
 * Acciones de soporte del super admin sobre un tenant y sus usuarios
 * (cross-tenant, vía `PrismaAdminService`). Reutiliza los servicios de auth
 * (verificación, reset de contraseña, sesiones) donde es posible y hace Prisma
 * directo para lo que no tiene una vía de soporte (quitar 2FA, activar/desactivar).
 * Toda acción deja rastro en `audit_logs` del tenant + `super_admin_audit_logs`.
 */
@Injectable()
export class AdminSupportService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
    private readonly limits: PlanLimitsService,
    private readonly events: EventEmitter2,
    private readonly email: EmailService,
  ) {}

  // ----------------------------------------------------------------- helpers

  private async getTenant(tenantId: string): Promise<{ slug: string }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    return { slug: tenant.slug };
  }

  private async getUser(tenantId: string, userId: string) {
    const user = await this.admin.user.findFirst({
      where: { id: userId, tenantId },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        isActive: true,
        emailVerifiedAt: true,
        twoFactorEnabled: true,
      },
    });
    if (!user) {
      throw new NotFoundException({ code: 'user_not_found', message: 'Usuario no encontrado' });
    }
    return user;
  }

  private async trace(
    tenantId: string,
    userId: string | null,
    action: string,
    meta: ActionMeta,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.write({
      tenantId,
      userId: null,
      action,
      entityType: userId ? 'User' : 'Tenant',
      entityId: userId ?? tenantId,
      changes: { superAdminId: meta.superAdminId, ...changes },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId,
      action,
      targetType: userId ? 'user' : 'tenant',
      targetId: userId ?? tenantId,
      targetTenantId: tenantId,
      changes,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  // --------------------------------------------------------------- tenant edit

  async updateTenant(
    tenantId: string,
    input: AdminUpdateTenantInput,
    meta: ActionMeta,
  ): Promise<void> {
    await this.getTenant(tenantId);
    // En España el NIF tiene que ser válido (sale en sus facturas de suscripción).
    if (input.taxId) {
      const current = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { country: true },
      });
      const country = input.country ?? current?.country ?? 'ES';
      if (country === 'ES' && !isValidSpanishTaxId(input.taxId)) {
        throw new BadRequestException({
          code: 'invalid_tax_id',
          message: 'El NIF no es válido (revisa la letra o el dígito de control).',
        });
      }
    }
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.billingEmail !== undefined) data.billingEmail = input.billingEmail;
    if (input.country !== undefined) data.country = input.country;
    if (input.currency !== undefined) data.currency = input.currency;
    if (input.timezone !== undefined) data.timezone = input.timezone;
    if (input.taxId !== undefined) {
      data.taxId = input.taxId ? normalizeTaxId(input.taxId) : null;
    }
    if (input.billingLegalName !== undefined)
      data.billingLegalName = input.billingLegalName || null;
    if (input.billingAddress !== undefined) data.billingAddress = input.billingAddress || null;
    if (input.billingCity !== undefined) data.billingCity = input.billingCity || null;
    if (input.billingPostalCode !== undefined) {
      data.billingPostalCode = input.billingPostalCode || null;
    }

    const newTaxId = input.taxId ? normalizeTaxId(input.taxId) : null;
    const before = newTaxId
      ? await this.admin.tenant.findUnique({ where: { id: tenantId }, select: { taxId: true } })
      : null;
    // Un NIF que ya estaba guardado no impide cambiar el resto de los datos.
    const taxIdChanges = newTaxId !== null && normalizeTaxId(before?.taxId ?? '') !== newTaxId;
    await this.admin.$transaction(async (tx) => {
      if (taxIdChanges) {
        await lockTaxId(tx, newTaxId);
        await assertTaxIdFree(this.admin, tenantId, newTaxId, { revealOwner: true });
      }
      await tx.tenant.update({ where: { id: tenantId }, data });
    });
    if (!taxIdChanges) {
      await warnSharedTaxId(this.admin, { tenantId, kind: 'tax_id', taxId: newTaxId });
    }
    await this.trace(tenantId, null, 'admin.tenant.updated', meta, { fields: Object.keys(data) });
  }

  // --------------------------------------------------------------- user actions

  /** Un usuario desactivado no puede entrar: no se le manda nada. */
  private assertActive(user: { isActive: boolean }): void {
    if (!user.isActive) {
      throw new BadRequestException({
        code: 'user_inactive',
        message: 'El usuario está desactivado: reactívalo antes de enviarle nada.',
      });
    }
  }

  /** El correo no ha salido (dirección bloqueada…): se dice y no se anota como enviado. */
  private assertDelivered(delivery: EmailDelivery): void {
    if (!delivery.sent) {
      throw new BadRequestException({
        code: 'email_not_sent',
        message: `El correo no ha salido${delivery.reason ? `: ${delivery.reason}` : ''}. Revisa la dirección en Correo saliente → Direcciones bloqueadas.`,
      });
    }
  }

  /** Reenvía el email de verificación al usuario (si no está ya verificado). */
  async resendVerification(tenantId: string, userId: string, meta: ActionMeta): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    if (user.emailVerifiedAt) {
      throw new BadRequestException({
        code: 'already_verified',
        message: 'El email del usuario ya está verificado.',
      });
    }
    this.assertActive(user);
    this.assertDelivered(await this.auth.resendVerificationBySupport(tenantId, userId));
    await this.trace(tenantId, userId, 'admin.user.verification_resent', meta, {});
  }

  /**
   * Verifica manualmente el email del usuario (soporte): marca la cuenta como
   * activada sin que el usuario tenga que pulsar el enlace del email. Útil
   * cuando el operador no recibe/encuentra el correo de activación. Si es el
   * propietario, le llega la bienvenida como al activarla él.
   */
  async verifyEmailManually(tenantId: string, userId: string, meta: ActionMeta): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    if (user.emailVerifiedAt) {
      throw new BadRequestException({
        code: 'already_verified',
        message: 'El email del usuario ya está verificado.',
      });
    }
    await this.admin.user.update({
      where: { id: userId },
      data: { emailVerifiedAt: new Date() },
    });
    if (user.role === 'owner') {
      this.events.emit(TENANT_OWNER_VERIFIED, { tenantId, source: 'admin' });
    }
    await this.trace(tenantId, userId, 'admin.user.email_verified_manually', meta, {});
  }

  /** Envía el enlace para restablecer la contraseña (sin la IP del super admin). */
  async sendPasswordReset(tenantId: string, userId: string, meta: ActionMeta): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    this.assertActive(user);
    this.assertDelivered(await this.auth.sendPasswordResetBySupport(tenantId, userId));
    await this.trace(tenantId, userId, 'admin.user.password_reset_sent', meta, {});
  }

  /** Cierra todas las sesiones activas del usuario (también el acceso en curso). */
  async revokeSessions(tenantId: string, userId: string, meta: ActionMeta): Promise<number> {
    await this.getTenant(tenantId);
    await this.getUser(tenantId, userId);
    const revoked = await this.sessions.revokeAllForUser({
      tenantId,
      userId,
      reason: 'logout_all',
    });
    await this.trace(tenantId, userId, 'admin.user.sessions_revoked', meta, { revoked });
    return revoked;
  }

  /** Desactiva el 2FA del usuario (recuperación de cuenta por soporte). */
  async disableTwoFactor(tenantId: string, userId: string, meta: ActionMeta): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    if (!user.twoFactorEnabled) {
      throw new BadRequestException({
        code: 'twofactor_not_enabled',
        message: 'El usuario no tiene el 2FA activado.',
      });
    }
    await this.admin.user.update({
      where: { id: userId },
      data: {
        twoFactorSecretEncrypted: null,
        twoFactorPendingSecretEncrypted: null,
        twoFactorEnabled: false,
        twoFactorEnrolledAt: null,
      },
    });
    await this.admin.recoveryCode.deleteMany({ where: { userId } });
    await this.trace(tenantId, userId, 'admin.user.2fa_disabled', meta, {});
  }

  /**
   * Baja (o alta) de la dirección del usuario en las novedades y ofertas de
   * TrasterOS (anuncios comerciales, resumen mensual y retención). Va por
   * dirección: afecta a todas sus cuentas con ese email.
   */
  async setPlatformNews(
    tenantId: string,
    userId: string,
    subscribed: boolean,
    meta: ActionMeta,
  ): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    // Una baja que vino de una queja de spam solo la deshace el propio usuario
    // desde su perfil: volver a escribirle comercial por decisión nuestra
    // arriesga otra queja y la reputación de la cuenta de envío.
    if (
      subscribed &&
      (await platformNewsOptOutOf(this.admin, user.email))?.source === 'spam_complaint'
    ) {
      throw new BadRequestException({
        code: 'platform_news_spam_complaint',
        message:
          'Marcó un correo de TrasterOS como spam: solo puede volver a activarlo el propio usuario desde su perfil (Avisos).',
      });
    }
    const changed = subscribed
      ? await optInPlatformNews(this.admin, user.email)
      : await optOutPlatformNews(this.admin, {
          email: user.email,
          source: 'admin',
          userId,
          superAdminId: meta.superAdminId,
        });
    if (!changed) return; // idempotente
    await this.trace(
      tenantId,
      userId,
      subscribed ? 'admin.user.platform_news_opted_in' : 'admin.user.platform_news_opted_out',
      meta,
      {},
    );
  }

  /** Activa o desactiva un usuario; al desactivar cierra sus sesiones. */
  async setUserActive(
    tenantId: string,
    userId: string,
    active: boolean,
    meta: ActionMeta,
  ): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    if (user.isActive === active) return; // idempotente

    if (!active && user.role === 'owner') {
      const otherOwners = await this.admin.user.count({
        where: { tenantId, role: 'owner', isActive: true, id: { not: userId } },
      });
      if (otherOwners === 0) {
        throw new BadRequestException({
          code: 'last_owner',
          message: 'No puedes desactivar al único propietario activo del tenant.',
        });
      }
    }

    // Reactivar un usuario cuenta contra `maxUsers` igual que invitar/crear uno:
    // si el tenant ya está en el tope (usuarios activos + invitaciones
    // pendientes), no se puede reactivar sin ampliar el plan → 403.
    if (active) {
      const [activeUsers, pendingInvites] = await Promise.all([
        this.admin.user.count({ where: { tenantId, isActive: true } }),
        this.admin.invitation.count({
          where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        }),
      ]);
      try {
        await this.limits.assertCanCreate(tenantId, 'users', activeUsers + pendingInvites);
      } catch (err) {
        // El mensaje del límite está escrito para el tenant («amplía tu plan»).
        if (err instanceof ForbiddenException) {
          throw new ForbiddenException({
            code: 'users_limit_reached',
            message: `El tenant ya está en el tope de usuarios de su plan (${activeUsers} activos y ${pendingInvites} invitaciones pendientes). Desactiva otro usuario, revoca una invitación o súbele de plan antes de reactivarlo.`,
          });
        }
        throw err;
      }
    }

    await this.admin.user.update({ where: { id: userId }, data: { isActive: active } });
    if (!active) {
      await this.sessions.revokeAllForUser({ tenantId, userId, reason: 'logout_all' });
      this.events.emit(DOMAIN_EVENTS.user_deactivated, { tenantId });
    }
    await this.trace(
      tenantId,
      userId,
      active ? 'admin.user.reactivated' : 'admin.user.deactivated',
      meta,
      {},
    );
  }

  // ------------------------------------------------ correo y propiedad

  /** Aviso por correo a un usuario (sin bloquear la acción si no sale). */
  private async notice(
    tenantId: string,
    to: string,
    subject: string,
    lines: string[],
  ): Promise<void> {
    try {
      const { html, text } = renderAdminEmail(lines.join('\n\n'));
      // Con su tenant: la dirección puede ser de varios negocios.
      await this.email.sendRendered({
        to,
        kind: 'admin_message',
        subject,
        html,
        text,
        aboutTenantId: tenantId,
      });
    } catch {
      /* el registro queda igual; el aviso es de cortesía */
    }
  }

  /**
   * Cambia el email de acceso de un usuario (soporte, con motivo): comprueba
   * que no lo use otro del tenant, lo deja sin verificar, envía el enlace de
   * verificación al nuevo, avisa al antiguo y cierra sus sesiones.
   */
  async changeUserEmail(
    tenantId: string,
    userId: string,
    newEmail: string,
    meta: ActionMeta,
  ): Promise<void> {
    await this.getTenant(tenantId);
    const user = await this.getUser(tenantId, userId);
    const email = newEmail.trim().toLowerCase();
    if (email === user.email.toLowerCase()) {
      throw new BadRequestException({
        code: 'same_email',
        message: 'Es el mismo email que ya tiene.',
      });
    }
    const taken = await this.admin.user.findFirst({
      where: { tenantId, email: insensitiveEquals(email), id: { not: userId } },
      select: { id: true },
    });
    if (taken) {
      throw new BadRequestException({
        code: 'email_taken',
        message: 'Ese email ya es de otro usuario de este tenant.',
      });
    }
    await this.admin.user.update({
      where: { id: userId },
      data: {
        email,
        emailVerifiedAt: null,
        pendingEmail: null,
        emailChangeTokenHash: null,
        emailChangeExpiresAt: null,
      },
    });
    await this.sessions.revokeAllForUser({ tenantId, userId, reason: 'logout_all' });
    const delivery = await this.auth
      .resendVerificationBySupport(tenantId, userId)
      .catch(() => ({ sent: false }) as EmailDelivery);
    await this.notice(tenantId, user.email, 'Tu email de acceso a TrasterOS ha cambiado', [
      `El equipo de soporte de TrasterOS ha cambiado el email con el que entras a tu cuenta a ${email}.`,
      `Motivo: ${meta.reason ?? '—'}`,
      'Si no lo has pedido, escríbenos desde Soporte en tu panel o responde a este correo cuanto antes.',
    ]);
    await this.trace(tenantId, userId, 'admin.user.email_changed', meta, {
      reason: meta.reason ?? null,
      from: user.email,
      to: email,
      verificationSent: delivery.sent,
    });
  }

  /**
   * Traspasa la propiedad a otro usuario activo del tenant: él pasa a
   * propietario y los propietarios de ahora, a gestores. Avisa a los dos.
   */
  async transferOwnership(tenantId: string, userId: string, meta: ActionMeta): Promise<void> {
    await this.getTenant(tenantId);
    const target = await this.getUser(tenantId, userId);
    if (!target.isActive) {
      throw new BadRequestException({
        code: 'user_inactive',
        message: 'El usuario está desactivado: reactívalo antes.',
      });
    }
    if (target.role === 'owner') {
      throw new BadRequestException({
        code: 'already_owner',
        message: 'Ese usuario ya es propietario.',
      });
    }
    const owners = await this.admin.user.findMany({
      where: { tenantId, role: 'owner', isActive: true },
      select: { id: true, email: true, fullName: true },
    });
    await this.admin.$transaction([
      this.admin.user.updateMany({
        where: { tenantId, role: 'owner', id: { not: userId } },
        data: { role: 'manager' },
      }),
      // El propietario lo ve todo: sin rol a medida ni locales asignados.
      this.admin.user.update({
        where: { id: userId },
        data: { role: 'owner', tenantRoleId: null },
      }),
      this.admin.userFacility.deleteMany({ where: { userId } }),
    ]);
    // Cambia su rol: las sesiones abiertas deben pedir los permisos nuevos.
    for (const id of [userId, ...owners.map((o) => o.id)]) {
      await this.sessions.revokeAllForUser({
        tenantId,
        userId: id,
        reason: 'logout_all',
        keepDevices: true,
      });
    }
    await this.notice(
      tenantId,
      target.email,
      'Ahora eres el propietario de la cuenta en TrasterOS',
      [
        `El equipo de soporte de TrasterOS te ha hecho propietario de la cuenta. Vuelve a entrar para ver todas las opciones.`,
        `Motivo: ${meta.reason ?? '—'}`,
      ],
    );
    for (const o of owners) {
      await this.notice(tenantId, o.email, 'La propiedad de tu cuenta en TrasterOS ha cambiado', [
        `El equipo de soporte de TrasterOS ha traspasado la propiedad de la cuenta a ${target.fullName} (${target.email}). Tú sigues con acceso como gestor.`,
        `Motivo: ${meta.reason ?? '—'}`,
        'Si no lo esperabas, escríbenos desde Soporte en tu panel.',
      ]);
    }
    await this.trace(tenantId, userId, 'admin.user.ownership_transferred', meta, {
      reason: meta.reason ?? null,
      previousOwners: owners.map((o) => o.email),
      newOwner: target.email,
    });
  }
}
