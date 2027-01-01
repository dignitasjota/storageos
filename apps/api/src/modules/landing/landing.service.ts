import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEMO_TENANT_TAG,
  decideWebIndexing,
  isReservedTenantSlug,
  RESOLVE_SUBDOMAIN_NOT_FOUND,
  aggregateRatingFrom,
  blogCampaign,
  blogCouponCodes,
  blogReadingMinutes,
  parseBlogSettings,
  type BlogLeadInput,
  type PublicBlogCouponDto,
  subdomainServesWeb,
  type ResolveSubdomainDto,
  type WebIndexingMode,
  SUSPENSION_WEB_OFFLINE_DAYS,
  suspensionDays,
  areaPageLinks,
  cityPageOfFacility,
  cityPageReplacingFacility,
  resolveAreaPages,
  facilityPagePath,
  cityFromPageSlug,
  couponSummary,
  effectiveFeaturesFromList,
  promoLandingIsLive,
  parsePromoLandingContent,
  promoCampaign,
  customDomainHosts,
  isValidCustomDomain,
  isWebTemplate,
  parseWebContent,
  parseWebSeo,
  parseWebSections,
  rentTax,
  resolvePlanFeatures,
  roundAreaM2,
  waMeNumber,
} from '@storageos/shared';

import { linkSecrets } from '../../common/crypto/link-keys';
import { tenantServerConversionActive } from '../../common/ga4-server-conversion';
import { insensitiveEquals } from '../../common/insensitive-match';
import { adConversionsEnabled } from '../../common/marketing/ad-conversions-enabled';
import {
  promoPreviewKey,
  verifyPromoPreviewToken,
} from '../../common/marketing/promo-preview-token';
import { tenantSubdomainReady } from '../../common/platform-subdomains';
import { tenantHasFeature, liveOverrideWhere } from '../../common/tenant-features';
import { bookingReady, tenantReadiness, webPublished } from '../../common/tenant-readiness';
import { publicGa4Id, publicWebAnalytics, WEB_ANALYTICS_SELECT } from '../../common/web-analytics';
import { toAreaContent } from '../area-pages/area-page.mapper';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { LeadsService } from '../leads/leads.service';
import { promotionUnitId } from '../promotions/promotions.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { Prisma } from '@storageos/database';
import type {
  PublicAggregateRatingDto,
  PublicAreaPageContentDto,
  LeadDto,
  OpeningException,
  OpeningHours,
  PublicContactInput,
  PromoLeadInput,
  PromoVisitInput,
  PublicFaqDto,
  PublicTestimonialDto,
  TenantFeature,
} from '@storageos/shared';
import type {
  ExternalSiteDto,
  PublicActivePromotionDto,
  PublicBlogFacilityLinkDto,
  PublicBlogListDto,
  PublicBlogPostDto,
  PublicFacilityLandingDto,
  PublicLandingDto,
  PublicLandingFacilityDto,
  PublicPromoPageDto,
  PublicSitemapDto,
  PublicTenantBrandDto,
  ResolveDomainDto,
} from '@storageos/shared';

/** Lo que se lee de una entrada del blog para listarla. */
const BLOG_SUMMARY_SELECT = {
  slug: true,
  title: true,
  excerpt: true,
  coverImageKey: true,
  coverImageAlt: true,
  publishedAt: true,
  categories: true,
  // Para los minutos de lectura del listado.
  contentMarkdown: true,
} satisfies Prisma.BlogPostSelect;

/**
 * Datos públicos para la landing por tenant (`/s/[slug]`). Sin auth ni RLS:
 * usa `PrismaAdminService` resolviendo el tenant por slug, igual que el
 * widget/booking públicos. Solo expone información de marketing + disponibilidad
 * (nunca datos de clientes ni internos).
 */
/** Tope de preguntas frecuentes en la web (sale entero en la página y en Google). */
const FAQ_WEB_MAX = 100;

