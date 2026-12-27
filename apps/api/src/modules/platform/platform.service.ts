import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type PlatformWebsite } from '@storageos/database';
import {
  bannerAudienceCovers,
  bannerContentChanged,
  bannerMatchesTenant,
  bannerReachByState,
  comparePlatformBanners,
  serviceStatusBanner,
  DEMO_TENANT_TAG,
  type PlatformBannerAudienceState,
  DEFAULT_LEGAL_DOCUMENTS,
  DEFAULT_PLATFORM_HOME_TEXTS,
  LEGAL_SLUGS,
  fillLegalPlaceholders,
  PlatformHomeTextsSchema,
  DEFAULT_PLATFORM_FOOTER,
  DEFAULT_PLATFORM_SEO,
  PLATFORM_LOGO_MAX_BYTES,
  PLATFORM_LOGO_MIME_TYPES,
  PLATFORM_OG_MIME_TYPES,
  UpdatePlatformFooterSchema,
  UpdatePlatformSeoSchema,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import {
  PLATFORM_GA4_MP_AAD,
  platformServerEventsActive,
} from '../../common/ga4-server-conversion';
import {
  ensureCurrentLegalVersion,
  legalFillData,
  publishedLegalDocument,
} from '../../common/platform-legal';
import { tenantMetricsState } from '../../common/saas-metrics';
import {
  listAdminNotifications,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  pageAdminNotifications,
  unreadAdminNotifications,
} from '../../common/super-admin-notifications';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { realtimeChannels, RealtimeService } from '../realtime/realtime.service';

import type {
  LegalDocumentDto,
  LegalFillDataDto,
  LegalSlug,
  LegalVersionContentDto,
  LegalVersionDto,
  PendingLegalVersionDto,
  PreviousLegalVersionDto,
  PlatformHomeTextsInput,
  SaveLegalDocumentInput,
  PlatformBannerDto,
  PlatformBannerReachDto,
  PlatformBannerReachInput,
  PlatformBannerStatsDto,
  PlatformFounderOfferDto,
  PlatformLogoUploadDto,
  PlatformWebsiteDto,
  SuperAdminNotificationDto,
  UpdateLegalDocumentInput,
  UpsertPlatformBannerInput,
  AdminPlatformBannerDto,
  UpdatePlatformFooterInput,
  UpdatePlatformFounderOfferInput,
  UpdatePlatformSeoInput,
} from '@storageos/shared';

/** Cuánto se conserva una imagen de la web ya sustituida. */
const REPLACED_IMAGE_TTL_MS = 10 * 60 * 1000;

/** Banner global + feed de notificaciones del super admin. */
@Injectable()
export class PlatformService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly events: EventEmitter2,
    private readonly crypto: CryptoService,
    private readonly realtime: RealtimeService,
  ) {}

  // ---- web de TrasterOS: logo ----

  private static readonly LOGO_PREFIX = 'platform/logo/';

  async getWebsite(): Promise<PlatformWebsiteDto> {
    const [row, billing] = await Promise.all([
      this.admin.platformWebsite.findFirst(),
      this.admin.platformBillingSettings.findFirst({
        select: { legalName: true, address: true, city: true, postalCode: true, country: true },
      }),
    ]);
    const clean = (v: string | null | undefined) => v?.trim() || null;
    const legalName = clean(billing?.legalName);
    return {
      updatedAt: row?.updatedAt.toISOString() ?? null,
      contentUpdatedAt: row?.contentUpdatedAt?.toISOString() ?? null,
      // Solo lo que ya es público en el aviso legal; sin nombre legal, nada.
      organization: legalName
        ? {
            legalName,
            streetAddress: clean(billing?.address),
            postalCode: clean(billing?.postalCode),
            locality: clean(billing?.city),
            country: billing?.country || 'ES',
          }
        : null,
      logoUrl: row?.logoKey ? this.files.buildPublicUrl('public', row.logoKey) : null,
      // Sin email de destino el formulario no se muestra (los mensajes no llegarían).
      contactForm: PlatformService.publicContactForm(row),
      footer: PlatformService.parseFooter(row?.footer),
      seo: {
        ...PlatformService.parseSeo(row?.seo),
        ogImageUrl: row?.ogImageKey ? this.files.buildPublicUrl('public', row.ogImageKey) : null,
        // `sign_up` y `email_verified` los manda el servidor (el navegador no los repite).
        ga4ServerEvents: platformServerEventsActive(row),
        ga4ApiSecretConfigured: !!row?.ga4ApiSecretEncrypted,
      },
      home: PlatformService.parseHome(row?.home),
    };
  }

  private static parseHome(raw: unknown): PlatformHomeTextsInput {
    if (raw == null) return DEFAULT_PLATFORM_HOME_TEXTS;
    const parsed = PlatformHomeTextsSchema.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_PLATFORM_HOME_TEXTS;
  }

  /** Textos propios de la portada (vacío = el de serie). */
  async updateHome(input: PlatformHomeTextsInput): Promise<PlatformWebsiteDto> {
    const clean = (v: string | null) => (v?.trim() ? v.trim() : null);
    const home: PlatformHomeTextsInput = {
      heroTitle: clean(input.heroTitle),
      heroSubtitle: clean(input.heroSubtitle),
      heroNote: clean(input.heroNote),
      faq: input.faq?.length ? input.faq : null,
      testimonials: (input.testimonials ?? []).map((t) => ({
        quote: t.quote.trim(),
        name: t.name.trim(),
        role: t.role?.trim() ?? '',
        business: t.business?.trim() ?? '',
      })),
    };
    await this.upsertWebsite({ home: home as unknown as Prisma.InputJsonValue });
    return this.getWebsite();
  }

  private static parseSeo(raw: unknown): UpdatePlatformSeoInput {
    if (raw == null) return DEFAULT_PLATFORM_SEO;
    const parsed = UpdatePlatformSeoSchema.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_PLATFORM_SEO;
  }

  /** Clave de Measurement Protocol del GA4 de trasteros.pro (cifrada; `''` la quita). */
  async setGa4ApiSecret(secret: string): Promise<PlatformWebsiteDto> {
    const value = secret.trim();
    await this.upsertWebsite({
      ga4ApiSecretEncrypted: value ? this.crypto.encryptString(value, PLATFORM_GA4_MP_AAD) : null,
    });
    return this.getWebsite();
  }

  async updateSeo(input: UpdatePlatformSeoInput): Promise<PlatformWebsiteDto> {
    await this.upsertWebsite({ seo: input as unknown as Prisma.InputJsonValue });
    return this.getWebsite();
  }

  private async upsertWebsite(data: Prisma.PlatformWebsiteUpdateInput): Promise<void> {
    const existing = await this.admin.platformWebsite.findFirst();
    if (existing) {
      await this.admin.platformWebsite.update({ where: { id: existing.id }, data });
    } else {
      await this.admin.platformWebsite.create({ data: data as Prisma.PlatformWebsiteCreateInput });
    }
    await this.syncContentUpdatedAt(existing);
  }

  /** Formulario de contacto tal como lo ve la web; null si no se enseña. */
  private static publicContactForm(
    row: PlatformWebsite | null | undefined,
  ): PlatformWebsiteDto['contactForm'] {
    // Sin email de destino el formulario no se muestra (los mensajes no llegarían).
    return row?.contactEnabled && row.contactEmail
      ? {
          title: row.contactTitle,
          subtitle: row.contactSubtitle,
          showPhone: row.contactShowPhone,
          requirePhone: row.contactShowPhone && row.contactRequirePhone,
          showCompany: row.contactShowCompany,
          showUnits: row.contactShowUnits,
          showProfile: row.contactShowProfile,
        }
      : null;
  }

  /**
   * Lo que se ve en la web de esta fila: logo, imagen para redes, pie, textos
   * de la portada, título, descripción, nombre e indexación, y el formulario de
   * contacto. Fuera, lo que no se ve (ID de GA4, códigos de verificación, email
   * de destino del formulario): guardarlo no es un cambio de la web.
   */
  static visibleWebsite(row: PlatformWebsite | null | undefined): string {
    const seo = PlatformService.parseSeo(row?.seo);
    return JSON.stringify({
      logo: row?.logoKey ?? null,
      og: row?.ogImageKey ?? null,
      footer: PlatformService.parseFooter(row?.footer),
      home: PlatformService.parseHome(row?.home),
      seo: {
        title: seo.title,
        description: seo.description,
        organizationName: seo.organizationName,
        indexable: seo.indexable,
      },
      contact: PlatformService.publicContactForm(row),
    });
  }

  /**
   * Tras guardar algo de la web: si cambió lo que se ve, apunta la fecha
   * (`content_updated_at`, el `lastmod` de la portada en el sitemap). Así un
   * guardado de ajustes invisibles no mueve la fecha (SEO rev. 2, M2).
   */
  async syncContentUpdatedAt(before: PlatformWebsite | null): Promise<void> {
    const after = await this.admin.platformWebsite.findFirst();
    if (!after) return;
    if (
      before &&
      PlatformService.visibleWebsite(before) === PlatformService.visibleWebsite(after)
    ) {
      return;
    }
    await this.admin.platformWebsite.update({
      where: { id: after.id },
      data: { contentUpdatedAt: new Date() },
    });
  }

  /** Un cambio visible fuera de esta fila (la oferta fundador): mueve la fecha. */
  private async touchWebsiteContent(): Promise<void> {
    const row = await this.admin.platformWebsite.findFirst();
    if (row) {
      await this.admin.platformWebsite.update({
        where: { id: row.id },
        data: { contentUpdatedAt: new Date() },
      });
    } else {
      await this.admin.platformWebsite.create({ data: { contentUpdatedAt: new Date() } });
    }
  }

  /** El pie guardado si es válido; si no (o no hay), el de por defecto. */
  private static parseFooter(raw: unknown): UpdatePlatformFooterInput {
    if (raw == null) return DEFAULT_PLATFORM_FOOTER;
    const parsed = UpdatePlatformFooterSchema.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_PLATFORM_FOOTER;
  }

  async updateFooter(input: UpdatePlatformFooterInput): Promise<PlatformWebsiteDto> {
    await this.upsertWebsite({ footer: input as unknown as Prisma.InputJsonValue });
    return this.getWebsite();
  }

  /** URL firmada para subir el logo directo al bucket público. */
  async requestLogoUpload(mimeType: string): Promise<PlatformLogoUploadDto> {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const key = `${PlatformService.LOGO_PREFIX}${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  private static readonly OG_PREFIX = 'platform/og/';

  /** URL firmada para subir la imagen para redes (1200×630) al bucket público. */
  async requestOgImageUpload(mimeType: string): Promise<PlatformLogoUploadDto> {
    const ext = mimeType === 'image/png' ? 'png' : 'jpg';
    const key = `${PlatformService.OG_PREFIX}${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  async setOgImage(key: string | null): Promise<PlatformWebsiteDto> {
    if (key && (!key.startsWith(PlatformService.OG_PREFIX) || key.includes('..'))) {
      throw new BadRequestException({ code: 'invalid_image_key', message: 'Imagen no válida' });
    }
    await this.checkImage(key, PLATFORM_OG_MIME_TYPES);
    const previous = (await this.admin.platformWebsite.findFirst())?.ogImageKey ?? null;
    await this.upsertWebsite({ ogImageKey: key });
    this.dropPrevious(previous, key);
    return this.getWebsite();
  }

  async setLogo(key: string | null): Promise<PlatformWebsiteDto> {
    if (key && (!key.startsWith(PlatformService.LOGO_PREFIX) || key.includes('..'))) {
      throw new BadRequestException({ code: 'invalid_logo_key', message: 'Logo no válido' });
    }
    await this.checkImage(key, PLATFORM_LOGO_MIME_TYPES);
    const previous = (await this.admin.platformWebsite.findFirst())?.logoKey ?? null;
    await this.upsertWebsite({ logoKey: key });
    this.dropPrevious(previous, key);
    return this.getWebsite();
  }

  /** El fichero ha llegado, es de verdad una imagen permitida y no pasa de 1 MB. */
  private async checkImage(key: string | null, mimeTypes: readonly string[]): Promise<void> {
    if (!key) return;
    await this.files.assertObjectMimeType('public', key, mimeTypes, PLATFORM_LOGO_MAX_BYTES, {
      mustExist: true,
    });
  }

  /**
   * La imagen sustituida o quitada se borra del bucket, pero no al momento: las
   * páginas públicas guardan su dirección en caché un minuto y se verían rotas.
   * Si el proceso se reinicia antes, queda un fichero suelto de menos de 1 MB.
   */
  private dropPrevious(previous: string | null, current: string | null): void {
    if (!previous || previous === current) return;
    setTimeout(() => {
      void this.files.deleteObjects('public', [previous]).catch(() => undefined);
    }, REPLACED_IMAGE_TTL_MS).unref();
  }

  // ---- banners ----

  /**
   * Lista del panel admin, en el orden en que se ven (nivel, prioridad, texto
   * más reciente), con a cuántos tenants llega, si otro lo tapa y cuántos lo
   * han cerrado.
   */
  async listBanners(now = new Date()): Promise<AdminPlatformBannerDto[]> {
    const [rows, tenants, plans] = await Promise.all([
      this.admin.platformBanner.findMany(),
      this.bannerAudienceTenants(),
      this.admin.subscriptionPlan.findMany({ select: { slug: true } }),
    ]);
    const known = new Set(plans.map((p) => p.slug));
    const sorted = [...rows].sort(comparePlatformBanners);
    const dismissed = await this.admin.$queryRaw<{ banner_id: string; n: bigint }[]>`
      SELECT d."banner_id", COUNT(*)::bigint AS n
        FROM "platform_banner_dismissals" d
        JOIN "platform_banners" b ON b."id" = d."banner_id"
       WHERE d."dismissed_at" >= b."content_updated_at"
       GROUP BY d."banner_id"`;
    const dismissedBy = new Map(dismissed.map((d) => [d.banner_id, Number(d.n)]));
    const statsBy = await this.bannerStats();
    const live = sorted.filter((r) => bannerState(r, now) === 'live');
    return sorted.map((r) => {
      const state = bannerState(r, now);
      // Lo tapa un banner visible que va antes y llega a todo su público:
      // primero uno que no se puede cerrar (lo tapa siempre), si no, cualquiera
      // (lo tapa hasta que cada usuario lo cierre).
      const before = state === 'live' ? live.slice(0, live.indexOf(r)) : [];
      const covering = before.filter((other) => bannerAudienceCovers(other, r));
      const shadow = covering.find((o) => !isDismissible(o)) ?? covering[0];
      return toAdminBannerDto(r, now, {
        reach: tenants.filter((t) => bannerMatchesTenant(r, t)).length,
        shadowedBy: shadow
          ? { id: shadow.id, message: shadow.message, dismissible: isDismissible(shadow) }
          : null,
        unknownPlans: r.plans.filter((p) => !known.has(p)),
        dismissedCount: dismissedBy.get(r.id) ?? 0,
        stats: statsBy.get(r.id) ?? EMPTY_BANNER_STATS,
      });
    });
  }

  /**
   * Cifras de cada banner desde el último cambio de su texto, únicas por
   * usuario: quién lo ha visto (y de cuántos tenants) y quién ha pulsado su
   * enlace.
   */
  private async bannerStats(): Promise<Map<string, PlatformBannerStatsDto>> {
    const rows = await this.admin.$queryRaw<
      { banner_id: string; seen: bigint; tenants: bigint; clicked: bigint; clicks: bigint }[]
    >`
      SELECT v."banner_id",
             COUNT(*) FILTER (WHERE v."last_seen_at" >= b."content_updated_at")::bigint AS seen,
             COUNT(DISTINCT v."tenant_id")
               FILTER (WHERE v."last_seen_at" >= b."content_updated_at")::bigint AS tenants,
             COUNT(*) FILTER (WHERE v."last_clicked_at" >= b."content_updated_at")::bigint AS clicked,
             COALESCE(SUM(v."clicks") FILTER (WHERE v."last_clicked_at" >= b."content_updated_at"), 0)::bigint AS clicks
        FROM "platform_banner_views" v
        JOIN "platform_banners" b ON b."id" = v."banner_id"
       GROUP BY v."banner_id"`;
    return new Map(
      rows.map((r) => [
        r.banner_id,
        {
          seenUsers: Number(r.seen),
          seenTenants: Number(r.tenants),
          clickedUsers: Number(r.clicked),
          clicks: Number(r.clicks),
        },
      ]),
    );
  }

  /**
   * «Lo verán N tenants»: a cuántos tenants (y usuarios activos) llega un
   * público antes de guardarlo, por situación y sin la cuenta de demostración.
   */
  async bannerReach(input: PlatformBannerReachInput): Promise<PlatformBannerReachDto> {
    const rows = await this.admin.tenant.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        status: true,
        tags: true,
        subscription: { select: { status: true, plan: { select: { slug: true } } } },
      },
    });
    const audience = { plans: input.plans, statuses: input.statuses };
    const matched = rows.filter((t) => bannerMatchesTenant(audience, toAudienceTenant(t)));
    const reach = bannerReachByState(audience, rows.map(toAudienceTenant));
    const users =
      matched.length === 0
        ? 0
        : await this.admin.user.count({
            where: { tenantId: { in: matched.map((t) => t.id) }, isActive: true },
          });
    return { ...reach, users };
  }

  /** Avisa en vivo a los paneles abiertos de que algo cambió en los banners. */
  signalBanners(): void {
    void this.realtime.publish(realtimeChannels.platform, { type: 'platform_banner' });
  }

  /** Plan y situación de cada tenant vivo (sin los anonimizados). */
  async bannerAudienceTenants(): Promise<
    { plan: string | null; state: PlatformBannerAudienceState; demo: boolean }[]
  > {
    const rows = await this.admin.tenant.findMany({
      where: { deletedAt: null },
      select: {
        status: true,
        tags: true,
        subscription: { select: { status: true, plan: { select: { slug: true } } } },
      },
    });
    return rows.map(toAudienceTenant);
  }

  async createBanner(input: UpsertPlatformBannerInput): Promise<AdminPlatformBannerDto> {
    await this.assertPlans(input.plans, []);
    const row = await this.admin.platformBanner.create({ data: bannerData(input) });
    this.signalBanners();
    return this.adminBanner(row.id);
  }

  async updateBanner(
    id: string,
    input: UpsertPlatformBannerInput,
  ): Promise<AdminPlatformBannerDto> {
    const before = await this.admin.platformBanner.findUnique({ where: { id } });
    if (!before) {
      throw new NotFoundException({ code: 'banner_not_found', message: 'Banner no encontrado' });
    }
    if (before.source === 'maintenance') {
      throw new BadRequestException({
        code: 'banner_managed_by_maintenance',
        message:
          'Este banner sale de un mantenimiento programado: cámbialo en «Estado del servicio».',
      });
    }
    if (before.source === 'service_status') {
      throw new BadRequestException({
        code: 'banner_managed_by_service_status',
        message:
          'Este banner sale solo de «Estado del servicio»: cambia allí el mensaje o vuelve a «todo funciona» para quitarlo.',
      });
    }
    // Un plan que ya no existe se puede conservar (o quitar), pero no añadir.
    await this.assertPlans(input.plans, before.plans);
    const data = bannerData(input);
    // Solo un cambio de lo que se lee (o «volver a enseñarlo») lo vuelve a
    // mostrar a quien lo cerró; la prioridad, el público o las fechas no.
    const reshow = input.showAgain || bannerContentChanged(before, data);
    await this.admin.platformBanner.update({
      where: { id },
      data: { ...data, ...(reshow ? { contentUpdatedAt: new Date() } : {}) },
    });
    this.signalBanners();
    return this.adminBanner(id);
  }

  /** Borra el banner y devuelve lo que decía (queda en el registro de acciones). */
  async deleteBanner(id: string): Promise<AdminPlatformBannerDto> {
    const dto = await this.adminBanner(id);
    // El de la incidencia en curso se quita desde Estado del servicio: borrarlo
    // dejaría allí la casilla marcada sin banner y sin forma de recuperarlo.
    if (dto.source === 'service_status' && dto.live) {
      throw new BadRequestException({
        code: 'banner_managed_by_service_status',
        message:
          'Es el banner de la incidencia en curso: quítalo en «Estado del servicio» desmarcando la casilla del banner.',
      });
    }
    if (dto.source === 'maintenance' && (dto.state === 'live' || dto.state === 'scheduled')) {
      throw new BadRequestException({
        code: 'banner_managed_by_maintenance',
        message:
          'Es el banner de un mantenimiento pendiente: cancélalo o dalo por terminado en «Estado del servicio».',
      });
    }
    await this.admin.platformBanner.delete({ where: { id } });
    this.signalBanners();
    return dto;
  }

  private async adminBanner(id: string): Promise<AdminPlatformBannerDto> {
    const found = (await this.listBanners()).find((b) => b.id === id);
    if (!found) {
      throw new NotFoundException({ code: 'banner_not_found', message: 'Banner no encontrado' });
    }
    return found;
  }

  private async assertPlans(plans: string[], kept: string[]): Promise<void> {
    const added = plans.filter((p) => !kept.includes(p));
    if (added.length === 0) return;
    const found = await this.admin.subscriptionPlan.findMany({
      where: { slug: { in: added } },
      select: { slug: true },
    });
    const missing = added.filter((p) => !found.some((f) => f.slug === p));
    if (missing.length > 0) {
      throw new BadRequestException({
        code: 'invalid_plan',
        message: `Estos planes no existen: ${missing.join(', ')}`,
        details: { plans: missing },
      });
    }
  }

  /**
   * Banners que le tocan a un usuario del tenant, en el orden en que se ven
   * (nivel, prioridad, texto más reciente) y sin los que ya ha cerrado después
   * del último cambio de texto. La cuenta de demostración no recibe ninguno.
   */
  async publicBanners(
    tenantId: string,
    userId: string | null,
    now = new Date(),
  ): Promise<PlatformBannerDto[]> {
    const [rows, tenant, dismissals] = await Promise.all([
      this.admin.platformBanner.findMany({
        where: {
          enabled: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ],
        },
      }),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: {
          status: true,
          tags: true,
          deletedAt: true,
          subscription: { select: { status: true, plan: { select: { slug: true } } } },
        },
      }),
      userId
        ? this.admin.platformBannerDismissal.findMany({
            where: { userId },
            select: { bannerId: true, dismissedAt: true },
          })
        : Promise.resolve([]),
    ]);
    if (!tenant || tenant.deletedAt) return [];
    const audience = toAudienceTenant(tenant);
    const closed = new Map(dismissals.map((d) => [d.bannerId, d.dismissedAt]));
    return rows
      .filter((r) => bannerMatchesTenant(r, audience))
      .filter((r) => {
        if (!isDismissible(r)) return true;
        const at = closed.get(r.id);
        return !at || at < r.contentUpdatedAt;
      })
      .sort(comparePlatformBanners)
      .map(toBannerDto);
  }

  /** El primero que le toca (lo que enseña el panel). */
  async getPublicBanner(
    tenantId: string,
    userId: string | null = null,
    now = new Date(),
  ): Promise<PlatformBannerDto | null> {
    return (await this.publicBanners(tenantId, userId, now))[0] ?? null;
  }

  /**
   * Un usuario cierra un banner: vale en todos sus dispositivos hasta que
   * cambie el texto. Los críticos no se cierran.
   */
  async dismissBanner(args: { tenantId: string; userId: string; bannerId: string }): Promise<void> {
    const banner = await this.admin.platformBanner.findUnique({
      where: { id: args.bannerId },
      select: { level: true, dismissible: true },
    });
    if (!banner) {
      throw new NotFoundException({ code: 'banner_not_found', message: 'Banner no encontrado' });
    }
    if (!isDismissible(banner)) {
      throw new BadRequestException({
        code: 'banner_not_dismissible',
        message: 'Este aviso no se puede cerrar',
      });
    }
    await this.admin.platformBannerDismissal.upsert({
      where: { bannerId_userId: { bannerId: args.bannerId, userId: args.userId } },
      create: { bannerId: args.bannerId, userId: args.userId, tenantId: args.tenantId },
      update: { dismissedAt: new Date() },
    });
  }

  /**
   * ¿Le toca ahora este banner al tenant? Solo así cuentan su vista y sus
   * clics (una llamada a mano con otro id no altera las cifras).
   */
  private async bannerShownTo(tenantId: string, bannerId: string, now = new Date()) {
    const [banner, tenant] = await Promise.all([
      this.admin.platformBanner.findUnique({ where: { id: bannerId } }),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: {
          status: true,
          tags: true,
          deletedAt: true,
          subscription: { select: { status: true, plan: { select: { slug: true } } } },
        },
      }),
    ]);
    if (!banner) {
      throw new NotFoundException({ code: 'banner_not_found', message: 'Banner no encontrado' });
    }
    if (!tenant || tenant.deletedAt) return false;
    return (
      bannerState(banner, now) === 'live' && bannerMatchesTenant(banner, toAudienceTenant(tenant))
    );
  }

  /** El usuario ha visto el banner (una fila por banner y usuario). */
  async recordBannerSeen(args: {
    tenantId: string;
    userId: string;
    bannerId: string;
  }): Promise<void> {
    if (!(await this.bannerShownTo(args.tenantId, args.bannerId))) return;
    await this.admin.$executeRaw`
      INSERT INTO "platform_banner_views" ("banner_id", "user_id", "tenant_id")
      VALUES (${args.bannerId}::uuid, ${args.userId}::uuid, ${args.tenantId}::uuid)
      ON CONFLICT ("banner_id", "user_id") DO UPDATE SET "last_seen_at" = now()`;
  }

  /**
   * El usuario ha pulsado el enlace del banner. El número de clics vuelve a
   * empezar con el primer clic tras un cambio del texto, como los cierres.
   */
  async recordBannerClick(args: {
    tenantId: string;
    userId: string;
    bannerId: string;
  }): Promise<void> {
    if (!(await this.bannerShownTo(args.tenantId, args.bannerId))) return;
    await this.admin.$executeRaw`
      INSERT INTO "platform_banner_views"
        ("banner_id", "user_id", "tenant_id", "first_clicked_at", "last_clicked_at", "clicks")
      VALUES (${args.bannerId}::uuid, ${args.userId}::uuid, ${args.tenantId}::uuid, now(), now(), 1)
      ON CONFLICT ("banner_id", "user_id") DO UPDATE SET
        "last_seen_at" = now(),
        "first_clicked_at" = COALESCE("platform_banner_views"."first_clicked_at", now()),
        "clicks" = CASE
          WHEN "platform_banner_views"."last_clicked_at" IS NULL
            OR "platform_banner_views"."last_clicked_at" < (
              SELECT b."content_updated_at" FROM "platform_banners" b
               WHERE b."id" = ${args.bannerId}::uuid)
          THEN 1
          ELSE "platform_banner_views"."clicks" + 1
        END,
        "last_clicked_at" = now()`;
  }

  // ---- banner automático de «Estado del servicio» ----

  /**
   * Pone, cambia o retira el banner de una incidencia dentro de la
   * transacción que publica el estado. Con «degradado» o «incidencia» (y el
   * banner pedido) sale a todos los tenants con el nivel según la gravedad;
   * al volver a «todo funciona», o si se pide sin banner, termina ahora. Uno
   * por incidencia (índice único).
   * Devuelve si ha cambiado algo, para avisar en vivo tras la transacción.
   */
  async syncServiceStatusBanner(
    tx: Prisma.TransactionClient,
    args: {
      incidentId: string | null;
      status: 'ok' | 'degraded' | 'incident';
      message: string | null;
      showBanner: boolean;
      now?: Date;
    },
  ): Promise<boolean> {
    const now = args.now ?? new Date();
    if (!args.incidentId) return false;
    const existing = await tx.platformBanner.findUnique({
      where: { serviceIncidentId: args.incidentId },
    });
    if (args.status === 'ok' || !args.showBanner) {
      if (!existing || (existing.endsAt && existing.endsAt <= now)) return false;
      await tx.platformBanner.update({ where: { id: existing.id }, data: { endsAt: now } });
      return true;
    }
    const fields = serviceStatusBanner(args.status, args.message);
    const data = {
      ...fields,
      enabled: true,
      startsAt: null,
      endsAt: null,
    };
    if (!existing) {
      await tx.platformBanner.upsert({
        where: { serviceIncidentId: args.incidentId },
        create: {
          ...data,
          source: 'service_status',
          serviceIncidentId: args.incidentId,
          contentUpdatedAt: now,
        },
        update: {},
      });
      return true;
    }
    const reshow =
      bannerContentChanged(existing, data) || (existing.endsAt != null && existing.endsAt <= now);
    await tx.platformBanner.update({
      where: { id: existing.id },
      data: { ...data, ...(reshow ? { contentUpdatedAt: now } : {}) },
    });
    return true;
  }

  // ---- oferta fundador de la web de TrasterOS ----

  async getFounderOffer(): Promise<PlatformFounderOfferDto> {
    let row = await this.admin.platformFounderOffer.findFirst();
    row ??= await this.admin.platformFounderOffer.create({ data: {} });
    return toFounderOfferDto(row);
  }

  /** La que se ve en la web: solo si está activada. */
  async getPublicFounderOffer(): Promise<PlatformFounderOfferDto | null> {
    const row = await this.admin.platformFounderOffer.findFirst();
    return row?.enabled ? toFounderOfferDto(row) : null;
  }

  async updateFounderOffer(
    input: UpdatePlatformFounderOfferInput,
  ): Promise<PlatformFounderOfferDto> {
    const existing = await this.admin.platformFounderOffer.findFirst();
    const row = existing
      ? await this.admin.platformFounderOffer.update({ where: { id: existing.id }, data: input })
      : await this.admin.platformFounderOffer.create({ data: input });
    // La oferta se ve en la portada y en /precios cuando está activada.
    const visible = (r: typeof row | null) =>
      JSON.stringify(r?.enabled ? toFounderOfferDto(r) : null);
    if (visible(existing) !== visible(row)) await this.touchWebsiteContent();
    return toFounderOfferDto(row);
  }

  // ---- notificaciones del super admin ----

  /**
   * Crea una notificación en el feed del super admin (best-effort). Con
   * `recipientId` es personal (p. ej. de un comercial); sin él, del equipo de
   * administración (los comerciales nunca la ven).
   */
  async notify(input: {
    type: string;
    title: string;
    body?: string;
    link?: string;
    recipientId?: string | null;
  }): Promise<void> {
    await this.admin.superAdminNotification
      .create({
        data: {
          type: input.type,
          title: input.title,
          body: input.body ?? null,
          link: input.link ?? null,
          recipientId: input.recipientId ?? null,
        },
      })
      .catch(() => undefined);
  }

  /** Lo que ve un administrador: los avisos del equipo y los suyos (leídas por persona). */
  async listNotifications(viewerId: string): Promise<SuperAdminNotificationDto[]> {
    return listAdminNotifications(this.admin, 'team', viewerId);
  }

  /**
   * Notificaciones paginadas por cursor (de la más nueva a la más antigua),
   * todas o solo las que no ha leído quien mira.
   */
  async pageNotifications(args: {
    viewerId: string;
    cursor?: string;
    limit?: number;
    unread?: boolean;
  }): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
    return pageAdminNotifications(this.admin, { scope: 'team', ...args });
  }

  async markRead(id: string, viewerId: string): Promise<void> {
    await markAdminNotificationRead(this.admin, 'team', viewerId, id);
  }

  async unreadCount(viewerId: string): Promise<{ count: number }> {
    return { count: await unreadAdminNotifications(this.admin, 'team', viewerId) };
  }

  async markAllRead(viewerId: string): Promise<void> {
    await markAllAdminNotificationsRead(this.admin, 'team', viewerId);
  }

  // ---- documentos legales (términos, privacidad) ----

  /**
   * Documento legal por slug. Si no se ha guardado nunca en BD, devuelve el
   * contenido por defecto (el redactado en `@storageos/shared`, con los datos
   * fiscales que haya) con `updatedAt: null`, para que la landing siempre tenga
   * texto que mostrar.
   */
  getLegal(slug: LegalSlug): Promise<LegalDocumentDto> {
    return publishedLegalDocument(this.admin, slug);
  }

  /** Para el editor: además avisa si el texto de serie cambió después de guardar. */
  async getLegalForAdmin(slug: LegalSlug): Promise<LegalDocumentDto> {
    const doc = await this.getLegal(slug);
    const def = DEFAULT_LEGAL_DOCUMENTS[slug];
    // Día de España en que se guardó (`AAAA-MM-DD`).
    const savedOn =
      doc.updatedAt &&
      new Intl.DateTimeFormat('en-CA', { timeZone: MADRID }).format(new Date(doc.updatedAt));
    if (!savedOn || def.updatedOn <= savedOn) return { ...doc, defaultUpdate: null };
    const { values } = await legalFillData(this.admin);
    const content = fillLegalPlaceholders(def.content, values);
    return {
      ...doc,
      defaultUpdate:
        content.trim() === doc.content.trim()
          ? null
          : { updatedOn: def.updatedOn, title: def.title, content },
    };
  }

  /**
   * Guarda el texto y una versión nueva. Con `notifyTenants` se pide a los
   * tenants que la acepten (aviso por correo y en su panel).
   */
  async updateLegal(
    slug: LegalSlug,
    input: SaveLegalDocumentInput | UpdateLegalDocumentInput,
    superAdminId: string | null = null,
  ): Promise<LegalDocumentDto> {
    const notifyTenants = 'notifyTenants' in input && input.notifyTenants === true;
    const baseUpdatedAt = 'baseUpdatedAt' in input ? input.baseUpdatedAt : undefined;
    // El texto que se va a sustituir queda como versión (también el de serie).
    await ensureCurrentLegalVersion(this.admin, slug);
    const { row, version } = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`legal-save:${slug}`}))`;
      if (baseUpdatedAt !== undefined) {
        const current = await tx.platformLegalDocument.findUnique({
          where: { slug },
          select: { updatedAt: true },
        });
        if ((current?.updatedAt.toISOString() ?? null) !== baseUpdatedAt) {
          throw new ConflictException({
            code: 'legal_document_changed',
            message:
              'Alguien ha guardado este texto mientras lo editabas. Copia tus cambios, recarga la página y vuelve a aplicarlos.',
          });
        }
      }
      return {
        row: await tx.platformLegalDocument.upsert({
          where: { slug },
          create: { slug, title: input.title, content: input.content },
          update: { title: input.title, content: input.content },
        }),
        version: await tx.platformLegalVersion.create({
          data: {
            slug,
            title: input.title,
            content: input.content,
            createdById: superAdminId,
            notifyTenants,
            createdAt: new Date(),
          },
        }),
      };
    });
    if (notifyTenants) this.publishLegalNotice(version);
    return {
      slug,
      title: row.title,
      content: row.content,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private publishLegalNotice(version: { id: string; slug: string; title: string }): void {
    this.events.emit(PLATFORM_LEGAL_PUBLISHED, {
      versionId: version.id,
      slug: version.slug as LegalSlug,
      title: version.title,
    } satisfies PlatformLegalPublishedEvent);
  }

  async listLegalVersions(slug: LegalSlug): Promise<LegalVersionDto[]> {
    const rows = await this.admin.platformLegalVersion.findMany({
      where: { slug },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
      include: LEGAL_VERSION_INCLUDE,
    });
    return rows.map((r) => legalVersionDto(slug, r));
  }

  async getLegalVersion(slug: LegalSlug, id: string): Promise<LegalVersionDto> {
    const r = await this.admin.platformLegalVersion.findFirst({
      where: { id, slug },
      include: LEGAL_VERSION_INCLUDE,
    });
    if (!r) throw legalVersionNotFound();
    return { ...legalVersionDto(slug, r), content: r.content };
  }

  /** Dejar de pedir la aceptación de una versión (p. ej. se volvió al texto anterior). */
  async withdrawLegalRequest(slug: LegalSlug, id: string): Promise<LegalVersionDto> {
    await this.admin.platformLegalVersion.updateMany({
      where: { id, slug, notifyTenants: true, withdrawnAt: null },
      data: { withdrawnAt: new Date() },
    });
    return this.getLegalVersion(slug, id);
  }

  /** Volver a mandar el correo de un cambio importante (solo a quien no lo ha aceptado). */
  async resendLegalNotice(slug: LegalSlug, id: string): Promise<LegalVersionDto> {
    const version = await this.admin.platformLegalVersion.findFirst({
      where: { id, slug, notifyTenants: true, withdrawnAt: null },
    });
    if (!version) throw legalVersionNotFound();
    // Con un envío recién hecho no se repite (doble clic, dos pestañas).
    const { count } = await this.admin.platformLegalVersion.updateMany({
      where: {
        id,
        OR: [{ noticeSentAt: null }, { noticeSentAt: { lt: new Date(Date.now() - 10 * 60_000) } }],
      },
      data: { noticeSentAt: null, noticeError: null },
    });
    if (count === 0) {
      throw new ConflictException({
        code: 'notice_recently_sent',
        message: 'El aviso se acaba de enviar. Espera diez minutos antes de repetirlo.',
      });
    }
    this.publishLegalNotice(version);
    return this.getLegalVersion(slug, id);
  }

  /** Datos fiscales de Facturación SaaS para rellenar los huecos de los textos. */
  legalFillData(): Promise<LegalFillDataDto> {
    return legalFillData(this.admin);
  }

  /** El texto de una versión cuyo cambio se anunció (enlace del correo). */
  async getAnnouncedLegalVersion(id: string): Promise<LegalVersionContentDto> {
    const v = await this.admin.platformLegalVersion.findFirst({
      where: { id, notifyTenants: true },
    });
    if (!v) throw legalVersionNotFound();
    return legalVersionContent(v);
  }

  /**
   * Lo que el tenant tiene pendiente de aceptar:
   * - la última versión de cada documento que se pidió aceptar, publicada
   *   después de darse de alta (si no ha aceptado esa ni una posterior);
   * - si no consta ninguna aceptación (cuentas creadas desde el panel o
   *   anteriores a la casilla del registro), los términos y la privacidad
   *   vigentes.
   * La cuenta de demostración no acepta nada.
   */
  async pendingLegalForTenant(tenantId: string): Promise<PendingLegalVersionDto[]> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { createdAt: true, tags: true },
    });
    if (!tenant || tenant.tags.includes(DEMO_TENANT_TAG)) return [];
    const [versions, accepted, unrecorded] = await Promise.all([
      this.admin.platformLegalVersion.findMany({
        where: { notifyTenants: true, withdrawnAt: null, createdAt: { gt: tenant.createdAt } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, slug: true, title: true, createdAt: true },
      }),
      this.admin.platformLegalAcceptance.findMany({
        where: { tenantId },
        select: { version: { select: { slug: true, createdAt: true } } },
      }),
      this.slugsWithoutAcceptance(tenantId),
    ]);
    const pending: PendingLegalVersionDto[] = [];
    for (const slug of LEGAL_SLUGS) {
      if (unrecorded.includes(slug)) {
        const current = await ensureCurrentLegalVersion(this.admin, slug);
        pending.push({
          id: current.id,
          slug,
          title: current.title,
          createdAt: current.createdAt.toISOString(),
          initial: true,
        });
        continue;
      }
      const latest = versions.find((v) => v.slug === slug);
      if (!latest) continue;
      const done = accepted.some(
        (a) => a.version.slug === slug && a.version.createdAt >= latest.createdAt,
      );
      if (!done) {
        pending.push({
          id: latest.id,
          slug,
          title: latest.title,
          createdAt: latest.createdAt.toISOString(),
          initial: false,
        });
      }
    }
    return pending;
  }

  /** Términos y privacidad de los que no consta ninguna aceptación del tenant. */
  private async slugsWithoutAcceptance(tenantId: string): Promise<LegalSlug[]> {
    const registered = await this.admin.user.count({
      where: { tenantId, termsAcceptedAt: { not: null } },
    });
    if (registered > 0) return [];
    const accepted = await this.admin.platformLegalAcceptance.findMany({
      where: { tenantId },
      select: { version: { select: { slug: true } } },
    });
    return (['terms', 'privacy'] as const).filter(
      (slug) => !accepted.some((a) => a.version.slug === slug),
    );
  }

  /** ¿Puede el tenant leer y aceptar esta versión? */
  private async acceptableVersion(tenantId: string, versionId: string) {
    const version = await this.admin.platformLegalVersion.findUnique({ where: { id: versionId } });
    if (!version) throw legalVersionNotFound();
    if (version.notifyTenants && !version.withdrawnAt) return version;
    // Primera aceptación: vale el texto que se le enseñó, aunque ya haya otro.
    if ((await this.slugsWithoutAcceptance(tenantId)).includes(version.slug as LegalSlug)) {
      return version;
    }
    throw legalVersionNotFound();
  }

  async getPendingLegalVersion(
    tenantId: string,
    versionId: string,
  ): Promise<LegalVersionContentDto> {
    const version = await this.acceptableVersion(tenantId, versionId);
    return {
      ...legalVersionContent(version),
      previous: await this.previousAccepted(tenantId, version),
    };
  }

  /**
   * El texto de ese documento que el tenant tenía aceptado antes de esta
   * versión. Las cuentas antiguas solo tienen la casilla del registro: se toma
   * lo que estaba publicado ese día, si se guardó.
   */
  private async previousAccepted(
    tenantId: string,
    version: { slug: string; createdAt: Date; title: string; content: string },
  ): Promise<PreviousLegalVersionDto | null> {
    const accepted = await this.admin.platformLegalAcceptance.findFirst({
      where: { tenantId, version: { slug: version.slug, createdAt: { lt: version.createdAt } } },
      orderBy: { version: { createdAt: 'desc' } },
      include: { version: true },
    });
    let found: { text: typeof version; acceptedAt: Date; basis: 'accepted' | 'signup' } | null =
      accepted
        ? { text: accepted.version, acceptedAt: accepted.acceptedAt, basis: 'accepted' }
        : null;
    if (!found && (version.slug === 'terms' || version.slug === 'privacy')) {
      const signup = await this.admin.user.findFirst({
        where: { tenantId, termsAcceptedAt: { not: null } },
        orderBy: { termsAcceptedAt: 'asc' },
        select: { termsAcceptedAt: true },
      });
      const at = signup?.termsAcceptedAt;
      const then = at
        ? await this.admin.platformLegalVersion.findFirst({
            where: { slug: version.slug, createdAt: { lte: at, lt: version.createdAt } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          })
        : null;
      if (at && then) found = { text: then, acceptedAt: at, basis: 'signup' };
    }
    // El mismo texto no tiene nada que comparar.
    if (!found || (found.text.content === version.content && found.text.title === version.title)) {
      return null;
    }
    return {
      title: found.text.title,
      content: found.text.content,
      createdAt: found.text.createdAt.toISOString(),
      acceptedAt: found.acceptedAt.toISOString(),
      basis: found.basis,
    };
  }

  /** El propietario acepta una versión (queda con la fecha, el usuario y la IP). */
  async acceptLegal(args: {
    tenantId: string;
    userId: string;
    role: string;
    versionId: string;
    ipAddress: string | null;
  }): Promise<void> {
    if (args.role !== 'owner') {
      throw new ForbiddenException({
        code: 'owner_required',
        message: 'Solo el propietario de la cuenta puede aceptar las condiciones',
      });
    }
    const key = { tenantId: args.tenantId, versionId: args.versionId };
    if (
      await this.admin.platformLegalAcceptance.findUnique({ where: { tenantId_versionId: key } })
    ) {
      return;
    }
    await this.acceptableVersion(args.tenantId, args.versionId);
    await this.admin.platformLegalAcceptance.upsert({
      where: { tenantId_versionId: key },
      create: { ...key, userId: args.userId, ipAddress: args.ipAddress },
      update: {},
    });
  }
}

const MADRID = 'Europe/Madrid';

const LEGAL_VERSION_INCLUDE = {
  createdBy: { select: { fullName: true } },
  _count: { select: { acceptances: true } },
} satisfies Prisma.PlatformLegalVersionInclude;

function legalVersionDto(
  slug: LegalSlug,
  r: Prisma.PlatformLegalVersionGetPayload<{ include: typeof LEGAL_VERSION_INCLUDE }>,
): LegalVersionDto {
  return {
    id: r.id,
    slug,
    title: r.title,
    authorName: r.createdBy?.fullName ?? null,
    notifyTenants: r.notifyTenants,
    acceptedCount: r._count.acceptances,
    withdrawnAt: r.withdrawnAt?.toISOString() ?? null,
    noticeSentAt: r.noticeSentAt?.toISOString() ?? null,
    noticeRecipients: r.noticeRecipients,
    noticeError: r.noticeError,
    createdAt: r.createdAt.toISOString(),
  };
}

function legalVersionContent(v: {
  id: string;
  slug: string;
  title: string;
  content: string;
  createdAt: Date;
}): LegalVersionContentDto {
  return {
    id: v.id,
    slug: v.slug as LegalSlug,
    title: v.title,
    content: v.content,
    createdAt: v.createdAt.toISOString(),
  };
}

function legalVersionNotFound(): NotFoundException {
  return new NotFoundException({ code: 'version_not_found', message: 'Versión no encontrada' });
}

type BannerRow = {
  id: string;
  message: string;
  level: string;
  enabled: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  dismissible: boolean;
  linkUrl: string | null;
  linkLabel: string | null;
  plans: string[];
  statuses: string[];
  priority: number;
  updatedAt: Date;
  contentUpdatedAt: Date;
  source: string;
  serviceIncidentId: string | null;
};

const EMPTY_BANNER_STATS: PlatformBannerStatsDto = {
  seenUsers: 0,
  seenTenants: 0,
  clickedUsers: 0,
  clicks: 0,
};

/** Un aviso crítico no se puede cerrar. */
function isDismissible(row: { dismissible: boolean; level: string }): boolean {
  return row.dismissible && row.level !== 'critical';
}

function bannerState(row: BannerRow, now: Date): AdminPlatformBannerDto['state'] {
  if (!row.enabled) return 'off';
  if (row.startsAt && row.startsAt > now) return 'scheduled';
  if (row.endsAt && row.endsAt <= now) return 'ended';
  return 'live';
}

function toAudienceTenant(t: {
  status: string;
  tags: string[];
  subscription: { status: string; plan: { slug: string } } | null;
}): { plan: string | null; state: PlatformBannerAudienceState; demo: boolean } {
  return {
    plan: t.subscription?.plan.slug ?? null,
    state: tenantMetricsState(t.status, t.subscription?.status),
    demo: t.tags.includes(DEMO_TENANT_TAG),
  };
}

function bannerData(input: UpsertPlatformBannerInput) {
  return {
    message: input.message,
    level: input.level,
    enabled: input.enabled,
    startsAt: input.startsAt ? new Date(input.startsAt) : null,
    endsAt: input.endsAt ? new Date(input.endsAt) : null,
    dismissible: input.dismissible,
    linkUrl: input.linkUrl,
    linkLabel: input.linkUrl ? (input.linkLabel ?? null) : null,
    plans: [...new Set(input.plans)],
    statuses: [...new Set(input.statuses)],
    priority: input.priority,
  };
}

function toBannerDto(row: BannerRow): PlatformBannerDto {
  const level = row.level as PlatformBannerDto['level'];
  return {
    id: row.id,
    message: row.message,
    level,
    enabled: row.enabled,
    linkUrl: row.linkUrl,
    linkLabel: row.linkLabel,
    endsAt: row.endsAt?.toISOString() ?? null,
    dismissible: isDismissible(row),
    updatedAt: row.contentUpdatedAt.toISOString(),
  };
}

function toAdminBannerDto(
  row: BannerRow,
  now: Date,
  extra: Pick<
    AdminPlatformBannerDto,
    'reach' | 'shadowedBy' | 'unknownPlans' | 'dismissedCount' | 'stats'
  >,
): AdminPlatformBannerDto {
  const level = row.level as AdminPlatformBannerDto['level'];
  const state = bannerState(row, now);
  return {
    id: row.id,
    message: row.message,
    level,
    enabled: row.enabled,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    dismissible: isDismissible(row),
    linkUrl: row.linkUrl,
    linkLabel: row.linkLabel,
    plans: row.plans,
    statuses: row.statuses,
    priority: row.priority,
    live: state === 'live',
    state,
    ...extra,
    source: row.source === 'service_status' || row.source === 'maintenance' ? row.source : 'manual',
    serviceIncidentId: row.serviceIncidentId,
    updatedAt: row.updatedAt.toISOString(),
    contentUpdatedAt: row.contentUpdatedAt.toISOString(),
  };
}

function toFounderOfferDto(row: {
  enabled: boolean;
  title: string;
  text: string;
  setupStrike: string;
  setupText: string;
}): PlatformFounderOfferDto {
  return {
    enabled: row.enabled,
    title: row.title,
    text: row.text,
    setupStrike: row.setupStrike,
    setupText: row.setupText,
  };
}

export const PLATFORM_LEGAL_PUBLISHED = 'platform.legal_published';

export interface PlatformLegalPublishedEvent {
  versionId: string;
  slug: LegalSlug;
  title: string;
}
