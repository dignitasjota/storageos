import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isValidSpanishTaxId, normalizeTaxId, rentTax, roundAreaM2 } from '@storageos/shared';
import { Queue } from 'bullmq';

import { todayInTimezone } from '../../common/format';
import { emailEquals, sameEmail } from '../../common/insensitive-match';
import { adConversionsEnabled } from '../../common/marketing/ad-conversions-enabled';
import {
  channelIdForTouch,
  clickIdsData,
  withLeadChannel,
} from '../../common/marketing/lead-channel';
import { BOOKING_HOLD_HOURS } from '../../common/online-booking';
import { unitsWithPendingAccessRevocation } from '../../common/pending-access-revocation';
import { tenantSubdomainReady } from '../../common/platform-subdomains';
import { tenantHasFeature } from '../../common/tenant-features';
import { bookingReady, tenantReadiness } from '../../common/tenant-readiness';
import { noLiveReservationWhere } from '../../common/unit-holds';
import { hashHoldToken } from '../../common/waitlist-hold';
import { publicGa4Id } from '../../common/web-analytics';
import { DOMAIN_EVENTS, type BookingCreatedPayload } from '../automations/domain-events';
import { ContractsService } from '../contracts/contracts.service';
import { CouponsService } from '../coupons/coupons.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { PromotionsService } from '../promotions/promotions.service';
import { QUEUE_BILLING } from '../queues/queues.module';
import { ReferralsService } from '../referrals/referrals.service';

import {
  allowBookingFromIp,
  maxUnpaidHolds,
  MAX_PENDING_BOOKINGS_PER_EMAIL,
} from './booking-limits';
import { SignaturesService } from './signatures.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type {
  BookingQuoteInput,
  FirstPaymentQuoteDto,
  BookingAvailabilityDto,
  BookingResultDto,
  CaptureBookingLeadInput,
  PublicBookingInput,
} from '@storageos/shared';

/** `ana.garcia@gmail.com` → `a***a@gmail.com` (para decir a dónde se envió el enlace). */
export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.trim().toLowerCase().split('@');
  const masked = user.length <= 2 ? `${user[0] ?? ''}***` : `${user[0]}***${user[user.length - 1]}`;
  return domain ? `${masked}@${domain}` : masked;
}

/** Un id con forma de UUID (el de una landing de promoción). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Plazo (horas) para firmar+pagar antes de que el hold de la unidad expire. */

/**
 * Filtro por los m² del tamaño elegido (la base guarda cuatro decimales y la web
 * dos): `{}` sin tamaño, para que siga valiendo la reserva solo por tipo.
 */