@Injectable()
export class LandingService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly leads: LeadsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Landing de promoción en vigor (`/promo/<slug>`, extra Web Premium) junto a
   * los datos de la web (marca, plantilla, locales y precios). Apagada,
   * caducada o sin Web Premium → 404 `promo_not_available` (la web lleva a la
   * portada); inexistente → 404 `promo_not_found` (la web da 404: antes
   * cualquier dirección inventada redirigía a la portada).
   */
  async getPromo(
    slug: string,
    promoSlug: string,
    previewToken?: string,
    viaShortPath = false,
  ): Promise<PublicPromoPageDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: { id: true, deletedAt: true },
    });
    // «No existe» (`promo_not_found`: la web da 404) no es lo mismo que «existe
    // pero ya no se sirve» (`promo_not_available`: la web lleva a la portada).
    // Antes, sin Web Premium, cualquier dirección inventada llevaba a la portada
    // con un 307 y Google la trataba como un 404 encubierto.
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'promo_not_found', message: 'No encontrado' });
    }
    const promo = await this.admin.promoLanding.findUnique({
      where: { tenantId_slug: { tenantId: tenant.id, slug: promoSlug.toLowerCase() } },
      include: { coupon: true },
    });
    if (!promo) {
      await this.throwIfPromoMoved(tenant.id, promoSlug.toLowerCase());
      throw new NotFoundException({ code: 'promo_not_found', message: 'No encontrado' });
    }
    // Por la dirección corta (`/<nombre>`) solo valen las landings que la tienen
    // activada; el resto de direcciones de un segmento son otras páginas.
    if (viaShortPath && !promo.shortPath) {
      throw new NotFoundException({ code: 'promo_not_found', message: 'No encontrado' });
    }
    if (!(await this.hasWebPremium(tenant.id))) {
      throw new NotFoundException({ code: 'promo_not_available', message: 'No encontrado' });
    }
    // Un enlace de vista previa abre también los borradores (y fuera de fechas).
    const preview =
      !!previewToken &&
      verifyPromoPreviewToken(promoPreviewKey(linkSecrets(this.config)), previewToken) === promo.id;
    if (!preview && !promoLandingIsLive(promo)) {
      throw new NotFoundException({ code: 'promo_not_available', message: 'No encontrado' });
    }
    const now = new Date();
    const c = promo.coupon;
    const couponUsable =
      !!c &&
      c.isActive &&
      (!c.validFrom || c.validFrom <= now) &&
      (!c.validUntil || c.validUntil > now) &&
      (c.maxUses === null || c.usedCount < c.maxUses);
    const site = await this.getBySlug(slug);
    // Si el cupón de la landing ya no se puede usar (caducado, agotado o
    // apagado), no se anuncia la oferta: se quitan sus dos bloques.
    const content = parsePromoLandingContent(promo.content);
    if (promo.couponId && !couponUsable) {
      content.offer.enabled = false;
      content.promotion.enabled = false;
    }
    return {
      site,
      promo: {
        id: promo.id,
        slug: promo.slug,
        headline: promo.headline,
        subheadline: promo.subheadline,
        heroImageUrl: promo.heroImageKey
          ? this.files.buildPublicUrl('public', promo.heroImageKey)
          : null,
        endsAt: promo.endsAt?.toISOString() ?? null,
        showCountdown: promo.showCountdown,
        shortPath: promo.shortPath,
        content,
        preview,
        seoTitle: promo.seoTitle,
        seoDescription: promo.seoDescription,
        indexable: promo.indexable,
        coupon:
          couponUsable && c
            ? {
                code: c.code,
                summary: couponSummary({
                  discountType: c.discountType,
                  discountValue: Number(c.discountValue),
                  minMonths: c.minMonths,
                }),
                minMonths: c.minMonths,
              }
            : null,
        facilityIds: promo.facilityIds,
        unitTypeIds: promo.unitTypeIds,
      },
    };
  }

  /**
   * Formulario de una landing en vigor → contacto con origen `landing`, el
   * tamaño que pide y la campaña de la landing. Solo admite tamaños de la
   * landing (los de sus locales si no acota tamaños) y nunca de otro tenant.
   */
  async submitPromoLead(
    slug: string,
    promoSlug: string,
    input: PromoLeadInput,
    meta: RequestMeta,
  ): Promise<{ ok: true }> {
    if (input.hp) {
      throw new BadRequestException({ code: 'invalid_payload', message: 'Solicitud no válida' });
    }
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: { id: true, deletedAt: true, status: true },
    });
    if (
      !tenant ||
      tenant.deletedAt ||
      tenant.status === 'suspended' ||
      !(await this.hasWebPremium(tenant.id))
    ) {
      throw new NotFoundException({ code: 'promo_not_available', message: 'No encontrado' });
    }
    const promo = await this.admin.promoLanding.findUnique({
      where: { tenantId_slug: { tenantId: tenant.id, slug: promoSlug.toLowerCase() } },
    });
    if (!promo || !promoLandingIsLive(promo)) {
      throw new NotFoundException({ code: 'promo_not_available', message: 'No encontrado' });
    }
    if (!parsePromoLandingContent(promo.content).contact.enabled) {
      throw new NotFoundException({ code: 'contact_disabled', message: 'No disponible' });
    }

    // Locales de la landing (todos los activos si no acota) y tamaños de esos locales.
    const facilities = await this.admin.facility.findMany({
      where: {
        tenantId: tenant.id,
        deletedAt: null,
        isActive: true,
        ...(promo.facilityIds.length > 0 ? { id: { in: promo.facilityIds } } : {}),
      },
      select: { id: true },
    });
    const facilityIds = facilities.map((f) => f.id);
    let unitTypeId: string | null = input.unitTypeId || null;
    let facilityId: string | null = facilityIds.length === 1 ? facilityIds[0]! : null;
    if (unitTypeId) {
      const allowed =
        (promo.unitTypeIds.length === 0 || promo.unitTypeIds.includes(unitTypeId)) &&
        (await this.admin.unit.findFirst({
          where: {
            tenantId: tenant.id,
            unitTypeId,
            facilityId: { in: facilityIds },
          },
          select: { facilityId: true },
        }));
      if (!allowed) {
        throw new BadRequestException({
          code: 'invalid_unit_type',
          message: 'Ese tamaño no está en esta promoción',
        });
      }
      if (!facilityId) {
        const where = await this.admin.unit.findMany({
          where: { tenantId: tenant.id, unitTypeId, facilityId: { in: facilityIds } },
          select: { facilityId: true },
          distinct: ['facilityId'],
        });
        if (where.length === 1) facilityId = where[0]!.facilityId;
      }
    } else {
      unitTypeId = null;
    }
    const lower = (v: string | undefined) => (v ? v.toLowerCase() : null);
    await this.leads.createFromPromoLanding({
      tenantId: tenant.id,
      landingId: promo.id,
      landingName: promo.name,
      name: input.name,
      phone: input.phone.replace(/\s+/g, ''),
      email: input.email || null,
      unitTypeId,
      facilityId,
      acceptsMarketing: input.acceptsMarketing ?? false,
      utmSource: lower(input.utmSource) ?? 'web',
      utmMedium: lower(input.utmMedium) ?? 'landing',
      utmCampaign: promoCampaign(promo.slug),
      clickIds: input.clickIds,
      meta,
    });
    return { ok: true };
  }

  /**
   * Visita a una landing en vigor (la manda la página al abrirse). Un mismo
   * visitante cuenta una vez cada 30 minutos por landing (recargas, volver
   * atrás). Sin IP ni datos personales.
   */
  async recordPromoVisit(slug: string, promoSlug: string, input: PromoVisitInput): Promise<void> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: { id: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) return;
    const promo = await this.admin.promoLanding.findUnique({
      where: { tenantId_slug: { tenantId: tenant.id, slug: promoSlug.toLowerCase() } },
      select: { id: true, isActive: true, startsAt: true, endsAt: true },
    });
    if (!promo || !promoLandingIsLive(promo)) return;
    const recent = await this.admin.forTenant(tenant.id).promoLandingVisit.findFirst({
      where: {
        promoLandingId: promo.id,
        visitorId: input.visitorId,
        createdAt: { gte: new Date(Date.now() - 30 * 60_000) },
      },
      select: { id: true },
    });
    if (recent) return;
    const clean = (v: string | undefined) => (v ? v.toLowerCase() : null);
    await this.admin.promoLandingVisit.create({
      data: {
        tenantId: tenant.id,
        promoLandingId: promo.id,
        visitorId: input.visitorId,
        source: clean(input.source),
        medium: clean(input.medium),
        campaign: clean(input.campaign),
      },
    });
  }

  async getBySlug(slug: string): Promise<PublicLandingDto> {
    const tenant = await this.admin.tenant.findUnique({ where: { slug } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }

    const [facilities, unitTypes, grouped, allGrouped] = await Promise.all([
      this.admin.facility.findMany({
        where: { tenantId: tenant.id, deletedAt: null, isActive: true },
        select: {
          id: true,
          publicSlug: true,
          name: true,
          address: true,
          city: true,
          postalCode: true,
          contactPhone: true,
          contactEmail: true,
          openingHours: true,
          openingExceptions: true,
          directions: true,
          mapsUrl: true,
          features: true,
          imageAlts: true,
          timezone: true,
          latitude: true,
          longitude: true,
          images: true,
          videoUrl: true,
          preOpening: true,
          openingDate: true,
          seoTitle: true,
          seoDescription: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.admin.unitType.findMany({
        where: { tenantId: tenant.id, isActive: true },
        select: {
          id: true,
          name: true,
          defaultPriceMonthly: true,
          defaultDepositAmount: true,
          propertyKind: true,
        },
      }),
      this.admin.unit.groupBy({
        by: ['facilityId', 'unitTypeId', 'areaM2'],
        where: { tenantId: tenant.id, status: 'available' },
        _count: { _all: true },
        _min: { basePriceMonthly: true },
      }),
      // Todos los trasteros (cualquier estado): qué tamaños tiene cada local.
      this.admin.unit.groupBy({
        by: ['facilityId', 'unitTypeId', 'areaM2'],
        where: { tenantId: tenant.id },
        _min: { basePriceMonthly: true },
      }),
    ]);

    // Un tipo puede tener trasteros de distintos m²: cada m² es un tamaño propio
    // (lo que se ve es lo que se asigna al reservar).
    const sizeKeyOf = (facilityId: string, unitTypeId: string, area: number | null) =>
      `${facilityId}:${unitTypeId}:${area ?? ''}`;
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
      const sizes =
        sizesByFacilityType.get(typeKey) ??
        new Map<string, { areaM2: number | null; available: number; price: number | null }>();
      sizesByFacilityType.set(typeKey, sizes);
      const key = sizeKeyOf(facilityId, unitTypeId, area);
      const cur = sizes.get(key) ?? { areaM2: area, available: 0, price: null };
      cur.available += available;
      if (minPrice != null) {
        const p = Number(minPrice);
        cur.price = cur.price == null ? p : Math.min(cur.price, p);
      }
      sizes.set(key, cur);
    };
    // Los agotados salen de todos sus trasteros (con 0 disponibles) y los
    // disponibles pisan el precio con el del más barato que se puede reservar.
    const availableKeys = new Set<string>();
    for (const g of grouped) {
      availableKeys.add(sizeKeyOf(g.facilityId, g.unitTypeId, roundAreaM2(g.areaM2)));
    }
    for (const g of allGrouped) {
      const key = sizeKeyOf(g.facilityId, g.unitTypeId, roundAreaM2(g.areaM2));
      if (!availableKeys.has(key))
        addSize(g.facilityId, g.unitTypeId, g.areaM2, 0, g._min.basePriceMonthly);
    }
    for (const g of grouped) {
      addSize(g.facilityId, g.unitTypeId, g.areaM2, g._count._all, g._min.basePriceMonthly);
    }

    // Web Premium: solo si el tenant tiene la feature se aplica la plantilla y los
    // textos personalizados; si no, se sirve `default` sin headline/about custom.
    const hasWebPremium = await this.hasWebPremium(tenant.id);
    // Texto propio de las páginas de zona y zonas cercanas: extra «SEO local».
    const areaPages = (await tenantHasFeature(this.admin, tenant.id, 'local_seo'))
      ? ((await this.areaContents([tenant.id])).get(tenant.id) ?? [])
      : [];
    let webTemplate =
      hasWebPremium && isWebTemplate(tenant.webTemplate) ? tenant.webTemplate : 'default';
    // `external` (proxy hacia la web propia del tenant) exige dominio propio
    // VERIFICADO — si se desverificó tras configurarla, cae a `default` en vez
    // de dejar una página rota (mismo criterio que el gating de `web_premium`).
    if (webTemplate === 'external' && !tenant.customDomainVerifiedAt) {
      webTemplate = 'default';
    }
    const sections = hasWebPremium
      ? parseWebSections(tenant.webSections)
      : { testimonials: false, faq: false, contact: false };
    // La nota sigue el interruptor de la sección de opiniones: si el negocio la
    // oculta, no se ve ni va al JSON-LD. Sin Web Premium no hay interruptor
    // (como las preguntas frecuentes): se ve.
    const ratingVisible = !hasWebPremium || sections.testimonials;
    const aggregateRating = ratingVisible ? await this.loadAggregateRating(tenant.id) : null;
    const [testimonials, faqs, activePromotion, latestPosts] = await Promise.all([
      sections.testimonials ? this.loadTestimonials(tenant.id) : Promise.resolve([]),
      sections.faq ? this.loadFaqs(tenant.id) : Promise.resolve([]),
      this.loadActivePromotion(tenant.id),
      hasWebPremium
        ? this.admin.blogPost.findMany({
            where: { tenantId: tenant.id, isPublished: true },
            select: BLOG_SUMMARY_SELECT,
            orderBy: { publishedAt: 'desc' },
            take: 4,
          })
        : Promise.resolve([]),
    ]);

    return {
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandColor: tenant.portalBrandColor,
      logoUrl: tenant.portalLogoUrl,
      customDomain: tenant.customDomainVerifiedAt ? tenant.customDomain : null,
      subdomainReady: await tenantSubdomainReady(this.admin, tenant),
      googleReviewUrl: tenant.googleReviewUrl,
      googleSiteVerification: tenant.googleSiteVerification,
      googleAnalyticsId: publicGa4Id(tenant),
      adConversions: await adConversionsEnabled(this.admin, tenant.id),
      webTemplate,
      webHeaderBranded: tenant.webHeaderBranded,
      webHeadline: hasWebPremium ? tenant.webHeadline : null,
      webAbout: hasWebPremium ? tenant.webAbout : null,
      webContent: hasWebPremium ? parseWebContent(tenant.webContent) : null,
      webSeo: hasWebPremium ? parseWebSeo(tenant.webSeo) : null,
      webHeroImageUrl:
        hasWebPremium && tenant.webHeroImageKey
          ? this.files.buildPublicUrl('public', tenant.webHeroImageKey)
          : null,
      webHeroBackgroundUrl:
        hasWebPremium && tenant.webHeroBackgroundKey
          ? this.files.buildPublicUrl('public', tenant.webHeroBackgroundKey)
          : null,
      // Imagen para redes: todos los planes (como el favicon). SEO web F9.
      ogImageUrl: tenant.webOgImageKey
        ? this.files.buildPublicUrl('public', tenant.webOgImageKey)
        : null,
      areaPages,
      cityPageForSingleFacility: tenant.cityPageForSingleFacility,
      areaLinks: areaPageLinks(
        resolveAreaPages(
          facilities.map((f) => ({ id: f.id, city: f.city, publicSlug: f.publicSlug })),
          areaPages,
          { cityPageForSingleFacility: tenant.cityPageForSingleFacility },
        ),
      ),
      whatsappNumber: await this.whatsappNumber(tenant.id),
      // Con el negocio suspendido el chat no responde: sin botón.
      webChatEnabled:
        tenant.status !== 'suspended' &&
        (await this.webChatEnabled(tenant.id, tenant.webChatEnabled)),
      testimonials,
      aggregateRating,
      faqs,
      faqEnabled: !hasWebPremium || sections.faq,
      contactEnabled: sections.contact,
      activePromotion,
      hasBlog: latestPosts.length > 0,
      latestBlogPosts: latestPosts.map((r) => this.blogSummary(r)),
      facilities: facilities.map((f) => ({
        id: f.id,
        publicSlug: f.publicSlug,
        name: f.name,
        address: f.address,
        city: f.city,
        postalCode: f.postalCode,
        // Sin contacto propio del local, el del negocio.
        contactPhone: f.contactPhone ?? tenant.contactPhone,
        contactEmail: f.contactEmail ?? tenant.contactEmail,
        openingHours: (f.openingHours as OpeningHours) ?? {},
        openingExceptions: (f.openingExceptions as OpeningException[]) ?? [],
        directions: f.directions,
        mapsUrl: f.mapsUrl,
        features: f.features ?? [],
        timezone: f.timezone,
        latitude: f.latitude != null ? Number(f.latitude) : null,
        longitude: f.longitude != null ? Number(f.longitude) : null,
        imageUrls: (f.images ?? []).map((key) => this.files.buildPublicUrl('public', key)),
        imageAlts: (f.images ?? []).map(
          (key) => ((f.imageAlts ?? {}) as Record<string, string>)[key] ?? null,
        ),
        videoUrl: f.videoUrl,
        preOpening: f.preOpening,
        openingDate: f.openingDate ? f.openingDate.toISOString().slice(0, 10) : null,
        // Título y descripción propios de la ficha (Web Premium, como los de la portada).
        seoTitle: hasWebPremium ? f.seoTitle : null,
        seoDescription: hasWebPremium ? f.seoDescription : null,
        // Solo los tamaños que tiene ESTE local; los que tiene pero están
        // llenos salen con available:0 ("Agotado", con lista de espera).
        // Precio = el del trastero más barato disponible de ese tamaño (es el
        // que se asigna al reservar); agotado, el más barato que tenga.
        unitTypes: unitTypes.flatMap((t) =>
          [...(sizesByFacilityType.get(`${f.id}:${t.id}`)?.values() ?? [])]
            .sort((x, y) => (x.areaM2 ?? 0) - (y.areaM2 ?? 0))
            .map((size) => ({
              id: t.id,
              name: t.name,
              available: size.available,
              priceMonthly: size.price ?? Number(t.defaultPriceMonthly),
              taxRate: rentTax(t.propertyKind).taxRate,
              areaM2: size.areaM2,
              // La fianza que pide la reserva online (`/precios` la enseña).
              depositAmount: Number(t.defaultDepositAmount),
            })),
        ),
      })),
      // Las mismas que dicen sus condiciones generales (`/precios`).
      rentalConditions: {
        moveOutEndOfMonth: tenant.moveOutEndOfMonth,
        depositReturnDays: tenant.depositReturnDays,
      },
    };
  }

  /** ¿El tenant tiene la feature `web_premium` (plan + overrides)? */
  /**
   * Número del WhatsApp Business del tenant para el botón de la web: con el
   * extra, el número activo y el botón activado (independiente de Web Premium).
   */
  private async whatsappNumber(tenantId: string): Promise<string | null> {
    const row = await this.admin.tenantWhatsappSettings.findUnique({
      where: { tenantId },
      select: { enabled: true, webButtonEnabled: true, displayPhone: true },
    });
    if (!row?.enabled || !row.webButtonEnabled) return null;
    if (!(await tenantHasFeature(this.admin, tenantId, 'whatsapp_business'))) return null;
    return waMeNumber(row.displayPhone);
  }

  /** Chat con IA de la web: con el asistente IA (plan o extra) y sin apagar. */
  private async webChatEnabled(tenantId: string, enabled: boolean): Promise<boolean> {
    if (!enabled) return false;
    return tenantHasFeature(this.admin, tenantId, 'ai_assistant');
  }

  /** Páginas de zona publicadas de cada tenant (con texto propio). */
  private async areaContents(
    tenantIds: string[],
  ): Promise<Map<string, PublicAreaPageContentDto[]>> {
    const out = new Map<string, PublicAreaPageContentDto[]>();
    if (tenantIds.length === 0) return out;
    const rows = await this.admin.webAreaPage.findMany({
      where: { tenantId: { in: tenantIds }, isPublished: true },
      orderBy: { name: 'asc' },
    });
    for (const r of rows) {
      const list = out.get(r.tenantId) ?? [];
      list.push(toAreaContent(r));
      out.set(r.tenantId, list);
    }
    return out;
  }

  private async hasWebPremium(tenantId: string): Promise<boolean> {
    const [subscription, overrides] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: { plan: { select: { slug: true, tenantFeatures: true } } },
      }),
      this.admin.tenantFeatureOverride.findMany({
        where: { tenantId, ...liveOverrideWhere() },
        select: { feature: true, enabled: true },
      }),
    ]);
    const base = subscription ? resolvePlanFeatures(subscription.plan) : [];
    const features = effectiveFeaturesFromList(
      base,
      overrides as { feature: TenantFeature; enabled: boolean }[],
    );
    return features.includes('web_premium');
  }

  /** Testimonios: valoraciones con comentario que el equipo ha publicado. */
  private async loadTestimonials(tenantId: string): Promise<PublicTestimonialDto[]> {
    const rows = await this.admin.review.findMany({
      where: {
        tenantId,
        status: 'submitted',
        // Solo las que el equipo ha elegido publicar.
        publishedOnWeb: true,
        comment: { not: null },
      },
      select: {
        comment: true,
        rating: true,
        customer: { select: { firstName: true, lastName: true, companyName: true } },
      },
      orderBy: { submittedAt: 'desc' },
      take: 6,
    });
    return rows
      .filter((r) => (r.comment ?? '').trim().length > 0)
      .map((r) => {
        const first = r.customer?.firstName?.trim() ?? '';
        const lastInitial = r.customer?.lastName?.trim()?.[0];
        // Anonimizado a «Nombre A.» (o razón social) para no exponer el apellido.
        const author =
          first || lastInitial
            ? [first, lastInitial ? `${lastInitial}.` : ''].filter(Boolean).join(' ')
            : (r.customer?.companyName ?? 'Cliente');
        return { author, comment: r.comment!.trim(), rating: r.rating };
      });
  }

  /**
   * Nota de estrellas: TODAS las valoraciones enviadas con estrellas cuyo
   * autor dio permiso para publicarlas (sin que el negocio escoja ninguna). Se
   * ve en la web (portada y ficha) y solo entonces va al JSON-LD. Null si hay
   * menos de 5 (regla de `aggregateRatingFrom`).
   */
  private async loadAggregateRating(tenantId: string): Promise<PublicAggregateRatingDto | null> {
    const rows = await this.admin.review.findMany({
      where: { tenantId, status: 'submitted', rating: { not: null }, publishConsent: true },
      select: { rating: true },
    });
    return aggregateRatingFrom(rows.map((r) => r.rating));
  }

  /** FAQ publicadas del centro de ayuda del negocio. */
  private async loadFaqs(tenantId: string): Promise<PublicFaqDto[]> {
    const rows = await this.admin.faqEntry.findMany({
      where: { tenantId, isPublished: true },
      select: { question: true, answer: true, questionEn: true, answerEn: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      // Las mismas que ve el inquilino en su área de clientes (antes se cortaba a 20).
      take: FAQ_WEB_MAX,
    });
    // Con su versión en inglés (la web en inglés la elige si está completa).
    return rows.map((r) => ({
      question: r.question,
      answer: r.answer,
      questionEn: r.questionEn,
      answerEn: r.answerEn,
    }));
  }

  /**
   * Promoción que el negocio ha marcado «Anunciar en la web», usable AHORA
   * MISMO (dentro de su ventana de fechas y sin agotar sus usos), para el banner
   * de la web pública. Su código vale en la reserva online. Base para todos los
   * tenants (no gateada por `web_premium`). Si hay varias, se destaca la creada
   * más recientemente.
   */
  private async loadActivePromotion(tenantId: string): Promise<PublicActivePromotionDto | null> {
    const now = new Date();
    const inDates = [
      { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
      { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
    ];
    const [candidates, coupons] = await Promise.all([
      this.admin.promotion.findMany({
        where: {
          tenantId,
          isActive: true,
          announceOnWeb: true,
          // Nunca las recompensas personales de un referido (código de un solo
          // uso de otra persona): la web las anunciaría a todo el mundo.
          referrals: { none: {} },
          AND: inDates,
        },
        select: {
          appliesTo: true,
          code: true,
          name: true,
          discountType: true,
          discountValue: true,
          durationMonths: true,
          maxUses: true,
          usedCount: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      // Cupones que el negocio anuncia (nunca los personales ni el del recomendado).
      this.admin.coupon.findMany({
        where: { tenantId, isActive: true, announceOnWeb: true, kind: 'standard', AND: inDates },
        select: {
          code: true,
          name: true,
          discountType: true,
          discountValue: true,
          minMonths: true,
          maxUses: true,
          usedCount: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    // Tampoco las ofertas de un trastero concreto: solo valen para ese trastero.
    const promo = candidates.find(
      (p) =>
        promotionUnitId(p.appliesTo) === null && (p.maxUses == null || p.usedCount < p.maxUses),
    );
    const coupon = coupons.find((c) => c.maxUses == null || c.usedCount < c.maxUses);
    // Se anuncia lo último que el negocio ha creado.
    if (coupon && (!promo || coupon.createdAt > promo.createdAt)) {
      return {
        code: coupon.code,
        name: coupon.name,
        discountType: coupon.discountType,
        discountValue: Number(coupon.discountValue),
        kind: 'coupon',
        minMonths: coupon.minMonths,
      };
    }
    if (!promo) return null;
    return {
      code: promo.code,
      name: promo.name,
      discountType: promo.discountType,
      discountValue: Number(promo.discountValue),
      kind: 'promotion',
      durationMonths: promo.discountType === 'free_months' ? null : promo.durationMonths,
    };
  }

  /**
   * Formulario de contacto de la web pública → crea un lead (source `web`). Solo
   * si el tenant tiene la feature `web_premium` y la sección de contacto activa.
   */
  async submitContact(
    slug: string,
    input: PublicContactInput,
    meta: RequestMeta,
  ): Promise<LeadDto> {
    if (input.hp) {
      throw new NotFoundException({ code: 'invalid_payload', message: 'Solicitud invalida' });
    }
    const tenant = await this.admin.tenant.findUnique({ where: { slug } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    const sections = (await this.hasWebPremium(tenant.id))
      ? parseWebSections(tenant.webSections)
      : { testimonials: false, faq: false, contact: false };
    if (!sections.contact) {
      throw new NotFoundException({ code: 'contact_disabled', message: 'No disponible' });
    }
    return this.leads.createFromWebContact({
      tenantId: tenant.id,
      input: {
        firstName: input.firstName,
        lastName: input.lastName || undefined,
        email: input.email,
        phone: input.phone || undefined,
        message: input.message || undefined,
        acceptsMarketing: input.acceptsMarketing ?? false,
        utmSource: input.utmSource,
        utmMedium: input.utmMedium,
        utmCampaign: input.utmCampaign,
        landingPath: input.landingPath,
        clickIds: input.clickIds,
      },
      meta,
    });
  }

  /**
   * Marca del operador por slug (ligero): nombre + color + logo. La usa el login
   * del inquilino para verse con el aspecto white-label del tenant. El color y el
   * logo NO se gatean por `web_premium` (son parte del white-label base).
   */
  /** Suspendido desde hace 15 días o más: su web deja de verse. */
  private suspendedDays(t: { canceledAt: Date | null; updatedAt: Date }): number {
    return suspensionDays(t.canceledAt ?? t.updatedAt);
  }

  private webOffline(t: { canceledAt: Date | null; updatedAt: Date }): boolean {
    return suspensionDays(t.canceledAt ?? t.updatedAt) >= SUSPENSION_WEB_OFFLINE_DAYS;
  }

  async getBrand(slug: string): Promise<PublicTenantBrandDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: {
        name: true,
        slug: true,
        portalBrandColor: true,
        portalLogoUrl: true,
        portalLogoKey: true,
        webFaviconKey: true,
        deletedAt: true,
        id: true,
        status: true,
        canceledAt: true,
        contactPhone: true,
        contactEmail: true,
        updatedAt: true,
        tags: true,
        webIndexing: true,
        ...WEB_ANALYTICS_SELECT,
        ga4ApiSecretEncrypted: true,
        subdomainReadyAt: true,
      },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    const suspended = tenant.status === 'suspended';
    const readiness = await tenantReadiness(this.admin, tenant.id);
    const bookingPending = !bookingReady(readiness);
    // Dado de baja: ya no opera aquí, así que su web no anuncia nada.
    const cancelled = tenant.status === 'cancelled';
    const showContact = suspended || cancelled || bookingPending;
    const contact = showContact
      ? await this.admin.facility.findFirst({
          where: {
            tenantId: tenant.id,
            deletedAt: null,
            isActive: true,
            OR: [{ contactPhone: { not: null } }, { contactEmail: { not: null } }],
          },
          select: { contactPhone: true, contactEmail: true },
          orderBy: { createdAt: 'asc' },
        })
      : null;
    return {
      portalUnavailable: suspended,
      webUnavailable: cancelled || (suspended && this.webOffline(tenant)),
      webPending: !webPublished(readiness),
      bookingPending,
      contactPhone: showContact ? (tenant.contactPhone ?? contact?.contactPhone ?? null) : null,
      contactEmail: showContact ? (tenant.contactEmail ?? contact?.contactEmail ?? null) : null,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandColor: tenant.portalBrandColor,
      logoUrl: tenant.portalLogoUrl,
      logoUploaded: tenant.portalLogoKey !== null,
      faviconUrl: tenant.webFaviconKey
        ? this.files.buildPublicUrl('public', tenant.webFaviconKey)
        : null,
      // Indexación del tenant (D3): la misma decisión que el sitemap.
      noindex: !decideWebIndexing({
        webPublished: webPublished(readiness),
        status: tenant.status,
        isDemo: tenant.tags.includes(DEMO_TENANT_TAG),
        suspendedDays: tenant.status === 'suspended' ? this.suspendedDays(tenant) : null,
        mode: tenant.webIndexing as WebIndexingMode,
      }).indexable,
      googleAnalyticsId: publicGa4Id(tenant),
      // El primer pago lo manda el servidor: la vuelta del pago no lo repite.
      serverConversion: await tenantServerConversionActive(this.admin, tenant),
      customDomain: tenant.customDomainVerifiedAt ? tenant.customDomain : null,
      subdomainReady: await tenantSubdomainReady(this.admin, tenant),
      webAnalytics: publicWebAnalytics(tenant),
    };
  }

  /**
   * Bytes del logo subido por el tenant (para dibujar el icono de su app). Solo
   * el subido: una dirección pegada nunca se descarga desde el servidor.
   */
  async getUploadedLogo(slug: string): Promise<{ bytes: Buffer; mimeType: string }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: { portalLogoKey: true, deletedAt: true },
    });
    const key = tenant && !tenant.deletedAt ? tenant.portalLogoKey : null;
    if (!key) throw new NotFoundException({ code: 'logo_not_found', message: 'Sin logo' });
    const bytes = await this.files.getObject({ bucket: 'public', key });
    return { bytes, mimeType: key.endsWith('.jpg') ? 'image/jpeg' : 'image/png' };
  }

  /** Landing de un único local por su `publicSlug`. */
  async getFacilityBySlug(
    tenantSlug: string,
    facilitySlug: string,
  ): Promise<PublicFacilityLandingDto> {
    const full = await this.getBySlug(tenantSlug);
    const facility = full.facilities.find(
      (f: PublicLandingFacilityDto) => f.publicSlug === facilitySlug,
    );
    if (!facility) {
      // Dirección antigua de un local: la web redirige a la actual.
      const moved = await this.admin.facilitySlugRedirect.findFirst({
        where: {
          oldSlug: facilitySlug,
          tenant: { slug: tenantSlug },
          facility: { deletedAt: null, isActive: true },
        },
        select: { facility: { select: { publicSlug: true } } },
      });
      throw new NotFoundException({
        code: moved?.facility.publicSlug ? 'facility_moved' : 'facility_not_found',
        message: 'No encontrado',
        ...(moved?.facility.publicSlug ? { details: { slug: moved.facility.publicSlug } } : {}),
      });
    }
    return {
      tenantName: full.tenantName,
      tenantSlug: full.tenantSlug,
      brandColor: full.brandColor,
      logoUrl: full.logoUrl,
      customDomain: full.customDomain,
      subdomainReady: full.subdomainReady ?? false,
      webTemplate: full.webTemplate,
      webHeaderBranded: full.webHeaderBranded,
      hasBlog: full.hasBlog,
      googleAnalyticsId: full.googleAnalyticsId,
      adConversions: full.adConversions ?? false,
      whatsappNumber: full.whatsappNumber,
      webChatEnabled: full.webChatEnabled,
      aggregateRating: full.aggregateRating,
      googleReviewUrl: full.googleReviewUrl,
      facility,
      ...(() => {
        const pages = resolveAreaPages(full.facilities, full.areaPages, {
          cityPageForSingleFacility: full.cityPageForSingleFacility,
        });
        const city = cityPageOfFacility(pages, facility.id);
        // Su ciudad solo tiene este local: la página de la ciudad muestra esta
        // ficha y la ficha redirige a ella.
        const own = cityPageReplacingFacility(pages, facility.id);
        return {
          cityPage: city ? { name: city.name, slug: city.slug } : null,
          areaPage: own ? { name: own.name, slug: own.slug, content: own.content } : null,
          singleFacility: full.facilities.length === 1,
          areaLinks: full.areaLinks,
        };
      })(),
    };
  }

  /**
   * Qué hacer con `<slug>.<plataforma>` (SEO web, D4): redirigir al dominio propio
   * verificado, servir la web del negocio o dar 404. Sin dominio propio, la
   * función de dominio no cuenta: el subdominio es la entrada de cada negocio.
   */
  async resolveSubdomain(slug: string): Promise<ResolveSubdomainDto> {
    const name = slug.trim().toLowerCase();
    if (!name || isReservedTenantSlug(name)) return RESOLVE_SUBDOMAIN_NOT_FOUND;
    const tenant = await this.admin.tenant.findUnique({
      where: { slug: name },
      select: {
        id: true,
        status: true,
        deletedAt: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        subdomainReadyAt: true,
        cityPageForSingleFacility: true,
      },
    });
    if (!tenant || tenant.deletedAt) return RESOLVE_SUBDOMAIN_NOT_FOUND;
    // Dominio propio verificado y con la función en su plan: el subdominio le
    // redirige (308). Sin la función (bajó de plan) vuelve a servirse aquí.
    const redirectHost =
      tenant.customDomain &&
      tenant.customDomainVerifiedAt &&
      (await tenantHasFeature(this.admin, tenant.id, 'custom_domain'))
        ? tenant.customDomain
        : null;
    const readiness = await tenantReadiness(this.admin, tenant.id);
    const serves = subdomainServesWeb({
      webPublished: webPublished(readiness),
      status: tenant.status,
    });
    return {
      found: true,
      tenantSlug: name,
      redirectHost,
      serves,
      replacedFacilities:
        redirectHost || serves
          ? await this.replacedFacilities(tenant.id, tenant.cityPageForSingleFacility)
          : {},
      // Proxy Host y certificado hechos (panel admin → Subdominios) o
      // subdominios comodín activos (§239). Hasta entonces `/s/<slug>` no
      // redirige al subdominio.
      ready: await tenantSubdomainReady(this.admin, tenant),
    };
  }

  /**
   * Locales cuya ficha sustituye la página de su ciudad (único local de la
   * ciudad o D1): `publicSlug` → `trasteros-en-<ciudad>`. El middleware lo usa
   * para que `trasteros.pro/s/<slug>/<local>` y el subdominio vayan en un solo
   * salto a la página final (antes, al subdominio o dominio propio y de ahí, a
   * la ciudad).
   */
  private async replacedFacilities(
    tenantId: string,
    cityPageForSingleFacility: boolean,
  ): Promise<Record<string, string>> {
    const all = await this.admin.facility.findMany({
      where: { tenantId, deletedAt: null, isActive: true },
      select: { id: true, publicSlug: true, city: true },
    });
    const out: Record<string, string> = {};
    for (const f of all) {
      if (!f.publicSlug) continue;
      const path = facilityPagePath(f, all, { cityPageForSingleFacility });
      if (path && path !== f.publicSlug && cityFromPageSlug(path)) out[f.publicSlug] = path;
    }
    return out;
  }

  /**
   * Resuelve un dominio propio ACTIVO (verificado) → slug del tenant. Lo
   * consume el middleware del web para reescribir `midominio.com/` a la landing
   * del tenant. 404 si el host no está registrado y verificado.
   */
  async resolveDomain(host: string): Promise<ResolveDomainDto> {
    const domain = host.trim().toLowerCase();
    if (!isValidCustomDomain(domain)) {
      throw new NotFoundException({ code: 'domain_not_found', message: 'No encontrado' });
    }
    // La web responde con y sin `www.`: el guardado es el principal y la otra
    // forma redirige a él. Si (de antes) hay dos cuentas con cada forma, gana
    // la que coincide exacta.
    const candidates = await this.admin.tenant.findMany({
      where: {
        customDomain: { in: customDomainHosts(domain) },
        customDomainVerifiedAt: { not: null },
        deletedAt: null,
      },
      select: {
        id: true,
        slug: true,
        webTemplate: true,
        externalSiteUrl: true,
        customDomain: true,
      },
    });
    const tenant = candidates.find((c) => c.customDomain === domain) ?? candidates[0] ?? null;
    // Sin la función de dominio propio en su plan (bajó de plan, perdió el
    // extra) la web deja de servirse bajo ese dominio.
    if (!tenant || !(await tenantHasFeature(this.admin, tenant.id, 'custom_domain'))) {
      throw new NotFoundException({ code: 'domain_not_found', message: 'No encontrado' });
    }
    // Igual que `getBySlug`: si el tenant perdió `web_premium` (downgrade,
    // quitar el override, impago que suspende features) el proxy de web
    // externa deja de activarse — sin esto seguía sirviendo indefinidamente
    // sin volver a pagar el add-on.
    const hasExternalSite =
      tenant.webTemplate === 'external' &&
      tenant.externalSiteUrl != null &&
      (await this.hasWebPremium(tenant.id));
    return {
      tenantSlug: tenant.slug,
      hasExternalSite,
      canonicalHost: tenant.customDomain ?? domain,
    };
  }

  /**
   * URL base de la web externa del tenant (ligero, solo para la ruta de proxy
   * `/tenant-site/<slug>` del web) — SIN las consultas de `getBySlug`
   * (facilities/testimonios/FAQ), que no hacen falta para cada asset. 404 si
   * el tenant no existe, no usa la plantilla `external`, o no tiene URL.
   */
  async getExternalSite(slug: string): Promise<ExternalSiteDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: {
        id: true,
        webTemplate: true,
        externalSiteUrl: true,
        deletedAt: true,
        status: true,
        canceledAt: true,
        updatedAt: true,
      },
    });
    if (
      !tenant ||
      tenant.deletedAt ||
      (tenant.status === 'suspended' && this.webOffline(tenant)) ||
      tenant.webTemplate !== 'external' ||
      !tenant.externalSiteUrl
    ) {
      throw new NotFoundException({ code: 'external_site_not_found', message: 'No encontrado' });
    }
    // Mismo gating que `resolveDomain`/`getBySlug`: sin `web_premium` el proxy
    // no debe seguir sirviendo la web externa aunque quede configurada en BD.
    if (!(await this.hasWebPremium(tenant.id))) {
      throw new NotFoundException({ code: 'external_site_not_found', message: 'No encontrado' });
    }
    return { baseUrl: tenant.externalSiteUrl };
  }

  /**
   * URLs indexables para el sitemap: tenants activos (con suscripción no
   * cancelada) + los slugs de sus locales activos + los de sus entradas de
   * blog publicadas. Nota: expone los slugs públicos de todos los tenants en
   * el dominio compartido (las landings ya son públicas); si se quiere por
   * dominio propio, filtrar aquí. Los slugs de blog no se filtran por
   * `web_premium` (solo puede haber posts publicados si el tenant tiene la
   * feature al escribirlos; si la pierde después, el edge case de un slug
   * huérfano en el sitemap es menor — el endpoint público 404 igualmente).
   */
  /**
   * La web de un negocio sin publicar no existe para el público: da 404 (la
   * página enseña que está en preparación y no se indexa).
   */
  async assertWebPublished(slug: string): Promise<void> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (tenant && !webPublished(await tenantReadiness(this.admin, tenant.id))) {
      throw new NotFoundException({ code: 'web_not_published', message: 'No encontrado' });
    }
  }

  /**
   * `onlySlug`: solo ese negocio (el `sitemap.xml` de su dominio propio, que no
   * tiene que esperar a que se recalcule el de todos: SEO web, menor 6).
   */
  async sitemap(onlySlug?: string): Promise<PublicSitemapDto> {
    // Mismo criterio que la web (`decideWebIndexing`): publicada (cuenta verificada
    // y local activo), modo no «off» y, en automático, negocio activo o en prueba y
    // no demo. Con el modo automático, el resultado es el de siempre.
    const only = onlySlug?.trim().toLowerCase();
    const candidates = await this.admin.tenant.findMany({
      where: {
        ...(only ? { slug: only } : {}),
        deletedAt: null,
        webIndexing: { not: 'off' },
        users: { some: { emailVerifiedAt: { not: null } } },
        facilities: { some: { deletedAt: null, isActive: true } },
      },
      select: {
        id: true,
        slug: true,
        updatedAt: true,
        createdAt: true,
        webContentUpdatedAt: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        status: true,
        tags: true,
        webIndexing: true,
        canceledAt: true,
        cityPageForSingleFacility: true,
      },
    });
    const singleCityBySlug = new Map(
      candidates.map((t) => [t.slug, t.cityPageForSingleFacility] as const),
    );
    const tenants = candidates.filter(
      (t) =>
        decideWebIndexing({
          webPublished: true,
          status: t.status,
          isDemo: t.tags.includes(DEMO_TENANT_TAG),
          suspendedDays: t.status === 'suspended' ? this.suspendedDays(t) : null,
          mode: t.webIndexing as WebIndexingMode,
        }).inSitemap,
    );
    if (tenants.length === 0) return { entries: [] };
    const scope = only ? { tenantId: { in: tenants.map((t) => t.id) } } : {};

    const [facilities, blogPosts, promos] = await Promise.all([
      this.admin.facility.findMany({
        where: { ...scope, deletedAt: null, isActive: true },
        select: {
          id: true,
          publicSlug: true,
          city: true,
          tenantId: true,
          updatedAt: true,
          tenant: { select: { slug: true } },
        },
      }),
      this.admin.blogPost.findMany({
        where: { ...scope, isPublished: true },
        select: { slug: true, updatedAt: true, tenantId: true, tenant: { select: { slug: true } } },
      }),
      this.admin.promoLanding.findMany({
        where: { ...scope, indexable: true, isActive: true },
        select: {
          slug: true,
          shortPath: true,
          isActive: true,
          startsAt: true,
          endsAt: true,
          tenantId: true,
          updatedAt: true,
          tenant: { select: { slug: true } },
        },
      }),
    ]);
    const lastmods = await this.sitemapLastmods(tenants, facilities);
    const bySlug = new Map<string, string[]>();
    const facilitiesByTenant = new Map<
      string,
      { id: string; city: string | null; publicSlug: string | null; tenantId: string }[]
    >();
    for (const f of facilities) {
      const all = facilitiesByTenant.get(f.tenant.slug) ?? [];
      all.push(f);
      facilitiesByTenant.set(f.tenant.slug, all);
      if (!f.publicSlug) continue;
      const list = bySlug.get(f.tenant.slug) ?? [];
      list.push(f.publicSlug);
      bySlug.set(f.tenant.slug, list);
    }
    // El blog y las landings solo se sirven con Web Premium: sin él no se listan.
    const premium = new Map<string, boolean>();
    const hasPremium = async (tenantId: string) => {
      if (!premium.has(tenantId)) premium.set(tenantId, await this.hasWebPremium(tenantId));
      return premium.get(tenantId)!;
    };
    const blogByTenant = new Map<string, { slug: string; updatedAt: string }[]>();
    for (const p of blogPosts) {
      if (!(await hasPremium(p.tenantId))) continue;
      const list = blogByTenant.get(p.tenant.slug) ?? [];
      list.push({ slug: p.slug, updatedAt: p.updatedAt.toISOString() });
      blogByTenant.set(p.tenant.slug, list);
    }
    const promosByTenant = new Map<string, string[]>();
    const shortPromosByTenant = new Map<string, string[]>();
    const promoDates = new Map<string, Record<string, string>>();
    for (const p of promos) {
      if (!promoLandingIsLive(p) || !(await hasPremium(p.tenantId))) continue;
      const list = promosByTenant.get(p.tenant.slug) ?? [];
      list.push(p.slug);
      promosByTenant.set(p.tenant.slug, list);
      const dates = promoDates.get(p.tenant.slug) ?? {};
      dates[p.slug] = maxDate(p.updatedAt, lastmods.web.get(p.tenantId)).toISOString();
      promoDates.set(p.tenant.slug, dates);
      if (p.shortPath) {
        const short = shortPromosByTenant.get(p.tenant.slug) ?? [];
        short.push(p.slug);
        shortPromosByTenant.set(p.tenant.slug, short);
      }
    }

    // Páginas de zona con texto propio: solo con «SEO local» (como en la web).
    const seoTenantIds: string[] = [];
    for (const tenantId of new Set(facilities.map((f) => f.tenantId))) {
      if (await tenantHasFeature(this.admin, tenantId, 'local_seo')) seoTenantIds.push(tenantId);
    }
    const areaByTenant = await this.areaContents(seoTenantIds);

    return {
      entries: tenants.map((t) => {
        const posts = blogByTenant.get(t.slug) ?? [];
        return {
          tenantSlug: t.slug,
          updatedAt: t.updatedAt.toISOString(),
          ...(() => {
            const own = facilitiesByTenant.get(t.slug) ?? [];
            const tenantId = own[0]?.tenantId;
            const pages = resolveAreaPages(own, (tenantId && areaByTenant.get(tenantId)) || [], {
              cityPageForSingleFacility: singleCityBySlug.get(t.slug) === true,
            });
            // Con un solo local su ficha apunta a la portada, y la del único
            // local de una ciudad, a la página de la ciudad: no van al sitemap.
            const replaced = new Set(
              pages.flatMap((p) => (p.soleFacility?.publicSlug ? [p.soleFacility.publicSlug] : [])),
            );
            const facilitySlugs =
              own.length > 1 ? (bySlug.get(t.slug) ?? []).filter((s) => !replaced.has(s)) : [];
            const indexable = pages.filter((p) => p.indexable);
            const web = lastmods.web.get(t.id);
            const facilityDate = (f: { id: string }) => lastmods.facility.get(f.id) ?? web;
            const areaDates = lastmods.area.get(t.id);
            return {
              facilitySlugs,
              citySlugs: indexable.map((p) => p.slug),
              // `lastmod` real de cada página (SEO web M11): la fecha en que
              // cambió lo que enseña, nunca la de la petición.
              lastmods: {
                site: (lastmods.site.get(t.id) ?? t.createdAt).toISOString(),
                contact: (lastmods.contact.get(t.id) ?? t.createdAt).toISOString(),
                facilities: Object.fromEntries(
                  own
                    .filter((f) => f.publicSlug && facilitySlugs.includes(f.publicSlug))
                    .map((f) => [f.publicSlug!, (facilityDate(f) ?? t.createdAt).toISOString()]),
                ),
                cities: Object.fromEntries(
                  indexable.map((p) => [
                    p.slug,
                    maxDate(
                      areaDates?.get(p.slug),
                      web,
                      ...p.facilities.map(facilityDate),
                    ).toISOString(),
                  ]),
                ),
                promos: promoDates.get(t.slug) ?? {},
              },
            };
          })(),
          blogPostSlugs: posts.map((p) => p.slug),
          blogPosts: posts,
          promoSlugs: promosByTenant.get(t.slug) ?? [],
          promoShortSlugs: shortPromosByTenant.get(t.slug) ?? [],
          customDomain: t.customDomainVerifiedAt ? t.customDomain : null,
        };
      }),
    };
  }

  /**
   * Fechas del último cambio de lo que enseña cada página de la web de los
   * negocios del sitemap (SEO web M11), sin la hora de la petición:
   * - `web`: ajustes, marca, textos y FAQ del negocio (`web_content_updated_at`,
   *   y la última pregunta frecuente guardada); sin cambios, la fecha de alta.
   * - `facility`: la ficha de un local (sus datos, sus trasteros —precio y
   *   disponibilidad— y los tamaños del negocio) y lo anterior.
   * - `site` (portada y /precios): lo anterior de todos sus locales, también de
   *   los borrados o desactivados (dejan de salir).
   * - `contact`: la web y los datos de sus locales (dirección, horario, contacto).
   * - `area`: la fecha de cada página de zona con texto propio.
   */
  private async sitemapLastmods(
    tenants: { id: string; createdAt: Date; webContentUpdatedAt: Date | null }[],
    facilities: { id: string; tenantId: string; updatedAt: Date }[],
  ): Promise<{
    web: Map<string, Date>;
    site: Map<string, Date>;
    contact: Map<string, Date>;
    facility: Map<string, Date>;
    area: Map<string, Map<string, Date>>;
  }> {
    const tenantIds = tenants.map((t) => t.id);
    const ids = new Set(tenantIds);
    const own = facilities.filter((f) => ids.has(f.tenantId));
    const [allFacilities, unitTypes, units, faqs, areas] = await Promise.all([
      this.admin.facility.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: tenantIds } },
        _max: { updatedAt: true },
      }),
      this.admin.unitType.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: tenantIds } },
        _max: { updatedAt: true },
      }),
      this.admin.unit.groupBy({
        by: ['facilityId'],
        where: { facilityId: { in: own.map((f) => f.id) } },
        _max: { updatedAt: true },
      }),
      this.admin.faqEntry.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: tenantIds } },
        _max: { updatedAt: true },
      }),
      this.admin.webAreaPage.findMany({
        where: { tenantId: { in: tenantIds } },
        select: { tenantId: true, slug: true, updatedAt: true },
      }),
    ]);
    const byTenant = (rows: { tenantId: string; _max: { updatedAt: Date | null } }[]) =>
      new Map(rows.map((r) => [r.tenantId, r._max.updatedAt] as const));
    const facilityMax = byTenant(allFacilities);
    const unitTypeMax = byTenant(unitTypes);
    const faqMax = byTenant(faqs);
    const unitMax = new Map(units.map((r) => [r.facilityId, r._max.updatedAt] as const));

    const web = new Map<string, Date>();
    const site = new Map<string, Date>();
    const contact = new Map<string, Date>();
    for (const t of tenants) {
      const w = maxDate(t.webContentUpdatedAt ?? t.createdAt, faqMax.get(t.id));
      web.set(t.id, w);
      contact.set(t.id, maxDate(w, facilityMax.get(t.id)));
    }
    const facility = new Map<string, Date>();
    for (const f of own) {
      const d = maxDate(
        web.get(f.tenantId),
        f.updatedAt,
        unitMax.get(f.id),
        unitTypeMax.get(f.tenantId),
      );
      facility.set(f.id, d);
      site.set(f.tenantId, maxDate(site.get(f.tenantId), d));
    }
    for (const t of tenants) {
      site.set(t.id, maxDate(site.get(t.id), contact.get(t.id), unitTypeMax.get(t.id)));
    }
    const area = new Map<string, Map<string, Date>>();
    for (const a of areas) {
      const m = area.get(a.tenantId) ?? new Map<string, Date>();
      m.set(a.slug, a.updatedAt);
      area.set(a.tenantId, m);
    }
    return { web, site, contact, facility, area };
  }

  /** Tenant + marca, exige la feature `web_premium` — usado por el blog público. */
  private async requireBlogTenant(slug: string): Promise<{
    id: string;
    name: string;
    slug: string;
    brandColor: string | null;
    logoUrl: string | null;
    customDomain: string | null;
    subdomainReady: boolean;
    googleAnalyticsId: string | null;
    webTemplate: string;
    webHeaderBranded: boolean;
    timezone: string;
    blogSettings: unknown;
    status: string;
  }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { slug },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        blogSettings: true,
        timezone: true,
        deletedAt: true,
        portalBrandColor: true,
        portalLogoUrl: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        subdomainReadyAt: true,
        googleAnalyticsId: true,
        webAnalyticsEnabled: true,
        webTemplate: true,
        webHeaderBranded: true,
      },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    if (!(await this.hasWebPremium(tenant.id))) {
      throw new NotFoundException({ code: 'blog_not_available', message: 'No encontrado' });
    }
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      brandColor: tenant.portalBrandColor,
      logoUrl: tenant.portalLogoUrl,
      customDomain: tenant.customDomainVerifiedAt ? tenant.customDomain : null,
      subdomainReady: await tenantSubdomainReady(this.admin, tenant),
      googleAnalyticsId: publicGa4Id(tenant),
      // El blog ya exige Web Premium: la plantilla elegida vale tal cual (salvo `external`).
      webTemplate:
        isWebTemplate(tenant.webTemplate) && tenant.webTemplate !== 'external'
          ? tenant.webTemplate
          : 'default',
      webHeaderBranded: tenant.webHeaderBranded,
      timezone: tenant.timezone,
      blogSettings: tenant.blogSettings,
      status: tenant.status,
    };
  }

  /**
   * Cupones anunciados en una entrada que se pueden usar ahora: activos, en
   * fecha, con usos y de los normales (no los personales ni el de referidos).
   * Solo el código y el resumen del descuento, como el aviso de la web.
   */
  private async blogCoupons(tenantId: string, markdown: string): Promise<PublicBlogCouponDto[]> {
    const codes = blogCouponCodes(markdown);
    if (codes.length === 0) return [];
    const now = new Date();
    const rows = await this.admin.coupon.findMany({
      where: {
        tenantId,
        isActive: true,
        kind: 'standard',
        OR: codes.map((code) => ({ code: insensitiveEquals(code) })),
        AND: [
          { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
          { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
        ],
      },
      select: {
        code: true,
        discountType: true,
        discountValue: true,
        minMonths: true,
        maxUses: true,
        usedCount: true,
      },
    });
    return rows
      .filter((c) => c.maxUses === null || c.usedCount < c.maxUses)
      .map((c) => ({
        code: c.code.toUpperCase(),
        summary: couponSummary({
          discountType: c.discountType,
          discountValue: Number(c.discountValue),
          minMonths: c.minMonths,
        }),
      }));
  }

  /** Formulario corto de una entrada del blog → contacto con origen `blog` y su campaña. */
  async submitBlogLead(
    slug: string,
    postSlug: string,
    input: BlogLeadInput,
    meta: RequestMeta,
  ): Promise<{ ok: true }> {
    if (input.hp) {
      throw new BadRequestException({ code: 'invalid_payload', message: 'Solicitud no válida' });
    }
    const tenant = await this.requireBlogTenant(slug);
    if (tenant.status === 'suspended' || tenant.status === 'cancelled') {
      throw new NotFoundException({ code: 'blog_not_available', message: 'No encontrado' });
    }
    const post = await this.admin.blogPost.findFirst({
      where: { tenantId: tenant.id, slug: postSlug, isPublished: true },
      select: { slug: true, title: true },
    });
    if (!post) {
      throw new NotFoundException({ code: 'blog_post_not_found', message: 'No encontrado' });
    }
    const lower = (v: string | undefined) => (v ? v.toLowerCase() : null);
    await this.leads.createFromBlogPost({
      tenantId: tenant.id,
      postTitle: post.title,
      name: input.name,
      phone: input.phone ? input.phone.replace(/\s+/g, '') : null,
      email: input.email || null,
      acceptsMarketing: input.acceptsMarketing ?? false,
      utmSource: lower(input.utmSource) ?? 'blog',
      utmMedium: lower(input.utmMedium) ?? 'cta',
      utmCampaign: blogCampaign(post.slug),
      landingPath: `/blog/${post.slug}`,
      clickIds: input.clickIds,
      meta,
    });
    return { ok: true };
  }

  /**
   * Locales enlazables del tenant (con `publicSlug`) + su precio más bajo
   * disponible — enlazado interno del blog hacia las páginas que convierten.
   */
  private async loadFacilityLinks(tenantId: string): Promise<PublicBlogFacilityLinkDto[]> {
    const [all, tenant, unitTypes, grouped] = await Promise.all([
      // Todos los locales activos: la dirección pública de uno depende de los
      // demás (único de su ciudad, un solo local…).
      this.admin.facility.findMany({
        where: { tenantId, deletedAt: null, isActive: true },
        select: { id: true, publicSlug: true, name: true, city: true },
        orderBy: { name: 'asc' },
      }),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { cityPageForSingleFacility: true },
      }),
      this.admin.unitType.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, propertyKind: true },
      }),
      // Precio del trastero más barato disponible de cada tamaño y local.
      this.admin.unit.groupBy({
        by: ['facilityId', 'unitTypeId'],
        where: { tenantId, status: 'available' },
        _min: { basePriceMonthly: true },
      }),
    ]);
    const taxById = new Map(unitTypes.map((t) => [t.id, rentTax(t.propertyKind).taxRate]));
    const facilities = all.filter((f) => f.publicSlug);
    const pathOptions = { cityPageForSingleFacility: tenant?.cityPageForSingleFacility === true };
    return facilities.map((f) => {
      let min: number | null = null;
      for (const g of grouped) {
        if (g.facilityId !== f.id || g._min.basePriceMonthly == null) continue;
        // Un trastero a 0 € está mal configurado: no es un precio «desde».
        if (Number(g._min.basePriceMonthly) <= 0) continue;
        const tax = taxById.get(g.unitTypeId);
        if (tax === undefined) continue; // tipo inactivo
        const gross = Number(g._min.basePriceMonthly) * (1 + tax / 100);
        if (min === null || gross < min) min = gross;
      }
      return {
        publicSlug: f.publicSlug!,
        // La página a la que se enlaza (la de su ciudad o la portada si la
        // sustituyen): los enlaces del blog no pasan por una redirección.
        pagePath: facilityPagePath(f, all, pathOptions) ?? f.publicSlug!,
        name: f.name,
        city: f.city,
        fromPriceMonthly: min !== null ? Math.round(min * 100) / 100 : null,
      };
    });
  }

  /** Entradas de blog publicadas del tenant (`/s/<slug>/blog`). */
  async listBlogPosts(slug: string): Promise<PublicBlogListDto> {
    const tenant = await this.requireBlogTenant(slug);
    const [rows, facilities] = await Promise.all([
      this.admin.blogPost.findMany({
        where: { tenantId: tenant.id, isPublished: true },
        select: BLOG_SUMMARY_SELECT,
        orderBy: { publishedAt: 'desc' },
        take: 100,
      }),
      this.loadFacilityLinks(tenant.id),
    ]);
    return {
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandColor: tenant.brandColor,
      logoUrl: tenant.logoUrl,
      customDomain: tenant.customDomain,
      subdomainReady: tenant.subdomainReady,
      webTemplate: tenant.webTemplate,
      webHeaderBranded: tenant.webHeaderBranded,
      googleAnalyticsId: tenant.googleAnalyticsId,
      facilities,
      posts: rows.map((r) => this.blogSummary(r)),
      timezone: tenant.timezone,
    };
  }

  /** Una entrada de blog publicada por su slug (`/s/<slug>/blog/<postSlug>`). */
  async getBlogPost(slug: string, postSlug: string): Promise<PublicBlogPostDto> {
    const tenant = await this.requireBlogTenant(slug);
    const [row, facilities] = await Promise.all([
      this.admin.blogPost.findFirst({
        where: { tenantId: tenant.id, slug: postSlug, isPublished: true },
      }),
      this.loadFacilityLinks(tenant.id),
    ]);
    if (!row) {
      // Dirección antigua de una entrada: la web redirige (308) a la actual.
      const moved = await this.movedTarget(tenant.id, 'blog', postSlug);
      const target = moved
        ? await this.admin.blogPost.findFirst({
            where: { tenantId: tenant.id, id: moved, isPublished: true },
            select: { slug: true },
          })
        : null;
      throw new NotFoundException({
        code: target ? 'blog_post_moved' : 'blog_post_not_found',
        message: 'No encontrado',
        ...(target ? { details: { slug: target.slug, customDomain: tenant.customDomain } } : {}),
      });
    }
    const [related, coupons] = await Promise.all([
      this.relatedBlogPosts(tenant.id, row.id, row.relatedPostIds),
      this.blogCoupons(tenant.id, row.contentMarkdown),
    ]);
    return {
      blogSettings: parseBlogSettings(tenant.blogSettings),
      coupons,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      brandColor: tenant.brandColor,
      logoUrl: tenant.logoUrl,
      customDomain: tenant.customDomain,
      subdomainReady: tenant.subdomainReady,
      webTemplate: tenant.webTemplate,
      webHeaderBranded: tenant.webHeaderBranded,
      googleAnalyticsId: tenant.googleAnalyticsId,
      facilities,
      timezone: tenant.timezone,
      post: {
        slug: row.slug,
        title: row.title,
        excerpt: row.excerpt,
        contentMarkdown: row.contentMarkdown,
        coverImageUrl: row.coverImageKey
          ? this.files.buildPublicUrl('public', row.coverImageKey)
          : null,
        coverImageAlt: row.coverImageAlt || row.title,
        seoTitle: row.seoTitle,
        seoDescription: row.seoDescription,
        authorName: row.authorName,
        categories: row.categories,
        showToc: row.showToc,
        publishedAt: row.publishedAt!.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
      related,
    };
  }

  /** Página a la que lleva una dirección antigua del blog o de una landing, o null. */
  private async movedTarget(
    tenantId: string,
    kind: 'blog' | 'promo',
    oldSlug: string,
  ): Promise<string | null> {
    const row = await this.admin.webSlugRedirect.findUnique({
      where: { tenantId_kind_oldSlug: { tenantId, kind, oldSlug } },
      select: { targetId: true },
    });
    return row?.targetId ?? null;
  }

  /**
   * Dirección antigua de una landing de promoción: 404 `promo_moved` con la
   * actual para que la web responda 308 (los enlaces y QR repartidos siguen
   * valiendo). Si no lo es, no hace nada.
   */
  private async throwIfPromoMoved(tenantId: string, oldSlug: string): Promise<void> {
    const moved = await this.movedTarget(tenantId, 'promo', oldSlug);
    if (!moved) return;
    const target = await this.admin.promoLanding.findFirst({
      where: { tenantId, id: moved },
      select: { slug: true, shortPath: true },
    });
    if (!target) return;
    throw new NotFoundException({
      code: 'promo_moved',
      message: 'No encontrado',
      details: { slug: target.slug, shortPath: target.shortPath },
    });
  }

  private blogSummary(r: Prisma.BlogPostGetPayload<{ select: typeof BLOG_SUMMARY_SELECT }>) {
    return {
      slug: r.slug,
      title: r.title,
      excerpt: r.excerpt,
      coverImageUrl: r.coverImageKey ? this.files.buildPublicUrl('public', r.coverImageKey) : null,
      coverImageAlt: r.coverImageAlt || r.title,
      // `isPublished:true` siempre trae `publishedAt` (se fija al publicar).
      publishedAt: r.publishedAt!.toISOString(),
      categories: r.categories,
      readingMinutes: blogReadingMinutes(r.contentMarkdown),
    };
  }

  /**
   * «Te puede interesar»: las elegidas a mano que sigan publicadas, en su
   * orden; sin ninguna, las 3 últimas publicadas (sin la propia).
   */
  private async relatedBlogPosts(tenantId: string, postId: string, chosen: string[]) {
    if (chosen.length > 0) {
      const rows = await this.admin.blogPost.findMany({
        where: { tenantId, id: { in: chosen, not: postId }, isPublished: true },
        select: { ...BLOG_SUMMARY_SELECT, id: true },
      });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = chosen.flatMap((id) => {
        const r = byId.get(id);
        return r ? [r] : [];
      });
      if (ordered.length > 0) return ordered.map((r) => this.blogSummary(r));
    }
    const latest = await this.admin.blogPost.findMany({
      where: { tenantId, isPublished: true, id: { not: postId } },
      select: BLOG_SUMMARY_SELECT,
      orderBy: { publishedAt: 'desc' },
      take: 3,
    });
    return latest.map((r) => this.blogSummary(r));
  }
}

/** La fecha más reciente de las que hay (para el `lastmod` del sitemap, SEO M11). */
function maxDate(...dates: (Date | null | undefined)[]): Date {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d > best)) best = d;
  return best ?? new Date(0);
}
