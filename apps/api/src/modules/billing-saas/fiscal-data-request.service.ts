import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FISCAL_DATA_REQUEST_COOLDOWN_DAYS,
  platformEmailShell,
  type FiscalDataRequestResultDto,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { tenantFiscalDataMissing } from './tenant-fiscal-data';

import type { Env } from '../../config/env.schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const TYPE_PREFIX = 'fiscal_data_request:';

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * «Pedir datos» desde «Facturas emitidas → Para revisar»: correo a los
 * propietarios con un enlace a sus datos de facturación, para que su factura
 * de suscripción salga completa. Como mucho uno cada 3 días por tenant.
 */
@Injectable()
export class FiscalDataRequestService {
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    config: ConfigService<Env, true>,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  async request(tenantId: string, now = new Date()): Promise<FiscalDataRequestResultDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, status: true, deletedAt: true, billingEmail: true },
    });
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    if (tenant.deletedAt || tenant.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_not_live',
        message: 'Está dado de baja o anonimizado: no se le piden datos.',
      });
    }
    const missing = await tenantFiscalDataMissing(this.admin, tenantId);
    if (missing.length === 0) {
      throw new BadRequestException({
        code: 'nothing_missing',
        message: 'Ya tiene completos sus datos de facturación.',
      });
    }
    const last = await this.admin.tenantLifecycleEmail.findFirst({
      where: {
        tenantId,
        type: { startsWith: TYPE_PREFIX },
        sentAt: { gt: new Date(now.getTime() - FISCAL_DATA_REQUEST_COOLDOWN_DAYS * DAY_MS) },
      },
      orderBy: { sentAt: 'desc' },
      select: { sentAt: true },
    });
    if (last) {
      const when = last.sentAt.toLocaleString('es-ES', {
        timeZone: 'Europe/Madrid',
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
      });
      throw new ConflictException({
        code: 'fiscal_data_recently_requested',
        message: `Ya se le pidieron el ${when}. Podrás volver a pedirlos pasados ${FISCAL_DATA_REQUEST_COOLDOWN_DAYS} días.`,
      });
    }
    const owners = await this.admin.user.findMany({
      where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
      select: { email: true },
    });
    const to = [
      ...new Set(
        [...owners.map((o) => o.email), tenant.billingEmail]
          .filter((e): e is string => !!e)
          .map((e) => e.toLowerCase()),
      ),
    ];
    if (to.length === 0) {
      throw new ConflictException({
        code: 'no_recipients',
        message: 'No tiene propietarios con el email verificado ni email de facturación.',
      });
    }
    const link = `${this.webBaseUrl}/settings/saas-billing?datos=1#datos-facturacion`;
    const lines = [
      'Hola,',
      `Para emitir las facturas de la suscripción de ${tenant.name} a TrasterOS nos faltan estos datos de facturación: ${missing.join(', ')}.`,
      'Complétalos en Ajustes → Suscripción → Datos de facturación (te lleva el botón). En cuanto los tengamos, emitiremos la factura que falta.',
    ];
    const button = 'Completar mis datos';
    const html = platformEmailShell(
      lines.map((l) => `<p style="margin:0 0 12px">${escapeHtml(l)}</p>`).join('') +
        `<p style="margin:20px 0 4px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${button}</a></p>`,
    );
    const text = `${lines.join('\n\n')}\n\n${button}: ${link}`;
    // Se reserva antes de enviar (dos clics a la vez = un correo).
    const type = `${TYPE_PREFIX}${now.toISOString()}`;
    await this.admin.tenantLifecycleEmail.create({ data: { tenantId, type, sentAt: now } });
    let delivered = 0;
    for (const address of to) {
      try {
        const res = await this.email.sendRendered({
          to: address,
          kind: 'saas_invoice',
          aboutTenantId: tenantId,
          subject: 'Faltan tus datos de facturación para la factura de TrasterOS',
          html,
          text,
        });
        if (!res.suppressed) delivered += 1;
      } catch {
        // Se cuenta abajo.
      }
    }
    if (delivered === 0) {
      await this.admin.tenantLifecycleEmail
        .delete({ where: { tenantId_type: { tenantId, type } } })
        .catch(() => undefined);
      throw new ConflictException({
        code: 'email_not_sent',
        message: 'No se ha podido enviar el correo (direcciones bloqueadas o fallo del envío).',
      });
    }
    return { recipients: delivered, missing };
  }
}