function areaFilter(areaM2: number | undefined): {
  areaM2?: { gte: number; lt: number };
} {
  const area = roundAreaM2(areaM2);
  return area == null ? {} : { areaM2: { gte: area - 0.005, lt: area + 0.005 } };
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    @InjectQueue(QUEUE_BILLING) private readonly billingQueue: Queue,
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly signatures: SignaturesService,
    private readonly referrals: ReferralsService,
    private readonly promotions: PromotionsService,
    private readonly coupons: CouponsService,
    private readonly events: EventEmitter2,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Captura email-first: en cuanto el visitante deja su email en el booking,
   * guardamos un lead para no perderlo si abandona antes de completar la reserva
   * (visibilidad + remarketing). Idempotente por email: si ya hay un lead `new`
   * reciente del mismo email, lo enriquece (local/tipo preferidos) en vez de
   * duplicar. Best-effort: nunca lanza (no debe romper el flujo del formulario).
   */
  async captureLead(
    slug: string,
    input: CaptureBookingLeadInput,
    meta: RequestMeta,
  ): Promise<{ captured: boolean }> {
    try {
      if (input.website && input.website.trim() !== '') return { captured: false };
      const tenant = await this.admin.tenant.findUnique({ where: { slug } });
      if (!tenant || tenant.deletedAt || tenant.status === 'suspended') return { captured: false };
      const tenantId = tenant.id;

      await this.prisma.withTenant(async (tx) => {
        // Ruta pública: solo se guardan el local y el tamaño si son de este negocio.
        const [facility, unitType] = await Promise.all([
          input.facilityId
            ? tx.facility.findFirst({
                where: { id: input.facilityId, deletedAt: null },
                select: { id: true },
              })
            : null,
          input.unitTypeId
            ? tx.unitType.findFirst({ where: { id: input.unitTypeId }, select: { id: true } })
            : null,
        ]);
        // Si ya es un contacto abierto (de cualquier origen y antigüedad), se
        // completa ese: antes se creaba otro y el original quedaba abierto.
        const existing = await tx.lead.findFirst({
          where: {
            email: emailEquals(input.email),
            status: { in: ['new', 'contacted', 'qualified'] },
            deletedAt: null,
          },
          orderBy: { updatedAt: 'desc' },
        });
        if (existing) {
          const clickIds = existing.clickIds ? undefined : clickIdsData(input.clickIds);
          const data = {
            ...(facility ? { preferredFacilityId: facility.id } : {}),
            ...(unitType ? { preferredUnitTypeId: unitType.id } : {}),
            ...(input.firstName?.trim() && !existing.firstName
              ? { firstName: input.firstName.trim() }
              : {}),
            ...(clickIds ? { clickIds } : {}),
          };
          if (Object.keys(data).length > 0) {
            await tx.lead.update({ where: { id: existing.id }, data });
          }
          return;
        }
        await withLeadChannel(
          tx,
          tx.lead.create({
            data: {
              tenantId,
              source: 'widget',
              email: input.email.trim().toLowerCase(),
              firstName: input.firstName?.trim() || null,
              preferredFacilityId: facility?.id ?? null,
              preferredUnitTypeId: unitType?.id ?? null,
              utmSource: input.utmSource ?? null,
              utmMedium: input.utmMedium ?? null,
              utmCampaign: input.utmCampaign ?? null,
              ...(clickIdsData(input.clickIds) ? { clickIds: clickIdsData(input.clickIds)! } : {}),
              metadata: {
                origin: 'booking',
                userAgent: meta.userAgent ?? null,
                ipAddress: meta.ipAddress ?? null,
              },
            },
          }),
        );
      }, tenantId);
      return { captured: true };
    } catch (err) {
      this.logger.warn(`[booking] captura de lead best-effort falló: ${(err as Error).message}`);
      return { captured: false };
    }
  }

  /** Disponibilidad pública por local y tipo (move-in). */
  async availability(slug: string, holdToken?: string): Promise<BookingAvailabilityDto> {
    const tenant = await this.admin.tenant.findUnique({ where: { slug } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    await this.assertBookable(tenant);
    // Lo que la reserva no va a dar tampoco se anuncia.
    const facilityIds = await this.admin.facility.findMany({
      where: { tenantId: tenant.id, deletedAt: null, isActive: true },
      select: { id: true },
    });
    const blocked = (
      await Promise.all(
        facilityIds.map((f) =>
          unitsWithPendingAccessRevocation(this.admin, { tenantId: tenant.id, facilityId: f.id }),
        ),
      )
    ).flat();
    const [facilities, unitTypes, grouped] = await Promise.all([
      this.admin.facility.findMany({
        where: { tenantId: tenant.id, deletedAt: null, isActive: true },
        select: { id: true, name: true, publicSlug: true, preOpening: true, openingDate: true },
        orderBy: { name: 'asc' },
      }),
      this.admin.unitType.findMany({
        where: { tenantId: tenant.id, isActive: true },
        select: { id: true, name: true, defaultPriceMonthly: true, propertyKind: true },
      }),
      this.admin.unit.groupBy({
        by: ['facilityId', 'unitTypeId', 'areaM2'],
        where: {
          tenantId: tenant.id,
          status: 'available',
          ...noLiveReservationWhere(),
          ...(blocked.length > 0 ? { id: { notIn: blocked } } : {}),
        },
        _count: { _all: true },
        _min: { basePriceMonthly: true },
      }),
    ]);

    // Un tipo puede tener trasteros de distintos m²: cada m² es un tamaño propio
    // (lo que se ve es lo que se asigna: el más barato de ese tamaño).
    const sizesByFacilityType = new Map<
      string,
      Map<string, { areaM2: number | null; available: number; price: number | null }>
    >();
    const addSize = (
      facilityId: string,
      unitTypeId: string,
      areaRaw: unknown,
      available: number,
      minPrice: unknown,
    ) => {
      const area = roundAreaM2(areaRaw);
      const typeKey = `${facilityId}:${unitTypeId}`;
      const sizes = sizesByFacilityType.get(typeKey) ?? new Map();
      sizesByFacilityType.set(typeKey, sizes);
      const key = String(area ?? '');
      const cur = sizes.get(key) ?? { areaM2: area, available: 0, price: null };
      cur.available += available;
      if (minPrice != null) {
        const p = Number(minPrice);
        cur.price = cur.price == null ? p : Math.min(cur.price, p);
      }
      sizes.set(key, cur);
    };
    for (const g of grouped) {
      addSize(g.facilityId, g.unitTypeId, g.areaM2, g._count._all, g._min.basePriceMonthly);
    }

    // El enlace de la lista de espera cuenta el trastero guardado para esa persona.
    const hold = holdToken ? await this.findHold(tenant.id, holdToken) : null;
    if (hold?.heldUnit) {
      addSize(
        hold.facilityId,
        hold.unitTypeId,
        hold.heldUnit.areaM2,
        1,
        hold.heldUnit.basePriceMonthly,
      );
    }

    return {
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandColor: tenant.portalBrandColor,
      logoUrl: tenant.portalLogoUrl,
      googleAnalyticsId: publicGa4Id(tenant),
      adConversions: await adConversionsEnabled(this.admin, tenant.id),
      webChatEnabled:
        tenant.status !== 'suspended' &&
        tenant.webChatEnabled &&
        (await tenantHasFeature(this.admin, tenant.id, 'ai_assistant')),
      customDomain:
        tenant.customDomain && tenant.customDomainVerifiedAt ? tenant.customDomain : null,
      subdomainReady: await tenantSubdomainReady(this.admin, tenant),
      referralEnabled: tenant.referralEnabled,
      facilities: facilities
        .map((f) => ({
          id: f.id,
          name: f.name,
          publicSlug: f.publicSlug,
          preOpening: f.preOpening,
          openingDate: f.openingDate ? f.openingDate.toISOString().slice(0, 10) : null,
          unitTypes: unitTypes
            .flatMap((t) =>
              [...(sizesByFacilityType.get(`${f.id}:${t.id}`)?.values() ?? [])].map((size) => ({
                id: t.id,
                name: t.name,
                available: size.available,
                // El del trastero más barato disponible de ese tamaño: es el que se asigna.
                priceMonthly: size.price ?? Number(t.defaultPriceMonthly),
                taxRate: rentTax(t.propertyKind).taxRate,
                areaM2: size.areaM2,
              })),
            )
            .filter((t) => t.available > 0)
            // Del más barato al más caro (a igual precio, por nombre).
            .sort(
              (a, b) =>
                (a.areaM2 ?? 0) - (b.areaM2 ?? 0) ||
                a.priceMonthly - b.priceMonthly ||
                a.name.localeCompare(b.name, 'es'),
            ),
        }))
        .filter((f) => f.unitTypes.length > 0),
    };
  }

  /** Aviso de la lista de espera en vigor al que pertenece el enlace. */
  private findHold(tenantId: string, token: string) {
    return this.admin.waitlistEntry.findFirst({
      where: {
        tenantId,
        status: 'notified',
        holdTokenHash: hashHoldToken(token),
        heldUnitId: { not: null },
      },
      select: {
        id: true,
        facilityId: true,
        unitTypeId: true,
        heldUnitId: true,
        heldUnit: { select: { basePriceMonthly: true, areaM2: true } },
      },
    });
  }

  /**
   * Público: resumen de lo que se paga al reservar (meses elegidos, cupón,
   * IVA y fianza) con el trastero que se asignaría.
   */
  async quoteBooking(slug: string, input: BookingQuoteInput): Promise<FirstPaymentQuoteDto> {
    const tenant = await this.admin.tenant.findUnique({ where: { slug } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    await this.assertBookable(tenant);
    return this.quoteFor(tenant.id, {
      facilityId: input.facilityId,
      unitTypeId: input.unitTypeId,
      ...(input.areaM2 ? { areaM2: input.areaM2 } : {}),
      months: input.months,
      ...(input.couponCode ? { couponCode: input.couponCode } : {}),
      ...(input.referralCode ? { referralCode: input.referralCode } : {}),
      ...(input.startDate ? { startDate: input.startDate } : {}),
      ...(input.holdToken ? { holdToken: input.holdToken } : {}),
    });
  }

  private async quoteFor(
    tenantId: string,
    input: {
      facilityId: string;
      unitTypeId: string;
      /** m² del tamaño elegido (el trastero asignado es el más barato con esos m²). */
      areaM2?: number | undefined;
      months: number;
      couponCode?: string | undefined;
      /** Código de quien le recomienda: puede traer un descuento para el recomendado. */
      referralCode?: string | undefined;
      /** Solo al reservar (no en el resumen público: diría si un email es cliente). */
      email?: string | undefined;
      startDate?: string | undefined;
      holdToken?: string | undefined;
    },
  ): Promise<FirstPaymentQuoteDto> {
    const hold = input.holdToken ? await this.findHold(tenantId, input.holdToken) : null;
    const held =
      hold?.facilityId === input.facilityId && hold.unitTypeId === input.unitTypeId ? hold : null;
    // Un trastero con el acceso de su inquilino anterior aún en un terminal no se ofrece.
    const blocked = held
      ? []
      : await unitsWithPendingAccessRevocation(this.admin, {
          tenantId,
          facilityId: input.facilityId,
        });
    const unit = await this.admin.unit.findFirst({
      where: {
        tenantId,
        facilityId: input.facilityId,
        unitTypeId: input.unitTypeId,
        ...areaFilter(input.areaM2),
        ...(held
          ? { id: held.heldUnitId! }
          : {
              status: 'available' as const,
              ...noLiveReservationWhere(),
              ...(blocked.length > 0 ? { id: { notIn: blocked } } : {}),
            }),
        // Un local o un tipo desactivado no se reserva (la web ya no lo enseña).
        facility: { deletedAt: null, isActive: true },
        unitType: { isActive: true },
      },
      // El más barato disponible (el precio que anuncia la web).
      orderBy: [{ basePriceMonthly: 'asc' }, { code: 'asc' }],
      select: {
        id: true,
        basePriceMonthly: true,
        facility: { select: { preOpening: true } },
        unitType: { select: { propertyKind: true, defaultDepositAmount: true } },
      },
    });
    if (!unit) {
      throw new ConflictException({
        code: 'no_units_available',
        message: 'No quedan trasteros disponibles de ese tipo',
      });
    }
    // Esa dirección exacta (sin distinguir mayúsculas), nunca un patrón: lo que
    // se enseña (fianza, «cliente nuevo») es de ESE inquilino.
    const found = input.email
      ? await this.admin.customer.findFirst({
          where: {
            tenantId,
            email: emailEquals(input.email),
            deletedAt: null,
          },
          select: { id: true, depositExempt: true, email: true },
        })
      : null;
    const customer = found && sameEmail(found.email, input.email) ? found : null;
    // El código puede ser un cupón (descuento en el primer pago) o la
    // promoción que el negocio anuncia en su web (descuento en todas las cuotas
    // o cuotas gratis). Primero el cupón.
    const code = input.couponCode?.trim();
    const listPrice = Number(unit.basePriceMonthly);
    const promotion =
      code && !(await this.coupons.exists(tenantId, code))
        ? await this.promotions.quoteForWeb(tenantId, code, listPrice, unit.id, customer?.id)
        : null;
    const base = {
      months: input.months,
      unitTypeId: input.unitTypeId,
      facilityId: input.facilityId,
      propertyKind: unit.unitType.propertyKind,
      deposit: customer?.depositExempt ? 0 : Number(unit.unitType.defaultDepositAmount ?? 0),
      isNewCustomer: customer ? await this.coupons.isNewCustomer(tenantId, customer.id) : null,
      customerId: customer?.id ?? null,
      publicMessages: true,
      startDate: input.startDate ?? null,
      preOpening: unit.facility.preOpening,
      ...(unit.facility.preOpening ? { months: 1 } : {}),
    };
    // Sin código propio y recomendado por un inquilino: el descuento del
    // recomendado, si el negocio lo tiene (no se suma a otro código).
    if (
      !code &&
      input.referralCode?.trim() &&
      (await this.referrals.isValidCode(tenantId, input.referralCode))
    ) {
      const friendCode = await this.coupons.ensureReferralFriendCoupon(tenantId);
      if (friendCode) {
        const friend = await this.coupons.quoteFirstPayment(tenantId, {
          ...base,
          monthlyPrice: listPrice,
          couponCode: friendCode,
          referralFriend: true,
        });
        if (friend.referralFriend) return friend;
      }
    }
    // Una promoción con duración no vale pagando más meses por adelantado
    // de los que dura (el descuento se quita a los N meses).
    if (promotion?.durationMonths && base.months > promotion.durationMonths) {
      const plain = await this.coupons.quoteFirstPayment(tenantId, {
        ...base,
        monthlyPrice: listPrice,
      });
      return {
        ...plain,
        coupon: {
          code: promotion.code,
          name: promotion.name,
          valid: false,
          message: `Esta promoción dura ${promotion.durationMonths} ${
            promotion.durationMonths === 1 ? 'mes' : 'meses'
          }: elige pagar ${promotion.durationMonths === 1 ? 'un mes' : `${promotion.durationMonths} meses o menos`} por adelantado`,
        },
      };
    }
    const quote = await this.coupons.quoteFirstPayment(tenantId, {
      ...base,
      monthlyPrice: promotion ? listPrice - promotion.monthlyDiscount : listPrice,
      couponCode: promotion ? undefined : input.couponCode,
    });
    return promotion
      ? {
          ...quote,
          coupon: { code: promotion.code, name: promotion.name, valid: true, message: null },
          promotion,
        }
      : quote;
  }

  /** Público: alta self-service → crea cliente + contrato draft + token de firma. */
  async createBooking(
    slug: string,
    input: PublicBookingInput,
    meta: RequestMeta,
    /** Por dónde llega: el formulario de la web (por defecto), el chat o WhatsApp. */
    opts: { channel?: 'web_chat' | 'whatsapp' } = {},
  ): Promise<BookingResultDto> {
    // Honeypot anti-bot: si viene relleno, rechazamos sin crear nada.
    if (input.website && input.website.trim() !== '') {
      throw new BadRequestException({ code: 'spam_detected', message: 'Solicitud no válida' });
    }
    // Como mucho un año vista: el trastero queda retenido desde la reserva.
    const latestStart = todayInTimezone();
    latestStart.setUTCFullYear(latestStart.getUTCFullYear() + 1);
    if (new Date(`${input.startDate}T00:00:00Z`) > latestStart) {
      throw new BadRequestException({
        code: 'start_date_too_far',
        message: 'La fecha de entrada puede ser como mucho dentro de un año',
      });
    }
    const tenant = await this.admin.tenant.findUnique({ where: { slug } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    // Con envío real a la AEAT (Veri*Factu activado) la factura de un cliente
    // español exige un NIF o NIE válido: si no, la primera factura no se
    // emitiría y la reserva caducaría sin que el inquilino pudiera pagar.
    if (
      tenant.verifactuEnabled &&
      this.config.get('AEAT_MODE', { infer: true }) !== 'stub' &&
      !isValidSpanishTaxId(normalizeTaxId(input.customer.documentNumber))
    ) {
      throw new BadRequestException({
        code: 'invalid_tax_id',
        message: 'El DNI o NIE no es válido: revisa los números y la letra',
      });
    }
    await this.assertBookable(tenant);
    const tenantId = tenant.id;
    let couponCode = input.couponCode?.trim() || undefined;
    let promotionCode: string | undefined;
    let referralFriendCoupon = false;
    // El código se comprueba antes de reservar el trastero: si no vale, no se
    // crea nada y el visitante ve el motivo.
    if (couponCode || input.referralCode?.trim()) {
      const quote = await this.quoteFor(tenantId, {
        facilityId: input.facilityId,
        unitTypeId: input.unitTypeId,
        areaM2: input.areaM2,
        months: input.months,
        couponCode,
        referralCode: input.referralCode?.trim() || undefined,
        email: input.customer.email,
        holdToken: input.holdToken,
      });
      if (couponCode && quote.coupon && !quote.coupon.valid) {
        throw new BadRequestException({
          code: 'coupon_not_valid',
          message: quote.coupon.message ?? 'El cupón no es válido',
        });
      }
      // Era la promoción anunciada en la web, no un cupón.
      if (quote.promotion) {
        promotionCode = quote.promotion.code;
        couponCode = undefined;
      }
      // Viene recomendado y el negocio premia al recomendado.
      if (quote.referralFriend && quote.coupon) {
        couponCode = quote.coupon.code;
        referralFriendCoupon = true;
      }
    }

    const holdEntry = input.holdToken ? await this.findHold(tenantId, input.holdToken) : null;
    const hold =
      holdEntry?.facilityId === input.facilityId && holdEntry.unitTypeId === input.unitTypeId
        ? holdEntry
        : null;
    // Reservar retiene un trastero sin pagar nada: el formulario tiene tope por
    // IP (el chat de la web ya tiene el suyo).
    if (!opts.channel && !(await allowBookingFromIp(this.billingQueue, tenantId, meta.ipAddress))) {
      throw new HttpException(
        {
          code: 'too_many_bookings',
          message: 'Demasiadas reservas desde esta conexión hoy. Escríbenos o vuelve mañana.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { unitId, customerId, customerCreated, priceMonthly, depositAmount } =
      await this.prisma.withTenant(async (tx) => {
        // Hold de la unidad: dos bookings simultáneos sobre el último trastero
        // no deben llevarse la misma unidad. Serializamos la selección+reserva
        // por (tenant, tipo) con un advisory lock de transacción (se libera al
        // commit); la segunda tx espera y elige OTRA unidad libre. Sin esto, el
        // contrato draft deja la unidad `available` hasta firmar (ventana de 72 h)
        // → otro booking la tomaba.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${input.unitTypeId}))`;
        const facility = await tx.facility.findFirst({
          where: { id: input.facilityId, deletedAt: null, isActive: true },
        });
        if (!facility) {
          throw new NotFoundException({
            code: 'facility_not_found',
            message: 'Local no encontrado',
          });
        }
        const unitType = await tx.unitType.findFirst({
          where: { id: input.unitTypeId, isActive: true },
          select: { defaultDepositAmount: true },
        });
        if (!unitType) {
          throw new ConflictException({
            code: 'no_units_available',
            message: 'No quedan trasteros disponibles de ese tipo',
          });
        }
        const unpaid = {
          deletedAt: null,
          status: { in: ['draft' as const, 'active' as const] },
          firstPaymentDeadline: { gt: new Date() },
          invoices: { none: { status: 'paid' as const } },
        };
        if (!hold) {
          const mine = await tx.contract.count({
            where: { ...unpaid, customer: { email: emailEquals(input.customer.email) } },
          });
          if (mine >= MAX_PENDING_BOOKINGS_PER_EMAIL) {
            throw new ConflictException({
              code: 'booking_pending',
              message:
                'Ya tienes reservas sin pagar con este email: complétalas o espera a que caduquen.',
            });
          }
          const sameSize = { facilityId: input.facilityId, unitTypeId: input.unitTypeId };
          const [held, free] = await Promise.all([
            tx.contract.count({ where: { ...unpaid, unit: sameSize } }),
            tx.unit.count({ where: { ...sameSize, status: 'available' } }),
          ]);
          if (held >= maxUnpaidHolds(held + free)) {
            throw new ConflictException({
              code: 'too_many_pending_bookings',
              message:
                'Ahora mismo hay muchas reservas sin completar de este tamaño. Escríbenos o prueba más tarde.',
            });
          }
        }
        // Un trastero con el acceso de su inquilino anterior aún en un terminal no se alquila.
        const blocked = hold
          ? []
          : await unitsWithPendingAccessRevocation(tx, { tenantId, facilityId: input.facilityId });
        const unit = await tx.unit.findFirst({
          where: {
            facilityId: input.facilityId,
            unitTypeId: input.unitTypeId,
            ...areaFilter(input.areaM2),
            ...(hold
              ? { id: hold.heldUnitId!, status: 'reserved' as const }
              : {
                  status: 'available' as const,
                  ...noLiveReservationWhere(),
                  ...(blocked.length > 0 ? { id: { notIn: blocked } } : {}),
                }),
          },
          // El más barato disponible (el precio que anuncia la web y el resumen).
          orderBy: [{ basePriceMonthly: 'asc' }, { code: 'asc' }],
        });
        if (!unit) {
          throw new ConflictException({
            code: 'no_units_available',
            message: 'No quedan trasteros disponibles de ese tipo',
          });
        }
        // El candado por tipo no frena a quien toma el trastero por su id (una
        // cesión, una reserva o un contrato del panel): se toma también el del
        // trastero, el mismo que usan ellos, y se vuelve a mirar su estado.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${unit.id}::text))`;
        const fresh = await tx.unit.findUniqueOrThrow({
          where: { id: unit.id },
          select: { status: true },
        });
        if (fresh.status !== (hold ? 'reserved' : 'available')) {
          throw new ConflictException({
            code: 'no_units_available',
            message: 'No quedan trasteros disponibles de ese tipo',
          });
        }
        // Reserva la unidad (available → reserved): queda fuera de la
        // disponibilidad hasta que se firme (→ occupied) o expire el plazo de
        // pago (el BookingExpiryCron cancela y libera → available).
        if (!hold) {
          await tx.unit.update({ where: { id: unit.id }, data: { status: 'reserved' } });
          await tx.unitStatusHistory.create({
            data: {
              tenantId,
              unitId: unit.id,
              previousStatus: 'available',
              newStatus: 'reserved',
              changedByUserId: null,
              reason: 'Reserva online (booking self-service)',
            },
          });
        }
        // Reutiliza el cliente por email si ya existe; si no, lo crea.
        // Sin distinguir mayúsculas: «Ana@…» es el mismo inquilino que «ana@…».
        // Igualdad real, nunca un patrón: `ana_garcia@…` NO es `ana.garcia@…`
        // (la reserva se colgaba de la ficha de otra persona).
        const sameAddress = await tx.customer.findFirst({
          where: {
            email: emailEquals(input.customer.email),
            deletedAt: null,
          },
        });
        const existing =
          sameAddress && sameEmail(sameAddress.email, input.customer.email) ? sameAddress : null;
        const customer =
          existing ??
          (await tx.customer.create({
            data: {
              tenantId,
              customerType: 'individual',
              firstName: input.customer.firstName.trim(),
              lastName: input.customer.lastName.trim(),
              email: input.customer.email.trim().toLowerCase(),
              phone: input.customer.phone?.trim() || null,
              documentNumber: input.customer.documentNumber?.trim() || null,
              country: 'ES',
            },
          }));
        // Referido (best-effort, solo para clientes nuevos).
        if (!existing && input.referralCode && input.referralCode.trim()) {
          await this.referrals.registerInTx(tx, tenantId, input.referralCode, customer.id);
        }
        return {
          unitId: unit.id,
          customerId: customer.id,
          customerCreated: !existing,
          priceMonthly: Number(unit.basePriceMonthly),
          depositAmount: Number(unitType?.defaultDepositAmount ?? 0),
        };
      }, tenantId);

    let contract: Awaited<ReturnType<ContractsService['create']>>;
    try {
      contract = await this.contracts.create({
        tenantId,
        userId: null,
        meta,
        referralFriendCoupon,
        // Si no firma y paga en plazo, el cron lo cancela y libera el trastero.
        hold: { deadline: new Date(Date.now() + BOOKING_HOLD_HOURS * 60 * 60 * 1000) },
        input: {
          customerId,
          unitId,
          startDate: input.startDate,
          billingCycle: 'monthly',
          billingIntervalMonths: 1,
          firstPaymentMonths: input.months,
          ...(couponCode ? { couponCode } : {}),
          ...(promotionCode ? { promotionCode } : {}),
          prepayDiscountPct: 0,
          priceMonthly,
          discountAmount: 0,
          depositAmount,
          depositPaymentMethod: 'online',
          autoRenew: true,
          cancellationNoticeDays: 15,
          ...(hold ? { waitlistEntryId: hold.id } : {}),
        },
      });
    } catch (err) {
      // Sin contrato (p. ej. el cupón se agotó entretanto): el trastero vuelve
      // a estar disponible, salvo el guardado para la lista de espera.
      if (!hold) {
        await this.admin
          .forTenant(tenantId)
          .unit.updateMany({
            where: { id: unitId, status: 'reserved' },
            data: { status: 'available' },
          })
          .catch(() => undefined);
      }
      // El cliente recién creado para esta reserva no se queda suelto.
      if (customerCreated) {
        await this.admin.referral
          .deleteMany({ where: { tenantId, referredCustomerId: customerId } })
          .catch(() => undefined);
        await this.admin
          .forTenant(tenantId)
          .customer.delete({ where: { id: customerId } })
          .catch(() => undefined);
      }
      throw err;
    }

    // Google Analytics del visitante (solo si aceptó la analítica): el primer
    // pago se manda desde el servidor a su GA4 (Measurement Protocol).
    if (input.ga4) {
      await this.admin
        .forTenant(tenantId)
        .contract.update({
          where: { id: contract.id },
          data: { ga4ClientId: input.ga4.clientId, ga4SessionId: input.ga4.sessionId ?? null },
        })
        .catch(() => undefined);
    }

    // Marketing: el contacto con este email (o uno nuevo) queda enlazado a la
    // reserva. Se da por ganado al firmar (antes se ganaba al reservar, aunque
    // luego caducara) y conserva su primer origen: el de un presupuesto o el de
    // otra visita se guardan aparte. Best-effort en su propia transacción.
    const bookingUtm = {
      source: input.utmSource ?? null,
      medium: input.utmMedium ?? null,
      campaign: input.utmCampaign ?? null,
      // Primera página que vio (SEO Avanzado reparte las reservas por ella).
      landing: input.landingPath ?? null,
    };
    // Reserva desde una landing de promoción: sus resultados se cuentan por su id.
    const promoLandingId =
      input.utmContent && UUID_RE.test(input.utmContent) ? input.utmContent.toLowerCase() : null;
    try {
      await this.prisma.withTenant(async (tx) => {
        const now = new Date();
        const existingLead = await tx.lead.findFirst({
          where: {
            email: emailEquals(input.customer.email),
            status: { in: ['new', 'contacted', 'qualified'] },
            deletedAt: null,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (existingLead) {
          const firstTouch =
            !existingLead.utmSource &&
            !existingLead.utmCampaign &&
            input.utmSource !== 'presupuesto';
          const touched = firstTouch && !!(input.utmSource || input.utmMedium || input.utmCampaign);
          // Primer origen conocido del contacto: también su canal (si aún no tenía).
          const channelId =
            touched && !existingLead.marketingChannelId
              ? await channelIdForTouch(tx, {
                  source: input.utmSource ?? null,
                  medium: input.utmMedium ?? null,
                  campaign: input.utmCampaign ?? null,
                })
              : null;
          await tx.lead.update({
            where: { id: existingLead.id },
            data: {
              status: 'qualified',
              qualifiedAt: existingLead.qualifiedAt ?? now,
              convertedCustomerId: customerId,
              convertedContractId: contract.id,
              bookedAt: now,
              ...(touched
                ? {
                    utmSource: input.utmSource ?? null,
                    utmMedium: input.utmMedium ?? null,
                    utmCampaign: input.utmCampaign ?? null,
                    landingPath: input.landingPath ?? null,
                  }
                : {}),
              ...(channelId ? { marketingChannelId: channelId } : {}),
              ...(!existingLead.clickIds && clickIdsData(input.clickIds)
                ? { clickIds: clickIdsData(input.clickIds)! }
                : {}),
              metadata: {
                ...((existingLead.metadata as Record<string, unknown> | null) ?? {}),
                selfBooked: true,
                bookingUtm,
                bookingChannel: opts.channel ?? 'web',
                ...(promoLandingId ? { promoLandingId } : {}),
              },
            },
          });
          // El último presupuesto que se le mandó ha acabado en reserva.
          const lastQuote = await tx.leadQuote.findFirst({
            where: { leadId: existingLead.id, bookedAt: null },
            orderBy: { sentAt: 'desc' },
            select: { id: true },
          });
          if (lastQuote) {
            await tx.leadQuote.update({ where: { id: lastQuote.id }, data: { bookedAt: now } });
          }
        } else {
          await withLeadChannel(
            tx,
            tx.lead.create({
              data: {
                tenantId,
                // Reserva desde el chat o desde WhatsApp: su canal, no el de la web.
                source: opts.channel ?? 'widget',
                email: input.customer.email.trim().toLowerCase(),
                firstName: input.customer.firstName.trim(),
                lastName: input.customer.lastName.trim(),
                phone: input.customer.phone?.trim() || null,
                status: 'qualified',
                qualifiedAt: now,
                bookedAt: now,
                convertedCustomerId: customerId,
                convertedContractId: contract.id,
                utmSource: input.utmSource ?? null,
                utmMedium: input.utmMedium ?? null,
                utmCampaign: input.utmCampaign ?? null,
                landingPath: input.landingPath ?? null,
                ...(clickIdsData(input.clickIds)
                  ? { clickIds: clickIdsData(input.clickIds)! }
                  : {}),
                metadata: {
                  origin: 'booking',
                  selfBooked: true,
                  bookingUtm,
                  bookingChannel: opts.channel ?? 'web',
                  ...(promoLandingId ? { promoLandingId } : {}),
                },
              },
            }),
          );
        }
      }, tenantId);
    } catch (err) {
      this.logger.warn(`[booking] tracking de lead best-effort falló: ${(err as Error).message}`);
    }

    // Quien chateó con el asistente de la web y luego reserva: la conversación
    // queda enlazada (el resumen del chat cuenta «reservaron tras chatear»).
    if (input.visitorId) {
      await this.admin.webChatConversation
        .updateMany({
          // También si la reserva anterior del chat caducó o se canceló.
          where: {
            tenantId,
            visitorId: input.visitorId,
            OR: [{ contractId: null }, { contract: { is: { status: 'cancelled' } } }],
          },
          data: { contractId: contract.id, bookedInChat: false },
        })
        .catch(() => undefined);
    }

    this.events.emit(DOMAIN_EVENTS.booking_created, {
      tenantId,
      contractId: contract.id,
      customerId,
      channel: opts.channel ?? 'web',
    } satisfies BookingCreatedPayload);

    // El email ya era de un inquilino: quien rellena el formulario puede no ser
    // él (el enlace de firma da acceso a su área de clientes, con sus códigos
    // de acceso). El enlace se envía solo a su email; aquí no se devuelve.
    if (!customerCreated) {
      const sent = await this.signatures.requestSignature(tenantId, contract.id, {
        selfServiceBooking: true,
      });
      return {
        contractId: contract.id,
        signingToken: null,
        signingLinkSentTo: sent.emailed ? maskEmail(input.customer.email) : null,
      };
    }
    // Inquilino nuevo: sigue en la misma pantalla y, además, recibe el enlace
    // por correo por si cierra la página antes de firmar o pagar.
    const { token } = await this.signatures.sendSigningLink(tenantId, contract.id, {
      selfServiceBooking: true,
      bestEffortEmail: true,
    });
    return { contractId: contract.id, signingToken: token, signingLinkSentTo: null };
  }

  /**
   * Un negocio suspendido (impago de su suscripción) o dado de baja no acepta
   * reservas online: el equipo no podría gestionarlas. Tampoco uno que aún no
   * tiene datos fiscales ni forma de cobro: el contrato saldría sin arrendador
   * identificado y el inquilino no podría pagar.
   */
  private async assertBookable(tenant: { id: string; status: string }): Promise<void> {
    const off =
      tenant.status === 'suspended' ||
      tenant.status === 'cancelled' ||
      !bookingReady(await tenantReadiness(this.admin, tenant.id));
    if (off) {
      throw new ConflictException({
        code: 'booking_unavailable',
        message: 'Las reservas online no están disponibles ahora mismo. Contacta con el negocio.',
      });
    }
  }
}
