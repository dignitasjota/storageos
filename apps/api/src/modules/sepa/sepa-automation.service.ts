import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  earliestCollectionDate,
  nextSepaBusinessDay,
  sepaMandateExpiresOn,
} from '@storageos/shared';

import { claimDailyCronRun } from '../../common/cron-claim';
import { cronProblem } from '../../common/cron-run-context';
import { formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { UNAPPLIED_DEBIT_ITEM } from '../../common/sepa-remittance-guard';
import { afterId, sweep } from '../../common/sweep';
import { tenantHasFeature } from '../../common/tenant-features';
import { OPERATING_TENANT } from '../../common/tenant-suspension';
import { claimAlert } from '../admin/alert-state';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';

import { SepaService } from './sepa.service';

import type { Prisma } from '@storageos/database';

const DAY_MS = 86_400_000;
/** Días tras la fecha de cobro para avisar de una remesa sin confirmar. */
const STALE_AFTER_DAYS = 3;
/** Tiempo tras registrar una remesa para avisar de que se quedó a medias. */
const INCOMPLETE_AFTER_MS = 3_600_000;
/** Cada cuánto se recuerdan los adeudos cobrados sin aplicar que nadie resuelve. */
const UNAPPLIED_REMINDER_DAYS = 7;
/** El repaso no pasa a la misma hora exacta: con media jornada de margen no salta un día. */
const UNAPPLIED_REMINDER_MINUTES = (UNAPPLIED_REMINDER_DAYS * 24 - 12) * 60;
/** Antelación del aviso de que un mandato caduca. */
const MANDATE_NOTICE_DAYS = 60;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function customerName(c: {
  customerType: string;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}): string {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Lo que hacen solas las remesas SEPA: la remesa mensual (el día elegido, sin
 * confirmar, para que el equipo la suba al banco), el aviso de las remesas que
 * siguen sin confirmar pasada su fecha o se registraron a medias, el recordatorio
 * de los adeudos cobrados sin aplicar y el aviso de los mandatos que caducan.
 */
@Injectable()
export class SepaAutomationService {
  private readonly logger = new Logger(SepaAutomationService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly sepa: SepaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('40 7 * * *', { name: 'sepa.automation', timeZone: 'Europe/Madrid' })
  async cron(): Promise<void> {
    if (!(await claimDailyCronRun(this.admin, 'sepa.automation'))) return;
    for (const job of [
      () => this.autoPrepareAll(),
      () => this.notifyStale(),
      () => this.notifyUnapplied(),
      () => this.notifyExpiringMandates(),
    ]) {
      await job().catch((err: unknown) =>
        cronProblem(this.logger, `[sepa] automatización: ${(err as Error).message}`),
      );
    }
  }

  /**
   * La remesa del mes: a partir del día elegido, una vez al mes, con todo lo
   * domiciliable y la primera fecha de cobro que respeta el preaviso. Queda
   * sin confirmar: el equipo descarga el fichero y lo sube a su banco.
   */
  async autoPrepareAll(now = new Date()): Promise<{ prepared: number }> {
    const rows = await this.admin.sepaSettings.findMany({
      where: { enabled: true, autoPrepare: true, tenant: OPERATING_TENANT },
      select: {
        tenantId: true,
        autoPrepareDay: true,
        lastAutoPreparedMonth: true,
        tenant: { select: { timezone: true } },
      },
    });
    let prepared = 0;
    for (const s of rows) {
      const tz = s.tenant.timezone ?? 'Europe/Madrid';
      const today = day(todayInTimezone(tz, now));
      const month = today.slice(0, 7);
      // Si el día elegido el servidor estaba parado, se prepara después.
      if (Number(today.slice(8, 10)) < s.autoPrepareDay || s.lastAutoPreparedMonth === month) {
        continue;
      }
      // Sin la función no podría gestionarla y los inquilinos ya estarían avisados.
      if (!(await tenantHasFeature(this.admin, s.tenantId, 'sepa'))) continue;
      const claimed = await this.admin.sepaSettings.updateMany({
        where: {
          tenantId: s.tenantId,
          OR: [{ lastAutoPreparedMonth: null }, { lastAutoPreparedMonth: { not: month } }],
        },
        data: { lastAutoPreparedMonth: month },
      });
      if (claimed.count === 0) continue;
      try {
        const preview = await this.sepa.previewRemittance(s.tenantId);
        if (preview.eligible.length === 0) continue;
        const collectionDate = nextSepaBusinessDay(
          earliestCollectionDate(preview.prenoticeDays, todayInTimezone('Europe/Madrid', now)),
        );
        const label = new Date(`${today}T12:00:00Z`).toLocaleDateString('es-ES', {
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC',
        });
        const r = await this.sepa.createRemittance({
          tenantId: s.tenantId,
          userId: null,
          autoPrepared: true,
          input: { name: `Remesa de ${label}`, collectionDate },
        });
        prepared++;
        await this.notifications
          .create(s.tenantId, {
            type: 'sepa.remittance_prepared',
            title: `Remesa SEPA preparada: ${r.itemCount} ${plural(r.itemCount, 'adeudo', 'adeudos')} (${formatEur(r.total)})`,
            body: `Se cobra el ${formatDateLong(new Date(`${collectionDate}T12:00:00Z`), 'UTC')}. Descarga el fichero, súbelo a tu banco y registra el resultado cuando se cobre. Los inquilinos ya tienen el preaviso.`,
            link: `/sepa-remittances/${r.id}`,
          })
          .catch(() => undefined);
      } catch (err) {
        const message = (err as { response?: { message?: string } }).response?.message;
        cronProblem(
          this.logger,
          `[sepa] remesa automática (${s.tenantId}): ${(err as Error).message}`,
        );
        await this.notifications
          .create(s.tenantId, {
            type: 'sepa.remittance_auto_failed',
            title: 'No se ha podido preparar la remesa SEPA del mes',
            body: message ?? 'Prepárala a mano desde Remesas SEPA.',
            link: '/sepa-remittances',
          })
          .catch(() => undefined);
      }
    }
    return { prepared };
  }

  /**
   * Remesas que alguien tiene que cerrar: las que siguen sin confirmar unos días
   * después de su fecha de cobro y las registradas a medias (sus facturas quedan
   * congeladas: ni vencen, ni se reclaman, ni entran en otra). Un aviso.
   */
  async notifyStale(now = new Date()): Promise<{ notified: number }> {
    const limit = new Date(`${day(new Date(now.getTime() - STALE_AFTER_DAYS * DAY_MS))}T00:00:00Z`);
    let notified = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'remesas sin registrar',
        page: (after, take) =>
          this.admin.sepaRemittance.findMany({
            where: {
              ...afterId(after),
              status: 'generated',
              staleNotifiedAt: null,
              collectionDate: { lt: limit },
            },
            select: { id: true, tenantId: true, name: true, collectionDate: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (r) => {
        const { count } = await this.admin.sepaRemittance.updateMany({
          where: { id: r.id, staleNotifiedAt: null },
          data: { staleNotifiedAt: now },
        });
        if (count === 0) return;
        notified++;
        await this.notifications
          .create(r.tenantId, {
            type: 'sepa.remittance_unconfirmed',
            title: `La remesa «${r.name}» sigue sin registrar`,
            body: `Se cobraba el ${formatDateLong(r.collectionDate, 'UTC')}. Si el banco la cobró, registra el resultado (o sube su respuesta); si no se presentó, cancélala para volver a domiciliar esas facturas.`,
            link: `/sepa-remittances/${r.id}`,
          })
          .catch(() => undefined);
      },
    );
    return { notified: notified + (await this.notifyIncomplete(now)) };
  }

  /** Confirmadas hace más de una hora con adeudos aún pendientes. */
  private async notifyIncomplete(now: Date): Promise<number> {
    const { confirmedAt } = this.admin.sepaRemittance.fields;
    const where = {
      status: 'confirmed',
      confirmedAt: { lt: new Date(now.getTime() - INCOMPLETE_AFTER_MS) },
      items: { some: { status: 'pending' } },
      // El aviso anterior a registrarla era por seguir sin confirmar: no cuenta.
      OR: [{ staleNotifiedAt: null }, { staleNotifiedAt: { lt: confirmedAt } }],
    } satisfies Prisma.SepaRemittanceWhereInput;
    let notified = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'remesas registradas a medias',
        page: (after, take) =>
          this.admin.sepaRemittance.findMany({
            where: { ...where, ...afterId(after) },
            select: {
              id: true,
              tenantId: true,
              name: true,
              _count: { select: { items: { where: { status: 'pending' } } } },
            },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (r) => {
        const { count } = await this.admin.sepaRemittance.updateMany({
          where: { id: r.id, tenantId: r.tenantId, ...where },
          data: { staleNotifiedAt: now },
        });
        if (count === 0) return;
        notified++;
        const n = r._count.items;
        await this.notifications
          .create(r.tenantId, {
            type: 'sepa.remittance_incomplete',
            title: `La remesa «${r.name}» se registró a medias`,
            body: `${n} ${plural(n, 'adeudo sigue', 'adeudos siguen')} por registrar y sus facturas no se reclaman ni entran en otra remesa. Ábrela y pulsa «Terminar de registrar».`,
            link: `/sepa-remittances/${r.id}`,
          })
          .catch(() => undefined);
      },
    );
    return notified;
  }

  /**
   * Adeudos que el banco cobró y siguen sin aplicar ni resolver: sus facturas
   * no se reclaman mientras tanto. Un aviso por negocio con todos, cada 7 días
   * (el primero, 7 después del que salió al registrar la remesa), hasta que no
   * quede ninguno.
   */
  async notifyUnapplied(now = new Date()): Promise<{ notified: number }> {
    const items = await this.admin.sepaRemittanceItem.findMany({
      where: {
        ...UNAPPLIED_DEBIT_ITEM,
        // Un negocio parado (suspendido, de baja o en solo lectura) no puede resolverlos.
        tenant: OPERATING_TENANT,
      },
      select: {
        tenantId: true,
        amount: true,
        remittance: { select: { id: true, name: true, confirmedAt: true } },
      },
    });
    const byTenant = new Map<string, typeof items>();
    for (const i of items) {
      const list = byTenant.get(i.tenantId);
      if (list) list.push(i);
      else byTenant.set(i.tenantId, [i]);
    }
    const since = now.getTime() - UNAPPLIED_REMINDER_MINUTES * 60_000;
    let notified = 0;
    for (const [tenantId, list] of byTenant) {
      const waiting = list.some((i) => (i.remittance.confirmedAt?.getTime() ?? 0) <= since);
      if (!waiting) continue;
      // La reserva vive en la base de datos: no se repite entre réplicas.
      if (!(await claimAlert(this.admin, 'sepa_unapplied', tenantId, UNAPPLIED_REMINDER_MINUTES))) {
        continue;
      }
      notified++;
      const n = list.length;
      const total = list.reduce((s, i) => s + i.amount, 0) / 100;
      const remittances = new Map(list.map((i) => [i.remittance.id, i.remittance.name]));
      const names = [...remittances.values()].slice(0, 3).map((name) => `«${name}»`);
      const more = remittances.size > 3 ? ` y ${remittances.size - 3} más` : '';
      await this.notifications
        .create(tenantId, {
          type: 'sepa.item_unapplied',
          title: `${n} ${plural(n, 'adeudo SEPA cobrado sigue', 'adeudos SEPA cobrados siguen')} sin aplicar (${formatEur(total)})`,
          body: `${plural(remittances.size, 'Remesa', 'Remesas')} ${names.join(', ')}${more}. Mientras sigan así, no se reclaman sus facturas ni se cobran otra vez. Aplícalos a su factura o, si has devuelto el dinero, márcalos como resueltos.`,
          link:
            remittances.size === 1
              ? `/sepa-remittances/${[...remittances.keys()][0]!}`
              : '/sepa-remittances',
        })
        .catch((err: unknown) =>
          cronProblem(
            this.logger,
            `[sepa] adeudos sin aplicar (${tenantId}): ${(err as Error).message}`,
          ),
        );
    }
    return { notified };
  }

  /**
   * Mandatos firmados que caducan en los próximos 60 días (36 meses sin
   * ningún adeudo): un aviso por negocio con los nuevos, una vez por fecha.
   */
  async notifyExpiringMandates(now = new Date()): Promise<{ notified: number }> {
    const today = day(todayInTimezone('Europe/Madrid', now));
    const limit = day(
      new Date(new Date(`${today}T00:00:00Z`).getTime() + MANDATE_NOTICE_DAYS * DAY_MS),
    );
    const mandates = await this.admin.sepaMandate.findMany({
      where: { status: 'active', signatureStatus: { in: ['signed', 'external'] } },
      select: {
        id: true,
        tenantId: true,
        customerId: true,
        signedAt: true,
        lastCollectedAt: true,
        expiryNotifiedFor: true,
        customer: {
          select: { customerType: true, firstName: true, lastName: true, companyName: true },
        },
      },
    });
    const byTenant = new Map<string, { customerId: string; name: string; expiresOn: string }[]>();
    for (const m of mandates) {
      const expiresOn = sepaMandateExpiresOn(
        m.lastCollectedAt ? day(m.lastCollectedAt) : null,
        day(m.signedAt),
      );
      if (expiresOn <= today || expiresOn > limit) continue;
      if (m.expiryNotifiedFor && day(m.expiryNotifiedFor) === expiresOn) continue;
      const date = new Date(`${expiresOn}T00:00:00Z`);
      const { count } = await this.admin.sepaMandate.updateMany({
        where: {
          id: m.id,
          OR: [{ expiryNotifiedFor: null }, { expiryNotifiedFor: { not: date } }],
        },
        data: { expiryNotifiedFor: date },
      });
      if (count === 0) continue;
      const list = byTenant.get(m.tenantId) ?? [];
      list.push({ customerId: m.customerId, name: customerName(m.customer), expiresOn });
      byTenant.set(m.tenantId, list);
    }
    for (const [tenantId, list] of byTenant) {
      list.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
      const names = list
        .slice(0, 3)
        .map((x) => `${x.name} (${formatDateLong(new Date(`${x.expiresOn}T12:00:00Z`), 'UTC')})`)
        .join(', ');
      const more = list.length > 3 ? ` y ${list.length - 3} más` : '';
      await this.notifications
        .create(tenantId, {
          type: 'sepa.mandates_expiring',
          title: `${list.length} ${plural(list.length, 'mandato SEPA caduca', 'mandatos SEPA caducan')} pronto`,
          body: `${names}${more}. Un mandato caduca si pasan 36 meses sin ningún adeudo: preséntalo en una remesa antes de esa fecha o pide uno nuevo.`,
          link:
            list.length === 1
              ? `/customers/${list[0]!.customerId}?tab=payments`
              : '/sepa-remittances',
        })
        .catch(() => undefined);
    }
    return { notified: [...byTenant.values()].reduce((s, l) => s + l.length, 0) };
  }
}
