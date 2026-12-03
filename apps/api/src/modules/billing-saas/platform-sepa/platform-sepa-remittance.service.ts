import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  isSepaMandateExpired,
  isValidCreditorId,
  nextSepaBusinessDay,
  PLATFORM_SEPA_MAX_PERIODS_PER_DEBIT,
  requiredPrenoticeDays,
} from '@storageos/shared';

import { formatDateLong, formatEur, todayInTimezone } from '../../../common/format';
import { toCents } from '../../../common/money';
import { assertCollectionDate } from '../../../common/sepa-mandate/collection-date';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { BillingSaasService } from '../billing-saas.service';
import { addMonthsUtc, chargeForPeriods } from '../platform-due';
import { PlatformDunningService } from '../platform-dunning.service';
import { promisePausesOn } from '../platform-payment-promises.service';
import { SaasAddonsService } from '../saas-addons.service';
import { subscriptionDueOf } from '../subscription-due.loader';

import {
  newRemittanceMessageId,
  parseInstallments,
  PlatformSepaDebitsService,
} from './platform-sepa-debits.service';

import type { Prisma } from '@storageos/database';
import type {
  ConfirmPlatformSepaRemittanceInput,
  CreatePlatformSepaRemittanceInput,
  PlatformSepaEligibleTenantDto,
  PlatformSepaExcludedReason,
  PlatformSepaInstallmentDto,
  PlatformSepaRemittanceDto,
  PlatformSepaRemittanceItemDto,
  PlatformSepaRemittancePreviewDto,
} from '@storageos/shared';

/**
 * Días de margen, además del preaviso pactado, para poder generar la remesa
 * antes del vencimiento (la fecha de cobro tiene que respetar el preaviso).
 */
const GRACE_DAYS_AHEAD = 5;
/** Días mínimos entre hoy y el cargo: uno para subir el fichero al banco. */
const MIN_BANK_LEAD_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Trunca a fecha (medianoche UTC) — consistencia con la columna `@db.Date`. */
function toDateOnly(d: Date): Date {
  return new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);
}

const iso = (d: Date): string => d.toISOString().slice(0, 10);

type MandateRow = {
  id: string;
  reference: string;
  ibanLast4: string;
  ibanEncrypted: string;
  bic: string | null;
  signedAt: Date;
  sequenceType: string;
  prenoticeDays: number | null;
};

interface EligibleCandidate {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  periodCovered: Date;
  amount: number;
  /** Cuotas que cubre (las vencidas van juntas, tope 3). */
  periods: number;
  installments: PlatformSepaInstallmentDto[];
  /** Cupón vigente aplicado (su uso se anota al confirmar). */
  coupon: { couponId: string; discount: number; periods: number } | null;
  mandate: MandateRow;
  /** Adeudos anteriores de este periodo: el reintento lleva otro EndToEndId. */
  retries: number;
  /** Estaba en solo lectura (una devolución lo devuelve ahí). */
  fromReadOnly: boolean;
}

interface Eligibility {
  candidates: EligibleCandidate[];
  withoutMandate: {
    tenantId: string;
    tenantName: string;
    pendingSignature?: boolean;
    expiredMandate?: boolean;
  }[];
  excluded: { tenantId: string; tenantName: string; reason: PlatformSepaExcludedReason }[];
}

/**
 * EndToEndId del adeudo (máx. 35 caracteres SEPA): slug, las últimas cifras
 * del id del tenant (dos tenants con el mismo principio de slug no coinciden) y
 * la fecha. Un reintento lleva `-R<n>`: así no se confunde con el cobro
 * devuelto al reanudar una confirmación.
 */
export function platformEndToEndId(
  slug: string,
  tenantId: string,
  periodCovered: Date,
  retries: number,
): string {
  const date = iso(periodCovered).replace(/-/g, '');
  const suffix = retries > 0 ? `-R${retries}` : '';
  const prefix = 'E2E-';
  const tid = tenantId
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-6)
    .toUpperCase();
  const cleanSlug = slug.replace(/[^A-Za-z0-9-]/g, '');
  const room = 35 - prefix.length - 1 - tid.length - 1 - date.length - suffix.length;
  return `${prefix}${cleanSlug.slice(0, Math.max(0, room))}-${tid}-${date}${suffix}`;
}

/** Una confirmación cortada a medias se puede reanudar pasado este tiempo. */
const RESUME_AFTER_MS = 5 * 60_000;
/** Días tras la fecha de cobro con la remesa sin confirmar antes de avisar. */
const STALE_AFTER_DAYS = 3;

/**
 * Remesa SEPA de PLATAFORMA: genera el pain.008 que domicilia la cuota de
 * los tenants en modo `billingMode='sepa'` y confirma su cobro reutilizando
 * `BillingSaasService.recordManualPayment` (misma extensión de periodo +
 * candado + dedup que ya usa el pago manual, sin reimplementar nada).
 */
@Injectable()
export class PlatformSepaRemittanceService {
  private readonly logger = new Logger(PlatformSepaRemittanceService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly saasAddons: SaasAddonsService,
    private readonly billingSaas: BillingSaasService,
    private readonly dunning: PlatformDunningService,
    private readonly debits: PlatformSepaDebitsService,
  ) {}

  /**
   * Preaviso pactado y primera fecha de cobro posible (hora de España). Con
   * mandatos, el mayor de los que firmaron (cada tenant tiene derecho al suyo).
   */
  private async prenotice(
    mandates?: { prenoticeDays: number | null }[],
  ): Promise<{ days: number; earliest: string }> {
    const s = await this.admin.platformSepaSettings.findFirst({ select: { prenoticeDays: true } });
    const days = requiredPrenoticeDays(s?.prenoticeDays ?? 5, mandates ?? []);
    const today = todayInTimezone('Europe/Madrid');
    // La primera fecha que respeta el preaviso y es día hábil SEPA, dejando
    // siempre al menos un día para subir el fichero al banco (con un preaviso
    // de 1 día, el cargo sería mañana y el banco ya no lo admitiría).
    const lead = Math.max(days, MIN_BANK_LEAD_DAYS);
    const earliest = nextSepaBusinessDay(
      new Date(today.getTime() + lead * DAY_MS).toISOString().slice(0, 10),
    );
    return { days, earliest };
  }

  /**
   * Caduca los mandatos que llevan 36 meses sin ningún adeudo presentado. Lo
   * hace la tarea diaria y la creación de una remesa (la vista previa solo lo
   * enseña: no escribe nada).
   */
  async expireMandates(now = new Date()): Promise<number> {
    const today = iso(todayInTimezone('Europe/Madrid', now));
    const active = await this.admin.platformSepaMandate.findMany({
      where: { status: 'active' },
      select: { id: true, lastCollectedAt: true, signedAt: true },
    });
    const expired = active.filter((m) =>
      isSepaMandateExpired(
        m.lastCollectedAt ? iso(m.lastCollectedAt) : null,
        iso(m.signedAt),
        today,
      ),
    );
    if (expired.length === 0) return 0;
    const { count } = await this.admin.platformSepaMandate.updateMany({
      where: { id: { in: expired.map((m) => m.id) }, status: 'active' },
      data: { status: 'expired', cancelledAt: now, cancelledBy: 'system' },
    });
    return count;
  }

