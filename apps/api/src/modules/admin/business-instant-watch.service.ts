import { Injectable, Logger } from '@nestjs/common';

import { formatEurGrouped } from '../../common/format';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminBusinessService } from './admin-business.service';
import { claimAlert } from './alert-state';
import { ChatAlertsService, oneLine } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

const KIND = 'business_now';
/** Mientras siga igual no se repite en un mes. */
const REPEAT_MINUTES = 30 * 24 * 60;

interface Item {
  id: string;
  line: string;
  link: string;
  /** Ya tiene su notificación en la campana (el contracargo). */
  inPanel?: boolean;
}

/**
 * Lo del negocio que no puede esperar al resumen del lunes: un cliente grande
 * en riesgo, un contracargo o una caída del MRR. Apagado salvo que el super
 * admin lo encienda; usa los umbrales de los avisos de negocio.
 */
@Injectable()
export class BusinessInstantWatchService {
  private readonly logger = new Logger(BusinessInstantWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly business: AdminBusinessService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
  ) {}

  async check(): Promise<{ lines: string[] }> {
    const settings = await this.admin.platformAlertSettings.findFirst({
      select: { businessInstantEnabled: true, businessInstantSince: true },
    });
    if (!settings?.businessInstantEnabled) return { lines: [] };

    const { alerts } = await this.business.businessAlerts();
    const items: Item[] = alerts
      .filter((a) => a.kind === 'mrr_drop' || a.kind === 'big_tenant_at_risk')
      .map((a) => ({
        id: `${a.kind}:${a.tenantId ?? ''}`,
        line: oneLine(`${a.title}. ${a.detail}`),
        link: a.tenantId ? `/admin/tenants/${a.tenantId}` : '/admin/metrics',
      }));
    // Lo que ha dejado de pasar se olvida: si vuelve, es una novedad.
    await this.admin.securityAlertState.deleteMany({
      where: {
        kind: KIND,
        identifier: { notIn: items.map((i) => i.id) },
        NOT: { identifier: { startsWith: 'chargeback:' } },
      },
    });
    const disputes = await this.admin.tenantSubscriptionPayment.findMany({
      where: { disputedAt: { gte: settings.businessInstantSince ?? new Date() } },
      select: { id: true, tenantId: true, amount: true, tenant: { select: { name: true } } },
    });
    items.push(
      ...disputes.map((d) => ({
        id: `chargeback:${d.id}`,
        line: `Contracargo de ${oneLine(d.tenant.name)}: ${formatEurGrouped(Number(d.amount))}`,
        link: `/admin/tenants/${d.tenantId}`,
        inPanel: true,
      })),
    );

    const fresh: Item[] = [];
    for (const item of items) {
      // El contracargo es un hecho: una sola vez.
      const minutes = item.inPanel ? 10 * 365 * 24 * 60 : REPEAT_MINUTES;
      if (await claimAlert(this.admin, KIND, item.id, minutes)) fresh.push(item);
    }
    if (fresh.length > 0) await this.notify(fresh);
    return { lines: fresh.map((f) => f.line) };
  }

  private async notify(items: Item[]): Promise<void> {
    const title =
      items.length === 1 ? 'Algo importante del negocio' : `${items.length} avisos del negocio`;
    const link = items.length === 1 ? items[0]!.link : '/admin/metrics';
    const url = this.chat.panelUrl(link);
    const warn = (what: string) => (err: unknown) => {
      this.logger.warn(`Aviso de negocio ${what}: ${(err as Error).message}`);
    };
    const forPanel = items.filter((i) => !i.inPanel);
    if (forPanel.length > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'business.alert',
            title,
            body: forPanel.map((i) => i.line).join('\n'),
            link,
          },
        })
        .catch(warn('en el panel'));
    }
    const lines = items.map((i) => i.line);
    await this.chat
      .send(`📉 ${title}\n${lines.join('\n')}\n${url}`, 'business')
      .catch(warn('por chat'));
    await this.platformAlerts
      .emailAdmins({
        kind: 'business',
        subject: `[TrasterOS] ${items.length === 1 ? lines[0]!.slice(0, 150) : title}`,
        html: `<ul>${items
          .map(
            (i) =>
              `<li><a href="${escapeHtml(this.chat.panelUrl(i.link))}">${escapeHtml(i.line)}</a></li>`,
          )
          .join('')}</ul>`,
        text: `${lines.join('\n')}\n\n${url}`,
      })
      .catch(warn('por correo'));
  }
}
