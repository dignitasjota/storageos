import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { linkSecrets } from '../../common/crypto/link-keys';
import { applyMarketingOptOutByEmail } from '../../common/marketing/opt-out';
import {
  optOutPlatformNews,
  platformNewsOptOutOf,
} from '../../common/marketing/platform-news-opt-out';
import {
  maskEmail,
  parseUnsubscribeToken,
  unsubscribeKey,
} from '../../common/marketing/unsubscribe-token';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Env } from '../../config/env.schema';
import type { UnsubscribeInfoDto } from '@storageos/shared';

/**
 * Baja de las comunicaciones comerciales desde el enlace del correo (sin
 * sesión). El token identifica al cliente o lead y va firmado.
 */
@Injectable()
export class UnsubscribeService {
  private readonly logger = new Logger(UnsubscribeService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async info(token: string): Promise<UnsubscribeInfoDto> {
    const target = await this.resolve(token);
    return {
      tenantName: target.tenantName,
      email: maskEmail(target.email),
      unsubscribed: target.unsubscribed,
      audience: target.kind === 'u' ? 'platform' : 'tenant',
    };
  }

  /** Da de baja (idempotente). */
  async unsubscribe(token: string): Promise<UnsubscribeInfoDto> {
    const target = await this.resolve(token);
    if (!target.unsubscribed) {
      const now = new Date();
      if (target.kind === 'u') {
        // Baja única de las novedades y ofertas de TrasterOS, por dirección:
        // vale para todas las cuentas con ese email y para el resumen mensual.
        await optOutPlatformNews(this.admin, {
          email: target.email,
          source: 'unsubscribe_link',
          userId: target.id,
        });
      } else {
        // La baja va por email: la ficha del enlace y las demás con esa dirección.
        if (target.kind === 'c') {
          await this.admin.customer.update({
            where: { id: target.id },
            data: { marketingOptOutAt: now },
          });
        } else {
          await this.admin.lead.update({
            where: { id: target.id },
            data: { marketingOptOutAt: now },
          });
        }
        await applyMarketingOptOutByEmail(this.admin, target.tenantId, target.email, now);
      }
      await this.admin.auditLog
        .create({
          data: {
            tenantId: target.tenantId,
            userId: null,
            action:
              target.kind === 'u'
                ? 'user.platform_news_opted_out'
                : target.kind === 'c'
                  ? 'customer.marketing_opted_out'
                  : 'lead.marketing_opted_out',
            entityType: target.kind === 'u' ? 'User' : target.kind === 'c' ? 'Customer' : 'Lead',
            entityId: target.id,
            changes: { channel: 'unsubscribe_link' },
          },
        })
        .catch(() => undefined);
      this.logger.log(`[unsubscribe] ${target.kind}:${target.id} tenant=${target.tenantId}`);
    }
    return {
      tenantName: target.tenantName,
      email: maskEmail(target.email),
      unsubscribed: true,
      audience: target.kind === 'u' ? 'platform' : 'tenant',
    };
  }

  private async resolve(token: string): Promise<{
    kind: 'c' | 'l' | 'u';
    id: string;
    tenantId: string;
    tenantName: string;
    email: string;
    unsubscribed: boolean;
  }> {
    const parsed = parseUnsubscribeToken(unsubscribeKey(linkSecrets(this.config)), token);
    const notFound = new NotFoundException({
      code: 'unsubscribe_link_invalid',
      message: 'El enlace de baja no es válido',
    });
    if (!parsed) throw notFound;
    if (parsed.kind === 'u') {
      // Usuario del equipo de un tenant: baja de los anuncios comerciales de TrasterOS.
      const u = await this.admin.user.findFirst({
        where: { id: parsed.id },
        select: { tenantId: true, email: true },
      });
      if (!u?.email) throw notFound;
      return {
        kind: 'u',
        id: parsed.id,
        tenantId: u.tenantId,
        tenantName: 'TrasterOS',
        email: u.email,
        unsubscribed: !!(await platformNewsOptOutOf(this.admin, u.email)),
      };
    }
    if (parsed.kind === 'c') {
      const c = await this.admin.customer.findFirst({
        where: { id: parsed.id },
        select: {
          tenantId: true,
          email: true,
          marketingOptOutAt: true,
          tenant: { select: { name: true } },
        },
      });
      if (!c?.email) throw notFound;
      return {
        kind: 'c',
        id: parsed.id,
        tenantId: c.tenantId,
        tenantName: c.tenant.name,
        email: c.email,
        unsubscribed: !!c.marketingOptOutAt,
      };
    }
    const l = await this.admin.lead.findFirst({
      where: { id: parsed.id },
      select: {
        tenantId: true,
        email: true,
        marketingOptOutAt: true,
        tenant: { select: { name: true } },
      },
    });
    if (!l?.email) throw notFound;
    return {
      kind: 'l',
      id: parsed.id,
      tenantId: l.tenantId,
      tenantName: l.tenant.name,
      email: l.email,
      unsubscribed: !!l.marketingOptOutAt,
    };
  }
}