  /**
   * Lo que se domicilia a un tenant: todas sus cuotas vencidas (tope 3) en un
   * solo adeudo, o la próxima si aún no ha vencido, con la definición única de
   * la deuda (plan + extras que no van por Stripe + trasteros de más, IVA si
   * los precios son +IVA y el cupón en las cuotas que le queden). En escritura,
   * los trasteros de más se recalculan antes.
   */
  private async debitFor(
    tenantId: string,
    periodCovered: Date,
    write: boolean,
  ): Promise<Pick<EligibleCandidate, 'amount' | 'periods' | 'installments' | 'coupon'>> {
    if (write) await this.saasAddons.syncExtraUnits(tenantId);
    const due = await subscriptionDueOf(this.admin, tenantId, new Date(), { forceMonthly: true });
    if (!due) return { amount: 0, periods: 1, installments: [], coupon: null };
    const owed = (due.overdue?.installments ?? []).filter((i) => !i.inBank);
    const periods = Math.max(1, Math.min(PLATFORM_SEPA_MAX_PERIODS_PER_DEBIT, owed.length));
    const charge = chargeForPeriods(due, periods);
    const installments: PlatformSepaInstallmentDto[] =
      owed.length > 0
        ? owed.slice(0, periods).map((i) => ({
            date: iso(i.date),
            amount: i.amount,
            discount: i.discount,
          }))
        : [{ date: iso(periodCovered), amount: charge.total, discount: charge.discount }];
    return {
      amount: charge.total,
      periods,
      installments,
      coupon:
        due.coupon && charge.discount > 0
          ? {
              couponId: due.coupon.couponId,
              discount: charge.discount,
              periods: Math.max(1, charge.couponPeriods),
            }
          : null,
    };
  }

