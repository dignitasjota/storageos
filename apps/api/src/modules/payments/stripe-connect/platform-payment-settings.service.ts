import { Injectable, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { applicationFeeEffectivePct } from '@storageos/shared';

import { csvCell } from '../../../common/csv';
import { currentMonth, formatEur, zonedMonthStart } from '../../../common/format';
import {
  DOMAIN_EVENTS,
  type PlatformFeeRefundFailedPayload,
} from '../../automations/domain-events';
import { PrismaAdminService } from '../../database/prisma-admin.service';

import type { Prisma } from '@storageos/database';
import type {
  ApplicationFeeReportDto,
  PlatformPaymentSettingsDto,
  TenantApplicationFeeDto,
  UpdatePlatformPaymentSettingsInput,
} from '@storageos/shared';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Comisión de la plataforma sobre los cobros de Stripe de los tenants. */
@Injectable()
export class PlatformPaymentSettingsService {
  constructor(private readonly admin: PrismaAdminService) {}

  private async row() {
    return (
      (await this.admin.platformPaymentSettings.findFirst()) ??
      (await this.admin.platformPaymentSettings.create({ data: {} }))
    );
  }

  async applicationFeePct(): Promise<number> {
    return Number((await this.row()).applicationFeePct);
  }

  /** Comisión que se aplica a un tenant: la suya si la tiene, si no la general. */
  async applicationFeePctFor(tenantId: string): Promise<number> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { applicationFeePct: true },
    });
    return tenant?.applicationFeePct != null
      ? Number(tenant.applicationFeePct)
      : this.applicationFeePct();
  }

  /** Comisión propia de un tenant (null = usa la general). */
  async tenantFeePct(tenantId: string): Promise<number | null> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { applicationFeePct: true },
    });
    return tenant?.applicationFeePct != null ? Number(tenant.applicationFeePct) : null;
  }

  /** Tenants con una comisión propia. */
  async listTenantFees(): Promise<TenantApplicationFeeDto[]> {
    const rows = await this.admin.tenant.findMany({
      where: { applicationFeePct: { not: null }, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        applicationFeePct: true,
        cardProvider: true,
        stripeAccount: { select: { chargesEnabled: true } },
      },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => ({
      tenantId: r.id,
      tenantName: r.name,
      tenantSlug: r.slug,
      applicationFeePct: Number(r.applicationFeePct),
      chargesWithStripe: r.cardProvider === 'stripe' && Boolean(r.stripeAccount?.chargesEnabled),
    }));
  }

  /** Fija o quita (null) la comisión propia de un tenant. */
  async setTenantFee(tenantId: string, pct: number | null): Promise<TenantApplicationFeeDto[]> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    await this.admin.tenant.update({ where: { id: tenantId }, data: { applicationFeePct: pct } });
    return this.listTenantFees();
  }

  /**
   * Comisión que se ha quedado la plataforma en los cobros con tarjeta de los
   * tenants (Stripe Connect), por mes en hora de España, y los tenants que más
   * han dejado. Neta de lo devuelto: un reembolso devuelve su parte de la
   * comisión (`application_fee_refunded`); un contracargo no la devuelve, así
   * que el cobro sigue contando aunque ya no esté cobrado. No cuenta el negocio
   * propio de la plataforma (no es un ingreso).
   */
  async feeReport(months = 12): Promise<ApplicationFeeReportDto> {
    return (await this.feeData(months)).report;
  }

  /**
   * El informe en CSV (mejora 7): una fila por tenant y mes con lo cobrado con
   * tarjeta, la comisión neta y el porcentaje efectivo, y una fila «TOTAL» por
   * mes. Separador `;`, coma decimal y BOM (Excel en español).
   */
  async feeReportCsv(months = 12): Promise<{ filename: string; body: string }> {
    const { report, detail } = await this.feeData(months);
    const rows: (string | number | null)[][] = [
      ['Mes', 'Tenant', 'Cobrado con tarjeta (€)', 'Comisión neta (€)', 'Comisión efectiva (%)'],
    ];
    for (const m of report.months) {
      const ofMonth = detail
        .filter((d) => d.month === m.month)
        .sort((a, b) => b.fee - a.fee || a.tenantName.localeCompare(b.tenantName));
      if (ofMonth.length === 0) continue;
      for (const d of ofMonth) {
        rows.push([
          m.month,
          d.tenantName,
          d.collected,
          d.fee,
          applicationFeeEffectivePct(d.fee, d.collected),
        ]);
      }
      rows.push([m.month, 'TOTAL', m.collected, m.fee, m.effectivePct]);
    }
    const first = report.months[0]?.month ?? '';
    const last = report.months[report.months.length - 1]?.month ?? '';
    return {
      filename: `comisiones-${first}-${last}.csv`,
      body: `${String.fromCharCode(0xfeff)}${rows.map((r) => r.map(csvCell).join(';')).join('\n')}\n`,
    };
  }

  /**
   * Comisión que se ha quedado la plataforma en los cobros con tarjeta de los
   * tenants (Stripe Connect), por mes en hora de España y por tenant. Neta de
   * lo devuelto: un reembolso devuelve su parte de la comisión
   * (`application_fee_refunded`, que cuadra el aviso `application_fee.refunded`
   * de Stripe); un contracargo no la devuelve, así que el cobro sigue contando.
   * «Cobrado» es lo cobrado en esos cobros neto de reembolsos (un contracargo
   * cuenta como cobrado: la comisión se mantiene). No cuenta el negocio propio.
   */
  private async feeData(months: number): Promise<{
    report: ApplicationFeeReportDto;
    detail: { month: string; tenantName: string; fee: number; collected: number }[];
  }> {
    const n = Math.min(Math.max(Math.trunc(months) || 12, 1), 36);
    const current = currentMonth().key;
    const [cy, cm] = current.split('-').map(Number) as [number, number];
    const keys: string[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(cy, cm - 1 - i, 1));
      keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    const [fy, fm] = keys[0]!.split('-').map(Number) as [number, number];
    const since = zonedMonthStart(fy, fm);
    const billing = await this.admin.platformBillingSettings.findFirst({
      select: { ownTenantId: true },
    });
    const own = billing?.ownTenantId ?? null;
    const rows = await this.admin.$queryRaw<
      {
        month: string;
        tenant_id: string;
        name: string;
        fee: number;
        collected: number;
        charges: number;
      }[]
    >`
      SELECT to_char(timezone('Europe/Madrid', p.paid_at), 'YYYY-MM') AS month,
             p.tenant_id, t.name,
             COALESCE(SUM(p.application_fee_amount - p.application_fee_refunded), 0)::float AS fee,
             COALESCE(SUM(p.amount - p.refunded_amount), 0)::float AS collected,
             (COUNT(*) FILTER (WHERE p.application_fee_amount > p.application_fee_refunded))::int AS charges
      FROM payments p JOIN tenants t ON t.id = p.tenant_id
      WHERE p.application_fee_amount IS NOT NULL
        AND p.application_fee_amount > 0
        AND p.paid_at IS NOT NULL
        AND p.paid_at >= ${since}
        AND (${own}::uuid IS NULL OR p.tenant_id <> ${own}::uuid)
      GROUP BY 1, 2, 3`;
    const byMonth = new Map<string, { fee: number; collected: number; charges: number }>();
    const byTenant = new Map<
      string,
      { tenantName: string; fee: number; collected: number; byMonth: Record<string, number> }
    >();
    const detail: { month: string; tenantName: string; fee: number; collected: number }[] = [];
    for (const r of rows) {
      const m = byMonth.get(r.month) ?? { fee: 0, collected: 0, charges: 0 };
      m.fee += r.fee;
      m.collected += r.collected;
      m.charges += r.charges;
      byMonth.set(r.month, m);
      const t = byTenant.get(r.tenant_id) ?? {
        tenantName: r.name,
        fee: 0,
        collected: 0,
        byMonth: {},
      };
      t.fee += r.fee;
      t.collected += r.collected;
      t.byMonth[r.month] = round2((t.byMonth[r.month] ?? 0) + r.fee);
      byTenant.set(r.tenant_id, t);
      detail.push({
        month: r.month,
        tenantName: r.name,
        fee: round2(r.fee),
        collected: round2(r.collected),
      });
    }
    const list: ApplicationFeeReportDto['months'] = keys.map((key) => {
      const m = byMonth.get(key);
      const fee = round2(m?.fee ?? 0);
      const collected = round2(m?.collected ?? 0);
      return {
        month: key,
        fee,
        charges: m?.charges ?? 0,
        collected,
        effectivePct: applicationFeeEffectivePct(fee, collected),
      };
    });
    const tenants = [...byTenant.entries()]
      .map(([tenantId, t]) => {
        const fee = round2(t.fee);
        const collected = round2(t.collected);
        return {
          tenantId,
          tenantName: t.tenantName,
          fee,
          collected,
          effectivePct: applicationFeeEffectivePct(fee, collected),
          byMonth: t.byMonth,
        };
      })
      .sort((a, b) => b.fee - a.fee || a.tenantName.localeCompare(b.tenantName));
    const total = round2(list.reduce((sum, m) => sum + m.fee, 0));
    const collected = round2(list.reduce((sum, m) => sum + m.collected, 0));
    return {
      report: {
        months: list,
        topTenants: tenants
          .filter((t) => t.fee > 0)
          .slice(0, 10)
          .map((t) => ({ tenantId: t.tenantId, tenantName: t.tenantName, fee: t.fee })),
        tenants,
        total,
        collected,
        effectivePct: applicationFeeEffectivePct(total, collected),
      },
      detail,
    };
  }

  /**
   * Reembolso cuya comisión no se pudo devolver en Stripe: el super admin tiene
   * que devolverla a mano (o decidir quedársela).
   */
  @OnEvent(DOMAIN_EVENTS.platform_fee_refund_failed, { async: true, promisify: true })
  async onFeeRefundFailed(p: PlatformFeeRefundFailedPayload): Promise<void> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: p.tenantId },
      select: { name: true },
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_fee.refund_failed',
          title: 'Comisión sin devolver en un reembolso',
          body: `Se devolvió un cobro con tarjeta de ${tenant?.name ?? 'un tenant'}, pero Stripe no devolvió la comisión de la plataforma (${formatEur(p.amount)}). Devuélvela desde el panel de Stripe (Connect → Comisiones) si corresponde.`,
          link: `/admin/tenants/${p.tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  async get(): Promise<PlatformPaymentSettingsDto> {
    // Tenants que cobran la tarjeta con su Stripe ahora mismo: los únicos cuyos
    // cobros llevan comisión.
    const charging = {
      deletedAt: null,
      cardProvider: 'stripe',
      stripeAccount: { chargesEnabled: true },
    } satisfies Prisma.TenantWhereInput;
    const [row, connectedTenants, generalFeeTenants] = await Promise.all([
      this.row(),
      this.admin.tenant.count({ where: charging }),
      this.admin.tenant.count({ where: { ...charging, applicationFeePct: null } }),
    ]);
    return {
      applicationFeePct: Number(row.applicationFeePct),
      connectedTenants,
      generalFeeTenants,
    };
  }

  async update(input: UpdatePlatformPaymentSettingsInput): Promise<PlatformPaymentSettingsDto> {
    const row = await this.row();
    await this.admin.platformPaymentSettings.update({
      where: { id: row.id },
      data: { applicationFeePct: input.applicationFeePct },
    });
    return this.get();
  }
}