  /**
   * Quién entra en la remesa. Con `write`, además: caduca los mandatos de 36
   * meses, recalcula los trasteros de más y salda sin adeudo las cuotas que el
   * cupón deja a 0 € (el periodo avanza y el uso del cupón cuenta).
   */
  private async eligible(write: boolean): Promise<Eligibility> {
    const { days } = await this.prenotice();
    const now = new Date();
    const graceDate = new Date(now.getTime() + (GRACE_DAYS_AHEAD + days) * DAY_MS);
    if (write) await this.expireMandates(now);
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        billingMode: 'sepa',
        // También en solo lectura (prueba o plan gratuito terminados): domiciliar
        // es su forma de pagar, y al cobrarse vuelve a la normalidad.
        // En solo lectura entra aunque su periodo acabe más tarde: paga desde hoy.
        OR: [
          { status: { in: ['active', 'past_due'] }, currentPeriodEnd: { lte: graceDate } },
          { status: 'expired' },
        ],
        // Una cuenta exenta no paga y una anonimizada o dada de baja ya no es
        // cliente: no se les domicilia aunque sigan en modo SEPA.
        tenant: { deletedAt: null, billingExempt: false, status: { not: 'cancelled' } },
      },
      include: {
        tenant: {
          select: { id: true, slug: true, name: true, status: true, cancelScheduledAt: true },
        },
      },
    });
    const out: Eligibility = { candidates: [], withoutMandate: [], excluded: [] };
    if (subs.length === 0) return out;

    const tenantIds = subs.map((s) => s.tenantId);
    const today = iso(todayInTimezone('Europe/Madrid', now));
    const [mandates, existingItems, promises] = await Promise.all([
      this.admin.platformSepaMandate.findMany({
        where: { tenantId: { in: tenantIds }, status: 'active' },
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { tenantId: { in: tenantIds } },
        select: { tenantId: true, periodCovered: true, itemStatus: true },
      }),
      this.admin.platformPaymentPromise.findMany({
        where: { tenantId: { in: tenantIds }, endedAt: null },
        select: { tenantId: true, until: true },
      }),
    ]);
    const mandateByTenant = new Map(mandates.map((m) => [m.tenantId, m]));
    const keyOf = (tenantId: string, d: Date) => `${tenantId}:${iso(d)}`;
    const pendingTenants = new Set(
      existingItems.filter((i) => i.itemStatus === 'pending').map((i) => i.tenantId),
    );
    // Adeudos anteriores de la misma clave (cobrados o devueltos): el siguiente
    // lleva -R<n> para que su identificador no se repita.
    const previousByKey = new Map<string, number>();
    for (const i of existingItems) {
      if (i.itemStatus !== 'bounced' && i.itemStatus !== 'collected') continue;
      const k = keyOf(i.tenantId, i.periodCovered);
      previousByKey.set(k, (previousByKey.get(k) ?? 0) + 1);
    }
    const promising = new Set(
      promises.filter((p) => promisePausesOn(p.until, now)).map((p) => p.tenantId),
    );

    for (const sub of subs) {
      const base = { tenantId: sub.tenantId, tenantName: sub.tenant.name };
      const mandate = mandateByTenant.get(sub.tenantId);
      const mandateExpired =
        !!mandate &&
        isSepaMandateExpired(
          mandate.lastCollectedAt ? iso(mandate.lastCollectedAt) : null,
          iso(mandate.signedAt),
          today,
        );
      // Solo se cobra con un mandato firmado (en la app o antes de existir la firma).
      if (!mandate || mandate.signatureStatus === 'pending' || mandateExpired) {
        out.withoutMandate.push({
          ...base,
          ...(mandate && mandate.signatureStatus === 'pending' ? { pendingSignature: true } : {}),
          ...(mandateExpired ? { expiredMandate: true } : {}),
        });
        continue;
      }
      // En solo lectura el mes que paga empieza hoy (como el pago con tarjeta).
      const periodCovered =
        sub.status === 'expired' && sub.currentPeriodEnd.getTime() > now.getTime()
          ? toDateOnly(new Date(`${today}T00:00:00Z`))
          : toDateOnly(sub.currentPeriodEnd);
      const cancelAt =
        sub.tenant.cancelScheduledAt ??
        (sub.cancelRequestedAt || sub.cancelAtPeriodEnd ? sub.currentPeriodEnd : null);
      let reason: PlatformSepaExcludedReason | null = null;
      if (pendingTenants.has(sub.tenantId)) reason = 'in_other_remittance';
      else if (sub.tenant.status === 'suspended') reason = 'suspended';
      else if (sub.sepaExcludedAt) reason = 'excluded_after_bounces';
      else if (promising.has(sub.tenantId)) reason = 'payment_promise';
      else if (cancelAt && cancelAt.getTime() <= sub.currentPeriodEnd.getTime())
        reason = 'cancel_scheduled';
      if (reason) {
        out.excluded.push({ ...base, reason });
        continue;
      }
      const debit = await this.debitFor(sub.tenantId, periodCovered, write);
      if (debit.amount <= 0) {
        if (write) await this.settleFree(sub.tenantId, debit);
        out.excluded.push({ ...base, reason: 'zero_amount' });
        continue;
      }
      out.candidates.push({
        tenantId: sub.tenantId,
        tenantSlug: sub.tenant.slug,
        tenantName: sub.tenant.name,
        periodCovered,
        ...debit,
        mandate,
        retries: previousByKey.get(keyOf(sub.tenantId, periodCovered)) ?? 0,
        fromReadOnly: sub.status === 'expired',
      });
    }
    return out;
  }

  /**
   * Cuotas que el cupón deja a 0 €: el periodo avanza y el uso del cupón cuenta,
   * sin adeudo (un pago de 0 € no se factura).
   */
  private async settleFree(
    tenantId: string,
    debit: Pick<EligibleCandidate, 'periods' | 'coupon'>,
  ): Promise<void> {
    if (!debit.coupon) return;
    try {
      await this.billingSaas.recordManualPayment({
        tenantId,
        provider: 'coupon',
        amount: 0,
        currency: 'EUR',
        durationMonths: debit.periods,
        extendsPeriod: true,
        description: 'Cuota cubierta por el cupón (domiciliación SEPA, sin adeudo)',
        appliedCoupon: {
          couponId: debit.coupon.couponId,
          discount: debit.coupon.discount,
          periods: debit.coupon.periods,
        },
      });
    } catch (err) {
      this.logger.warn(
        `[platform-sepa] no se pudo saldar la cuota de 0 € de ${tenantId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Salda las cuotas de 0 € de los tenants domiciliados (tarea diaria). */
  async settleFreeInstallments(): Promise<void> {
    await this.eligible(true);
  }

  async previewRemittance(): Promise<PlatformSepaRemittancePreviewDto> {
    const { candidates, withoutMandate, excluded } = await this.eligible(false);
    const eligible: PlatformSepaEligibleTenantDto[] = candidates.map((c) => ({
      tenantId: c.tenantId,
      tenantName: c.tenantName,
      periodCovered: iso(c.periodCovered),
      amount: c.amount,
      mandateReference: c.mandate.reference,
      ibanLast4: c.mandate.ibanLast4,
      sequenceType: c.mandate.sequenceType as 'FRST' | 'RCUR',
      periods: c.periods,
      installments: c.installments,
      retry: c.retries > 0,
    }));
    const total = eligible.reduce((s, e) => s + toCents(e.amount), 0) / 100;
    const { days, earliest } = await this.prenotice(candidates.map((c) => c.mandate));
    return {
      eligible,
      total,
      withoutMandate,
      excluded,
      prenoticeDays: days,
      earliestCollectionDate: earliest,
    };
  }

  async createRemittance(args: {
    /** null = preparada sola por la plataforma. */
    superAdminId: string | null;
    input: CreatePlatformSepaRemittanceInput;
  }): Promise<PlatformSepaRemittanceDto> {
    const settings = await this.admin.platformSepaSettings.findFirst();
    if (!settings?.enabled || !settings.creditorIbanEncrypted) {
      throw new BadRequestException({
        code: 'sepa_not_configured',
        message: 'Configura y activa primero la cuenta SEPA de la plataforma',
      });
    }
    // Con los dígitos de control mal, el banco rechaza el fichero entero.
    if (!isValidCreditorId(settings.creditorId)) {
      throw new BadRequestException({
        code: 'invalid_creditor_id',
        message:
          'El identificador del acreedor no es válido (revisa los dígitos de control en Cuenta SEPA).',
      });
    }
    // Una fecha anterior al preaviso (hoy, mañana…) da directamente la primera
    // fecha válida de verdad, no la primera fecha hábil.
    {
      const { days, earliest } = await this.prenotice();
      if (
        /^\d{4}-\d{2}-\d{2}$/.test(args.input.collectionDate) &&
        args.input.collectionDate < earliest
      ) {
        throw new BadRequestException({
          code: 'collection_date_too_soon',
          message: `La fecha de cobro tiene que respetar el preaviso de ${days} ${days === 1 ? 'día' : 'días'} pactado en el mandato y dejar un día para subir el fichero al banco: como pronto el ${formatDateLong(new Date(`${earliest}T12:00:00Z`))}.`,
          details: { earliestCollectionDate: earliest, prenoticeDays: days },
        });
      }
    }
    assertCollectionDate(args.input.collectionDate);
    const { candidates } = await this.eligible(true);
    const selected = args.input.tenantIds
      ? candidates.filter((c) => args.input.tenantIds!.includes(c.tenantId))
      : candidates;
    if (selected.length === 0) {
      throw new BadRequestException({
        code: 'no_eligible_tenants',
        message: 'No hay tenants domiciliables con mandato activo',
      });
    }
    // El mandato pacta el preaviso: no se puede cargar antes (contrato del banco, 4.1).
    const { days, earliest } = await this.prenotice(selected.map((c) => c.mandate));
    if (args.input.collectionDate < earliest) {
      throw new BadRequestException({
        code: 'collection_date_too_soon',
        message: `La fecha de cobro tiene que respetar el preaviso de ${days} ${days === 1 ? 'día' : 'días'} pactado en el mandato y dejar un día para subir el fichero al banco: como pronto el ${formatDateLong(new Date(`${earliest}T12:00:00Z`))}.`,
        details: { earliestCollectionDate: earliest, prenoticeDays: days },
      });
    }

    const collectionDate = toDateOnly(new Date(`${args.input.collectionDate}T00:00:00Z`));
    const messageId = newRemittanceMessageId();
    // Remesa, adeudos y fichero en una transacción: si algo falla (un IBAN que
    // no se puede descifrar, un reinicio) no queda una remesa a medias que se
    // pueda «confirmar» sin fichero. Un adeudo que otra remesa creó justo antes
    // para el mismo tenant y periodo se salta (índice de adeudos pendientes).
    const created = await this.admin.$transaction(
      async (tx) => {
        const remittance = await tx.platformSepaRemittance.create({
          data: {
            name: args.input.name,
            messageId,
            collectionDate,
            status: 'generated',
            createdBySuperAdminId: args.superAdminId,
          },
        });
        await tx.platformSepaRemittanceItem.createMany({
          data: selected.map((c) => ({
            remittanceId: remittance.id,
            tenantId: c.tenantId,
            mandateId: c.mandate.id,
            amount: toCents(c.amount),
            sequenceType: c.mandate.sequenceType,
            endToEndId: platformEndToEndId(c.tenantSlug, c.tenantId, c.periodCovered, c.retries),
            periodCovered: c.periodCovered,
            periods: c.periods,
            installments: c.installments as unknown as Prisma.InputJsonValue,
            ...(c.coupon
              ? {
                  couponId: c.coupon.couponId,
                  couponDiscountCents: toCents(c.coupon.discount),
                  couponPeriods: c.coupon.periods,
                }
              : {}),
          })),
          skipDuplicates: true,
        });
        const items = await tx.platformSepaRemittanceItem.findMany({
          where: { remittanceId: remittance.id },
          select: { id: true, tenantId: true },
        });
        if (items.length === 0) {
          throw new BadRequestException({
            code: 'no_eligible_tenants',
            message: 'No hay tenants domiciliables con mandato activo',
          });
        }
        let built: { xml: string; count: number; totalCents: number };
        try {
          built = await this.debits.buildXml(
            tx,
            { messageId, collectionDate },
            items.map((i) => i.id),
          );
        } catch (err) {
          this.logger.warn(
            `[platform-sepa] no se pudo generar el fichero: ${err instanceof Error ? err.message : err}`,
          );
          throw new BadRequestException({
            code: 'remittance_file_failed',
            message:
              'No se ha podido generar el fichero (algún IBAN guardado no se puede leer). Revisa la cuenta SEPA y los mandatos.',
          });
        }
        const updated = await tx.platformSepaRemittance.update({
          where: { id: remittance.id },
          data: {
            xml: this.debits.encryptXml(built.xml),
            itemCount: built.count,
            totalAmount: built.totalCents,
          },
        });
        return { remittance: updated, items };
      },
      { timeout: 30_000 },
    );

    // Preaviso de cada cargo al tenant (importe, fecha y cuotas), con constancia.
    const byTenant = new Map(selected.map((c) => [c.tenantId, c]));
    for (const item of created.items) {
      const c = byTenant.get(item.tenantId);
      if (!c) continue;
      await this.sendPrenotice({
        itemId: item.id,
        tenantId: c.tenantId,
        amount: c.amount,
        installments: c.installments,
        ibanLast4: c.mandate.ibanLast4,
        mandateReference: c.mandate.reference,
        collectionDate: args.input.collectionDate,
        creditorName: settings.creditorName,
        creditorId: settings.creditorId,
      });
    }
    return this.getRemittance(created.remittance.id);
  }

  /**
   * Envía el preaviso de un adeudo y deja constancia de lo que pasó (enviado,
   * sin destinatario o fallido): sin él, el tenant puede devolver el cargo.
   */
  private async sendPrenotice(args: {
    itemId: string;
    tenantId: string;
    amount: number;
    installments: PlatformSepaInstallmentDto[];
    ibanLast4: string;
    mandateReference: string;
    collectionDate: string;
    creditorName: string;
    creditorId: string;
  }): Promise<'sent' | 'no_email' | 'failed'> {
    const record = (status: 'sent' | 'no_email' | 'failed', to: string[] = []) =>
      this.admin.platformSepaRemittanceItem.update({
        where: { id: args.itemId },
        data: {
          prenoticeStatus: status,
          ...(status === 'sent'
            ? { prenoticeSentAt: new Date(), prenoticeRecipients: to.join(', ') }
            : {}),
        },
      });
    try {
      const to = await this.debits.recipients(args.tenantId);
      if (to.length === 0) {
        await record('no_email');
        return 'no_email';
      }
      const amount = formatEur(args.amount);
      const date = formatDateLong(new Date(`${args.collectionDate}T12:00:00Z`));
      const lines = [
        `Te avisamos de que el ${date} cargaremos ${amount} en tu cuenta terminada en ${args.ibanLast4} por tu suscripción a TrasterOS.`,
        ...(args.installments.length > 1
          ? [
              `Este cargo reúne ${args.installments.length} cuotas: ${args.installments
                .map(
                  (i) =>
                    `${formatDateLong(new Date(`${i.date}T12:00:00Z`))}, ${formatEur(i.amount)}`,
                )
                .join('; ')}.`,
            ]
          : []),
        `Acreedor: ${args.creditorName} (${args.creditorId}). Referencia del mandato: ${args.mandateReference}.`,
        'Si algo no es correcto, escríbenos desde Soporte en tu panel antes de esa fecha.',
      ];
      const subject = `Preaviso de cargo: ${amount} el ${date}`;
      const delivered = await this.debits.send(to, subject, lines);
      const status = delivered.length > 0 ? 'sent' : 'failed';
      // Constancia solo de las direcciones a las que salió de verdad.
      await record(status, delivered);
      return status;
    } catch (err) {
      this.logger.warn(
        `[platform-sepa] preaviso a ${args.tenantId} falló: ${err instanceof Error ? err.message : err}`,
      );
      await record('failed').catch(() => undefined);
      return 'failed';
    }
  }

  /**
   * Vuelve a enviar los preavisos que no salieron (sin destinatario o con
   * error) de una remesa aún sin confirmar. Si la fecha de cobro ya no respeta
   * el preaviso pactado, no se reenvía: hay que cancelar y generar otra.
   */
  async retryPrenotices(id: string): Promise<{ sent: number; failed: number; noEmail: number }> {
    const remittance = await this.findOrThrow(id);
    if (remittance.status !== 'generated') {
      throw new BadRequestException({
        code: 'remittance_not_generated',
        message: 'Solo se pueden reenviar los preavisos de una remesa sin confirmar',
      });
    }
    const items = await this.admin.platformSepaRemittanceItem.findMany({
      where: {
        remittanceId: id,
        itemStatus: 'pending',
        OR: [{ prenoticeStatus: null }, { prenoticeStatus: { not: 'sent' } }],
      },
      include: {
        mandate: { select: { ibanLast4: true, reference: true, prenoticeDays: true } },
      },
    });
    const collection = iso(remittance.collectionDate);
    const { days, earliest } = await this.prenotice(items.map((i) => i.mandate));
    if (items.length > 0 && collection < earliest) {
      throw new BadRequestException({
        code: 'prenotice_too_late',
        message: `Ya no da tiempo a avisar con los ${days} días pactados antes del ${collection}: cancela la remesa y genera otra.`,
      });
    }
    // El acreedor del fichero (el de cuando se generó, que es el que firmaron).
    const settings = await this.admin.platformSepaSettings.findFirst();
    const out = { sent: 0, failed: 0, noEmail: 0 };
    for (const item of items) {
      const status = await this.sendPrenotice({
        itemId: item.id,
        tenantId: item.tenantId,
        amount: item.amount / 100,
        installments: parseInstallments(item.installments),
        ibanLast4: item.mandate.ibanLast4,
        mandateReference: item.mandate.reference,
        collectionDate: collection,
        creditorName: settings?.creditorName ?? '',
        creditorId: settings?.creditorId ?? '',
      });
      if (status === 'sent') out.sent++;
      else if (status === 'no_email') out.noEmail++;
      else out.failed++;
    }
    return out;
  }

  async listRemittances(): Promise<PlatformSepaRemittanceDto[]> {
    const [rows, settings, counts] = await Promise.all([
      // Sin el fichero: la lista no lo necesita (antes cargaba el XML de todas).
      this.admin.platformSepaRemittance.findMany({
        orderBy: { createdAt: 'desc' },
        omit: { xml: true },
      }),
      this.admin.platformSepaSettings.findFirst({ select: { creditorChangedAt: true } }),
      this.admin.platformSepaRemittanceItem.groupBy({
        by: ['remittanceId', 'itemStatus'],
        _count: { _all: true },
      }),
    ]);
    const countOf = (id: string, status: string) =>
      counts.find((c) => c.remittanceId === id && c.itemStatus === status)?._count._all ?? 0;
    return rows.map((r) =>
      this.toDto(r, settings?.creditorChangedAt ?? undefined, {
        pending: countOf(r.id, 'pending'),
        collected: countOf(r.id, 'collected'),
        bounced: countOf(r.id, 'bounced'),
        removed:
          r.status === 'generated' || r.status === 'confirmed' ? countOf(r.id, 'cancelled') : 0,
      }),
    );
  }

  /**
   * Prepara la remesa sola (si el super admin lo activó): con la primera fecha
   * de cobro que respeta el preaviso, envía los preavisos a los tenants y deja
   * la remesa sin confirmar para que el super admin la suba al banco. También
   * salda las cuotas de 0 €, caduca mandatos y avisa una vez de las remesas que
   * llevan días sin confirmar.
   */
  async autoPrepare(now = new Date()): Promise<{ prepared: string | null; stale: number }> {
    const settings = await this.admin.platformSepaSettings.findFirst();
    let prepared: string | null = null;
    await this.expireMandates(now);
    if (settings?.enabled && settings.autoPrepare && settings.creditorIbanEncrypted) {
      try {
        const { candidates } = await this.eligible(true);
        if (candidates.length > 0) {
          const { earliest } = await this.prenotice(candidates.map((c) => c.mandate));
          const r = await this.createRemittance({
            superAdminId: null,
            input: {
              name: `Remesa automática ${formatDateLong(new Date(`${earliest}T12:00:00Z`))}`,
              collectionDate: earliest,
            },
          });
          prepared = r.id;
          const items = r.items ?? [];
          const missing = items.filter((i) => i.prenoticeStatus !== 'sent').length;
          const deadline = formatDateLong(
            new Date(new Date(`${earliest}T12:00:00Z`).getTime() - DAY_MS),
          );
          await this.admin.superAdminNotification.create({
            data: {
              type: 'platform_sepa.remittance_prepared',
              title: `Remesa SEPA preparada: ${r.itemCount} ${r.itemCount === 1 ? 'adeudo' : 'adeudos'} (${formatEur(r.total)})`,
              body: `Cobro el ${formatDateLong(new Date(`${earliest}T12:00:00Z`))}: descarga el fichero y súbelo al banco como tarde el ${deadline}. ${
                missing > 0
                  ? `${missing} ${missing === 1 ? 'preaviso no ha salido' : 'preavisos no han salido'}: reenvíalos desde la remesa.`
                  : 'Los tenants ya tienen el preaviso.'
              }`,
              link: `/admin/platform-sepa/remittances?id=${r.id}`,
            },
          });
        } else {
          // Las cuotas de 0 € ya se han saldado al calcular quién entra.
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`[platform-sepa] no se pudo preparar la remesa automática: ${message}`);
        await this.notifyAutoPrepareFailure(message, now);
      }
    } else {
      // Aunque no se prepare la remesa sola, las cuotas de 0 € se saldan.
      await this.eligible(true).catch(() => undefined);
    }
    // Remesas generadas hace días sin confirmar: el cobro puede no haberse presentado.
    const stale = await this.admin.platformSepaRemittance.findMany({
      where: {
        status: 'generated',
        staleNotifiedAt: null,
        collectionDate: { lt: toDateOnly(new Date(now.getTime() - STALE_AFTER_DAYS * DAY_MS)) },
      },
      omit: { xml: true },
    });
    for (const r of stale) {
      const { count } = await this.admin.platformSepaRemittance.updateMany({
        where: { id: r.id, staleNotifiedAt: null },
        data: { staleNotifiedAt: now },
      });
      if (count === 0) continue;
      await this.admin.superAdminNotification.create({
        data: {
          type: 'platform_sepa.remittance_unconfirmed',
          title: `La remesa «${r.name}» sigue sin confirmar`,
          body: `Su fecha de cobro era el ${formatDateLong(new Date(`${iso(r.collectionDate)}T12:00:00Z`))}. Si el banco la cobró, confírmala; si no se presentó, cancélala para volver a domiciliar esas cuotas.`,
          link: `/admin/platform-sepa/remittances?id=${r.id}`,
        },
      });
    }
    return { prepared, stale: stale.length };
  }

  /** Un aviso al día como mucho de que la remesa automática ha fallado. */
  private async notifyAutoPrepareFailure(message: string, now: Date): Promise<void> {
    const since = new Date(now.getTime() - 20 * 60 * 60 * 1000);
    const recent = await this.admin.superAdminNotification.count({
      where: { type: 'platform_sepa.auto_prepare_failed', createdAt: { gte: since } },
    });
    if (recent > 0) return;
    const detail = readableFailure(message) ?? 'Revisa la cuenta SEPA y prepara la remesa a mano.';
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_sepa.auto_prepare_failed',
          title: 'La remesa SEPA automática no se ha podido preparar',
          body: detail,
          link: '/admin/platform-sepa/remittances',
        },
      })
      .catch(() => undefined);
  }

  async getRemittance(id: string): Promise<PlatformSepaRemittanceDto> {
    const [r, settings, items] = await Promise.all([
      this.findOrThrow(id),
      this.admin.platformSepaSettings.findFirst({ select: { creditorChangedAt: true } }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { remittanceId: id },
        include: {
          tenant: { select: { name: true } },
          mandate: { select: { reference: true, ibanLast4: true } },
        },
        orderBy: { id: 'asc' },
      }),
    ]);
    const count = (st: string) => items.filter((i) => i.itemStatus === st).length;
    return {
      ...this.toDto(r, settings?.creditorChangedAt ?? undefined, {
        pending: count('pending'),
        collected: count('collected'),
        bounced: count('bounced'),
        removed: r.status === 'cancelled' ? 0 : count('cancelled'),
      }),
      items: items.map((i) => this.itemDto(i)),
    };
  }

  private itemDto(
    i: Prisma.PlatformSepaRemittanceItemGetPayload<object> & {
      tenant: { name: string };
      mandate: { reference: string; ibanLast4: string };
    },
  ): PlatformSepaRemittanceItemDto {
    return {
      id: i.id,
      tenantId: i.tenantId,
      tenantName: i.tenant.name,
      amount: i.amount / 100,
      periodCovered: iso(i.periodCovered),
      itemStatus: i.itemStatus as PlatformSepaRemittanceItemDto['itemStatus'],
      bouncedAt: i.bouncedAt?.toISOString() ?? null,
      bounceReason: i.bounceReason,
      removedReason: i.removedReason,
      endToEndId: i.endToEndId,
      mandateReference: i.mandate.reference,
      ibanLast4: i.mandate.ibanLast4,
      sequenceType: i.sequenceType as 'FRST' | 'RCUR',
      periods: i.periods,
      installments: parseInstallments(i.installments),
      prenoticeStatus: i.prenoticeStatus as 'sent' | 'failed' | 'no_email' | null,
      prenoticeSentAt: i.prenoticeSentAt?.toISOString() ?? null,
      prenoticeRecipients: i.prenoticeRecipients,
    };
  }

  async getXml(id: string): Promise<{ filename: string; xml: string }> {
    const r = await this.findOrThrow(id);
    if (r.status === 'cancelled') {
      throw new BadRequestException({
        code: 'remittance_cancelled',
        message: 'La remesa está cancelada: su fichero ya no se puede presentar.',
      });
    }
    if (!r.xml) {
      throw new NotFoundException({ code: 'xml_not_found', message: 'La remesa no tiene fichero' });
    }
    return {
      filename: `remesa-sepa-plataforma-${r.messageId}.xml`,
      xml: this.debits.decryptXml(r.xml),
    };
  }

  /** Quita un adeudo de una remesa sin confirmar y regenera el fichero. */
  async removeItem(itemId: string, reason: string): Promise<PlatformSepaRemittanceDto> {
    const item = await this.admin.platformSepaRemittanceItem.findUnique({
      where: { id: itemId },
      select: { remittanceId: true },
    });
    if (!item)
      throw new NotFoundException({ code: 'item_not_found', message: 'Item no encontrado' });
    const removed = await this.debits.removeItem(itemId, reason, { notifyTenant: true });
    if (!removed) {
      throw new BadRequestException({
        code: 'item_not_removable',
        message: 'Solo se puede quitar un adeudo pendiente de una remesa sin confirmar',
      });
    }
    return this.getRemittance(item.remittanceId);
  }

  /**
   * Confirma el cobro: registra el pago (extiende el periodo) por cada adeudo
   * cobrado, con fecha del día del cargo; los que el banco rechazó no se
   * registran (cuentan como devueltos, sin factura). Antes de cada uno se
   * vuelve a mirar al tenant: uno dado de baja, exento, que ya no domicilia o
   * cuyo mandato ya no está activo no se registra (se lista para devolverlo en
   * el banco si se cobró). La remesa se reserva antes de cobrar (un doble clic
   * no cobra dos veces) y solo se procesan los adeudos pendientes: si la
   * confirmación se cortó a medias, se puede reanudar pasados unos minutos.
   */
  async confirmRemittance(
    id: string,
    input: ConfirmPlatformSepaRemittanceInput = {},
  ): Promise<PlatformSepaRemittanceDto> {
    const remittance = await this.findOrThrow(id);
    if (!remittance.xml) {
      throw new BadRequestException({
        code: 'remittance_without_file',
        message: 'La remesa no tiene fichero: cancélala y genera otra.',
      });
    }
    const collection = iso(remittance.collectionDate);
    const today = iso(todayInTimezone('Europe/Madrid'));
    if (remittance.status === 'generated' && today < collection) {
      throw new BadRequestException({
        code: 'collection_date_not_reached',
        message: `El banco cobra esta remesa el ${formatDateLong(new Date(`${collection}T12:00:00Z`))}: confírmala a partir de ese día.`,
      });
    }
    const rejected = new Set(input.rejectedItemIds ?? []);
    if (rejected.size > 0) {
      const own = await this.admin.platformSepaRemittanceItem.count({
        where: { id: { in: [...rejected] }, remittanceId: id, itemStatus: 'pending' },
      });
      if (own !== rejected.size) {
        throw new BadRequestException({
          code: 'invalid_rejected_items',
          message: 'Algún adeudo rechazado no es de esta remesa o ya no está pendiente',
        });
      }
    }
    await this.claimConfirmation(remittance);
    const items = await this.admin.platformSepaRemittanceItem.findMany({
      where: { remittanceId: id, itemStatus: 'pending' },
      include: {
        tenant: {
          select: {
            name: true,
            status: true,
            deletedAt: true,
            billingExempt: true,
            cancelScheduledAt: true,
          },
        },
        mandate: { select: { status: true } },
      },
    });
    const paidAt = new Date(`${collection}T10:00:00Z`);
    const collectedMandates = new Set<string>();
    const skipped: { itemId: string; tenantName: string; reason: string }[] = [];
    for (const item of items) {
      try {
        if (rejected.has(item.id)) {
          await this.applyBounce(item.id, 'Rechazado por el banco al presentar la remesa', {
            rejected: true,
          });
          continue;
        }
        // Reanudación: el pago de este item ya se registró (la confirmación
        // anterior se cortó justo después): solo falta enlazarlo.
        const existing = await this.admin.tenantSubscriptionPayment.findFirst({
          where: {
            tenantId: item.tenantId,
            provider: 'sepa',
            description: { contains: item.endToEndId },
          },
          select: { id: true, periodEnd: true },
        });
        if (!existing) {
          const sub = await this.admin.tenantSubscription.findUnique({
            where: { tenantId: item.tenantId },
            select: { billingMode: true, status: true },
          });
          const why = this.noLongerApplies(item, sub);
          if (why) {
            await this.admin.platformSepaRemittanceItem.updateMany({
              where: { id: item.id, itemStatus: 'pending' },
              data: {
                itemStatus: 'cancelled',
                removedReason: `No se registró al confirmar: ${why}`,
              },
            });
            skipped.push({ itemId: item.id, tenantName: item.tenant.name, reason: why });
            continue;
          }
          const fromReadOnly = sub?.status === 'expired';
          const payment = await this.billingSaas.recordManualPayment({
            tenantId: item.tenantId,
            provider: 'sepa',
            amount: item.amount / 100,
            currency: 'EUR',
            durationMonths: item.periods,
            extendsPeriod: true,
            paidAt,
            description: `Remesa SEPA plataforma ${remittance.name} · ${item.endToEndId}`,
            ...(item.couponId && item.couponDiscountCents
              ? {
                  appliedCoupon: {
                    couponId: item.couponId,
                    discount: item.couponDiscountCents / 100,
                    periods: item.couponPeriods ?? 1,
                  },
                }
              : {}),
          });
          await this.admin.platformSepaRemittanceItem.updateMany({
            where: { id: item.id, itemStatus: 'pending' },
            data: { itemStatus: 'collected', paymentId: payment.id, fromReadOnly },
          });
          await this.voidScheduledCancelIfPaidBeyond(
            item.tenantId,
            item.tenant.cancelScheduledAt,
            payment.periodEnd ? new Date(payment.periodEnd) : null,
            item.tenant.name,
          );
        } else {
          await this.admin.platformSepaRemittanceItem.updateMany({
            where: { id: item.id, itemStatus: 'pending' },
            data: { itemStatus: 'collected', paymentId: existing.id },
          });
        }
        collectedMandates.add(item.mandateId);
      } catch (err) {
        this.logger.warn(
          `[platform-sepa] confirmar item ${item.id} (tenant ${item.tenantId}) falló: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    // El primer cobro con éxito de un mandato pasa de FRST a RCUR (solo los
    // cobrados: un adeudo que no se pudo registrar no cuenta como usado).
    const mandateIds = [...collectedMandates];
    await this.admin.platformSepaMandate.updateMany({
      where: { id: { in: mandateIds }, sequenceType: 'FRST', status: 'active' },
      data: { sequenceType: 'RCUR' },
    });
    // Último adeudo presentado: cuenta para la caducidad de 36 meses.
    await this.admin.platformSepaMandate.updateMany({
      where: { id: { in: mandateIds } },
      data: { lastCollectedAt: remittance.collectionDate },
    });
    if (skipped.length > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_sepa.item_removed',
            title: `Remesa «${remittance.name}»: ${skipped.length} ${skipped.length === 1 ? 'adeudo no se ha registrado' : 'adeudos no se han registrado'}`,
            body: `${skipped.map((s) => `${s.tenantName} (${s.reason})`).join('; ')}. Si el banco los cobró, devuélveselos desde el banco.`,
            link: `/admin/platform-sepa/remittances?id=${id}`,
          },
        })
        .catch(() => undefined);
    }
    const dto = await this.getRemittance(id);
    return { ...dto, skipped };
  }

  /** Por qué un adeudo pendiente ya no se debe registrar como cobrado (o null). */
  private noLongerApplies(
    item: {
      tenant: { status: string; deletedAt: Date | null; billingExempt: boolean };
      mandate: { status: string };
    },
    sub: { billingMode: string; status: string } | null,
  ): string | null {
    if (item.tenant.deletedAt) return 'el tenant está anonimizado';
    if (item.tenant.status === 'cancelled' || sub?.status === 'cancelled') {
      return 'el tenant está dado de baja';
    }
    if (item.tenant.billingExempt) return 'la cuenta está exenta de pago';
    if (sub?.billingMode !== 'sepa') return 'ya no paga por domiciliación';
    if (item.mandate.status !== 'active') return 'su mandato ya no está activo';
    return null;
  }

  /**
   * Con la baja programada, un cobro que paga más allá de esa fecha anula la
   * baja (como el pago manual con la baja pedida), con aviso al super admin.
   */
  private async voidScheduledCancelIfPaidBeyond(
    tenantId: string,
    cancelScheduledAt: Date | null,
    paidUntil: Date | null,
    tenantName: string,
  ): Promise<void> {
    if (!cancelScheduledAt || !paidUntil || paidUntil.getTime() <= cancelScheduledAt.getTime()) {
      return;
    }
    const { count } = await this.admin.tenant.updateMany({
      where: { id: tenantId, cancelScheduledAt, status: { not: 'cancelled' } },
      data: {
        cancelScheduledAt: null,
        cancelScheduledReason: null,
        cancelScheduledNote: null,
        cancelScheduledBy: null,
      },
    });
    if (count === 0) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_sepa.cancel_voided',
          title: `${tenantName}: el cobro SEPA anula su baja programada`,
          body: `Se ha cobrado la cuota hasta el ${formatDateLong(paidUntil)}, después de la fecha de la baja (${formatDateLong(cancelScheduledAt)}). La baja queda anulada; si debía irse, prográmala de nuevo y devuelve el cobro.`,
          link: `/admin/tenants/${tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  /**
   * Cancela una remesa sin confirmar (no se envió al banco, el banco la rechazó
   * entera o algún preaviso no llegó a tiempo): sus adeudos se pueden volver a
   * domiciliar en otra remesa con otra fecha. Se avisa a los tenants de que el
   * cargo anunciado no se hará.
   */
  async cancelRemittance(id: string): Promise<PlatformSepaRemittanceDto> {
    const remittance = await this.findOrThrow(id);
    const items = await this.admin.$transaction(async (tx) => {
      const { count } = await tx.platformSepaRemittance.updateMany({
        where: { id, status: 'generated' },
        data: { status: 'cancelled' },
      });
      if (count === 0) {
        throw new BadRequestException({
          code: 'remittance_not_cancellable',
          message: 'Solo se puede cancelar una remesa sin confirmar',
        });
      }
      const pending = await tx.platformSepaRemittanceItem.findMany({
        where: { remittanceId: id, itemStatus: 'pending' },
        select: { tenantId: true, amount: true, prenoticeStatus: true },
      });
      await tx.platformSepaRemittanceItem.updateMany({
        where: { remittanceId: id, itemStatus: 'pending' },
        data: { itemStatus: 'cancelled', removedReason: 'Remesa cancelada' },
      });
      return pending;
    });
    const date = formatDateLong(new Date(`${iso(remittance.collectionDate)}T12:00:00Z`));
    for (const i of items.filter((x) => x.prenoticeStatus === 'sent')) {
      await this.debits.noticeTenant(
        i.tenantId,
        `Ya no se cargará ${formatEur(i.amount / 100)} el ${date}`,
        [
          `El cargo de ${formatEur(i.amount / 100)} del ${date} por tu suscripción a TrasterOS que te anunciamos no se va a hacer en esa fecha.`,
          'Si la cuota sigue pendiente, te avisaremos antes del nuevo cargo.',
        ],
      );
    }
    return this.getRemittance(id);
  }

  /** Reserva la confirmación (o la reanuda si se cortó hace más de unos minutos). */
  private async claimConfirmation(remittance: {
    id: string;
    status: string;
    confirmedAt: Date | null;
  }): Promise<void> {
    const { count } = await this.admin.platformSepaRemittance.updateMany({
      where: { id: remittance.id, status: 'generated' },
      data: { status: 'confirmed', confirmedAt: new Date() },
    });
    if (count === 1) return;
    if (
      remittance.status === 'confirmed' &&
      remittance.confirmedAt &&
      (await this.pendingCount(remittance.id)) > 0
    ) {
      if (Date.now() - remittance.confirmedAt.getTime() < RESUME_AFTER_MS) {
        throw new BadRequestException({
          code: 'remittance_confirming',
          message:
            'La remesa se está confirmando. Si se interrumpió, vuelve a intentarlo en unos minutos.',
        });
      }
      const resumed = await this.admin.platformSepaRemittance.updateMany({
        where: { id: remittance.id, status: 'confirmed', confirmedAt: remittance.confirmedAt },
        data: { confirmedAt: new Date() },
      });
      if (resumed.count === 1) return;
    }
    throw new BadRequestException({
      code: 'remittance_not_confirmable',
      message: 'La remesa ya está confirmada o cancelada',
    });
  }

  private pendingCount(remittanceId: string): Promise<number> {
    return this.admin.platformSepaRemittanceItem.count({
      where: { remittanceId, itemStatus: 'pending' },
    });
  }

  /**
   * Marca un item ya cobrado como devuelto por el banco (R-transaction): el
   * dinero no llegó, así que se deshace lo que hizo la confirmación.
   */
  async markBounced(itemId: string, reason?: string): Promise<{ tenantId: string }> {
    return this.applyBounce(itemId, reason ?? null, { rejected: false });
  }

  /**
   * Devolución (adeudo ya cobrado) o rechazo al presentar la remesa (adeudo
   * pendiente: no se llegó a registrar el pago). En una devolución, el periodo
   * que pagaba ese adeudo se retira de la suscripción, el cobro queda devuelto,
   * su factura abonada y el uso del cupón se devuelve. Si con eso el periodo ya
   * venció, la suscripción pasa a pago pendiente (o vuelve a solo lectura si de
   * ahí la sacó el cobro). La segunda devolución seguida saca al tenant de las
   * remesas hasta que el super admin lo vuelva a incluir. El estado de un
   * tenant dado de baja no se toca.
   */
  private async applyBounce(
    itemId: string,
    reason: string | null,
    opts: { rejected: boolean },
  ): Promise<{ tenantId: string }> {
    const now = new Date();
    const result = await this.admin.$transaction(async (tx) => {
      // Fila bloqueada: dos «Marcar como devuelto» a la vez no retiran dos meses.
      await tx.$queryRaw`SELECT id FROM platform_sepa_remittance_items WHERE id = ${itemId}::uuid FOR UPDATE`;
      const row = await tx.platformSepaRemittanceItem.findUnique({
        where: { id: itemId },
        include: {
          payment: { select: { periodStart: true, periodEnd: true } },
          tenant: { select: { status: true, deletedAt: true } },
        },
      });
      if (!row) {
        throw new NotFoundException({ code: 'item_not_found', message: 'Item no encontrado' });
      }
      const expected = opts.rejected ? 'pending' : 'collected';
      if (row.itemStatus !== expected) {
        throw new BadRequestException({
          code: 'item_not_collected',
          message: 'Solo se puede marcar como devuelto un item ya cobrado',
        });
      }
      await tx.platformSepaRemittanceItem.update({
        where: { id: itemId },
        data: { itemStatus: 'bounced', bouncedAt: now, bounceReason: reason },
      });
      const tenantGone = row.tenant.status === 'cancelled' || !!row.tenant.deletedAt;
      if (!opts.rejected) {
        const sub = await tx.tenantSubscription.findUniqueOrThrow({
          where: { tenantId: row.tenantId },
          select: { currentPeriodStart: true, currentPeriodEnd: true, status: true },
        });
        // Lo que el cobro sumó al periodo. Si después no se pagó nada más, el fin
        // vuelve exactamente a donde estaba; si hubo pagos posteriores, se resta
        // solo lo de este.
        const paidStart = row.payment?.periodStart;
        const paidEnd = row.payment?.periodEnd;
        let periodEnd = sub.currentPeriodEnd;
        if (paidStart && paidEnd && paidEnd > paidStart) {
          periodEnd =
            sub.currentPeriodEnd.getTime() === paidEnd.getTime()
              ? paidStart
              : new Date(
                  sub.currentPeriodEnd.getTime() - (paidEnd.getTime() - paidStart.getTime()),
                );
        }
        const backTo =
          tenantGone || sub.status === 'cancelled' || periodEnd > now
            ? null
            : row.fromReadOnly
              ? ('expired' as const)
              : ('past_due' as const);
        const startBack = addMonthsUtc(periodEnd, -1);
        await tx.tenantSubscription.update({
          where: { tenantId: row.tenantId },
          data: {
            currentPeriodEnd: periodEnd,
            // El inicio no puede quedar después del fin (antes: «06/12 → 06/12»).
            ...(sub.currentPeriodStart.getTime() >= periodEnd.getTime()
              ? { currentPeriodStart: startBack }
              : {}),
            ...(backTo ? { status: backTo } : {}),
          },
        });
        // El uso del cupón vuelve (el cobro no existió).
        if (row.paymentId) {
          const redemptions = await tx.platformCouponRedemption.findMany({
            where: { paymentId: row.paymentId },
            select: { id: true, couponId: true },
          });
          if (redemptions.length > 0) {
            await tx.platformCouponRedemption.deleteMany({ where: { paymentId: row.paymentId } });
            const byCoupon = new Map<string, number>();
            for (const r of redemptions)
              byCoupon.set(r.couponId, (byCoupon.get(r.couponId) ?? 0) + 1);
            for (const [couponId, n] of byCoupon) {
              await tx.$executeRaw`
                UPDATE platform_coupons SET used_count = GREATEST(0, used_count - ${n}::int), updated_at = now()
                WHERE id = ${couponId}::uuid`;
            }
          }
        }
        // Si era el primer cobro del mandato, el siguiente vuelve a ser FRST.
        const otherCollected = await tx.platformSepaRemittanceItem.count({
          where: { mandateId: row.mandateId, itemStatus: 'collected' },
        });
        if (otherCollected === 0) {
          await tx.platformSepaMandate.updateMany({
            where: { id: row.mandateId, status: 'active' },
            data: { sequenceType: 'FRST' },
          });
        }
      }
      // Dos devoluciones seguidas (el reintento también se devolvió): fuera de
      // las remesas, cuenta como impago normal hasta que lo reactive el admin.
      const lastTwo = await tx.platformSepaRemittanceItem.findMany({
        where: { tenantId: row.tenantId, itemStatus: { in: ['collected', 'bounced'] } },
        orderBy: { id: 'desc' },
        take: 2,
        select: { itemStatus: true },
      });
      const excluded =
        !tenantGone && lastTwo.length === 2 && lastTwo.every((i) => i.itemStatus === 'bounced');
      if (excluded) {
        await tx.tenantSubscription.updateMany({
          where: { tenantId: row.tenantId, sepaExcludedAt: null },
          data: { sepaExcludedAt: now, sepaExcludedReason: 'Dos devoluciones seguidas' },
        });
      }
      return { row, excluded, tenantGone };
    });
    const { row: item, excluded, tenantGone } = result;
    // El dinero no llegó: el cobro queda devuelto y su factura, abonada.
    if (item.paymentId) {
      await this.billingSaas
        .syncSubscriptionRefund(item.paymentId, item.amount / 100, 'Adeudo SEPA devuelto')
        .catch((err) =>
          this.logger.warn(
            `[platform-sepa] abono del adeudo devuelto ${item.id}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
    if (excluded) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: item.tenantId },
        select: { name: true },
      });
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_sepa.excluded',
            title: `${tenant?.name ?? 'Un tenant'} sale de las remesas SEPA`,
            body: 'Su banco ha devuelto dos adeudos seguidos. Ya no se le domicilia y la cuota pasa al escalado de impagos. Cuando lo resuelva, vuelve a incluirlo en las remesas desde su ficha.',
            link: `/admin/tenants/${item.tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }
    // Se avisa al tenant de que su banco devolvió el adeudo y de cómo pagar
    // (también si aún no ha vencido ninguna cuota).
    if (!tenantGone) {
      await this.dunning
        .notifySepaBounced(item.tenantId, item.amount / 100)
        .catch((err) =>
          this.logger.warn(
            `[platform-sepa] aviso del adeudo devuelto ${item.id}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
    return { tenantId: item.tenantId };
  }

  /** El super admin vuelve a incluir en las remesas a un tenant que salió por devoluciones. */
  async reinclude(tenantId: string): Promise<void> {
    const { count } = await this.admin.tenantSubscription.updateMany({
      where: { tenantId, sepaExcludedAt: { not: null } },
      data: { sepaExcludedAt: null, sepaExcludedReason: null },
    });
    if (count === 0) {
      throw new BadRequestException({
        code: 'not_excluded',
        message: 'Este tenant no está fuera de las remesas',
      });
    }
  }

  private async findOrThrow(id: string) {
    const row = await this.admin.platformSepaRemittance.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({
        code: 'remittance_not_found',
        message: 'Remesa no encontrada',
      });
    }
    return row;
  }

  private toDto(
    r: Omit<Prisma.PlatformSepaRemittanceGetPayload<object>, 'xml'>,
    creditorChangedAt: Date | undefined,
    counts: { pending: number; collected: number; bounced: number; removed: number },
  ): PlatformSepaRemittanceDto {
    return {
      id: r.id,
      name: r.name,
      messageId: r.messageId,
      collectionDate: iso(r.collectionDate),
      status: r.status as PlatformSepaRemittanceDto['status'],
      itemCount: r.itemCount,
      total: r.totalAmount / 100,
      createdAt: r.createdAt.toISOString(),
      confirmedAt: r.confirmedAt?.toISOString() ?? null,
      // Solo si cambiaron los datos del acreedor que van en el fichero (antes,
      // cualquier guardado de los ajustes lo encendía).
      creditorMayBeStale:
        r.status === 'generated' &&
        !!creditorChangedAt &&
        creditorChangedAt > (r.fileChangedAt ?? r.createdAt),
      pendingCount: counts.pending,
      collectedCount: counts.collected,
      bouncedCount: counts.bounced,
      removedCount: counts.removed,
      fileChangedAt: r.fileChangedAt?.toISOString() ?? null,
      automatic: r.createdBySuperAdminId === null,
    };
  }
}

/** Mensaje legible de un error de validación (si lo es). */
function readableFailure(message: string): string | null {
  if (/sepa_not_configured|Configura/.test(message)) {
    return 'La cuenta SEPA no está configurada o activada.';
  }
  if (/identificador del acreedor/i.test(message)) {
    return 'El identificador del acreedor no es válido: corrígelo en Cuenta SEPA.';
  }
  return message ? `${message.slice(0, 200)}` : null;
}
