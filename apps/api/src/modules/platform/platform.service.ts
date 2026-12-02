import { randomUUID } from 'node:crypto';

import { ForbiddenException, Injectable } from '@nestjs/common';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type PlatformWebsite } from '@storageos/database';
import {
  DEFAULT_LEGAL_DOCUMENTS,
  DEFAULT_PLATFORM_HOME_TEXTS,
  LEGAL_PLACEHOLDERS,
  PlatformHomeTextsSchema,
  DEFAULT_PLATFORM_FOOTER,
  DEFAULT_PLATFORM_SEO,
  PLATFORM_LOGO_MAX_BYTES,
  PLATFORM_LOGO_MIME_TYPES,
  UpdatePlatformFooterSchema,
  UpdatePlatformSeoSchema,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import {
  PLATFORM_GA4_MP_AAD,
  platformServerEventsActive,
} from '../../common/ga4-server-conversion';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import type {
  LegalDocumentDto,
  LegalFillDataDto,
  LegalSlug,
  LegalVersionDto,
  PendingLegalVersionDto,
  PlatformHomeTextsInput,
  SaveLegalDocumentInput,
  PlatformBannerDto,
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

/** Banner global + feed de notificaciones del super admin. */
@Injectable()
export class PlatformService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly events: EventEmitter2,
    private readonly crypto: CryptoService,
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
    const { uploadUrl } = await this.files.getPresignedPutUrl({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  private static readonly OG_PREFIX = 'platform/og/';

  /** URL firmada para subir la imagen para redes (1200×630) al bucket público. */
  async requestOgImageUpload(mimeType: string): Promise<PlatformLogoUploadDto> {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const key = `${PlatformService.OG_PREFIX}${randomUUID()}.${ext}`;
    const { uploadUrl } = await this.files.getPresignedPutUrl({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  async setOgImage(key: string | null): Promise<PlatformWebsiteDto> {
    if (key && (!key.startsWith(PlatformService.OG_PREFIX) || key.includes('..'))) {
      throw new BadRequestException({ code: 'invalid_image_key', message: 'Imagen no válida' });
    }
    await this.checkImage(key);
    const previous = (await this.admin.platformWebsite.findFirst())?.ogImageKey ?? null;
    await this.upsertWebsite({ ogImageKey: key });
    await this.dropPrevious(previous, key);
    return this.getWebsite();
  }

  async setLogo(key: string | null): Promise<PlatformWebsiteDto> {
    if (key && (!key.startsWith(PlatformService.LOGO_PREFIX) || key.includes('..'))) {
      throw new BadRequestException({ code: 'invalid_logo_key', message: 'Logo no válido' });
    }
    await this.checkImage(key);
    const previous = (await this.admin.platformWebsite.findFirst())?.logoKey ?? null;
    await this.upsertWebsite({ logoKey: key });
    await this.dropPrevious(previous, key);
    return this.getWebsite();
  }

  /** Los bytes subidos son de verdad una imagen permitida y no pasan de 1 MB. */
  private async checkImage(key: string | null): Promise<void> {
    if (!key) return;
    await this.files.assertObjectMimeType(
      'public',
      key,
      PLATFORM_LOGO_MIME_TYPES,
      PLATFORM_LOGO_MAX_BYTES,
    );
  }

  /** La imagen sustituida o quitada ya no la usa nadie: fuera del bucket. */
  private async dropPrevious(previous: string | null, current: string | null): Promise<void> {
    if (previous && previous !== current) {
      await this.files.deleteObjects('public', [previous]).catch(() => undefined);
    }
  }

  // ---- banners ----

  async listBanners(now = new Date()): Promise<AdminPlatformBannerDto[]> {
    const rows = await this.admin.platformBanner.findMany({
      orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }],
    });
    return rows.map((r) => toAdminBannerDto(r, now));
  }

  async createBanner(input: UpsertPlatformBannerInput): Promise<AdminPlatformBannerDto> {
    const row = await this.admin.platformBanner.create({ data: bannerData(input) });
    return toAdminBannerDto(row, new Date());
  }

  async updateBanner(
    id: string,
    input: UpsertPlatformBannerInput,
  ): Promise<AdminPlatformBannerDto> {
    await this.bannerOrThrow(id);
    const row = await this.admin.platformBanner.update({ where: { id }, data: bannerData(input) });
    return toAdminBannerDto(row, new Date());
  }

  async deleteBanner(id: string): Promise<void> {
    await this.bannerOrThrow(id);
    await this.admin.platformBanner.delete({ where: { id } });
  }

  private async bannerOrThrow(id: string): Promise<void> {
    const exists = await this.admin.platformBanner.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException({ code: 'banner_not_found', message: 'Banner no encontrado' });
    }
  }

  /**
   * Banner que ve un tenant: el de más prioridad activo, dentro de sus fechas y
   * cuyo público (plan, estado) incluye al tenant.
   */
  async getPublicBanner(tenantId: string, now = new Date()): Promise<PlatformBannerDto | null> {
    const [rows, tenant] = await Promise.all([
      this.admin.platformBanner.findMany({
        where: {
          enabled: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ],
        },
        orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }],
      }),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, subscription: { select: { plan: { select: { slug: true } } } } },
      }),
    ]);
    const plan = tenant?.subscription?.plan.slug ?? null;
    const status = tenant?.status ?? null;
    const row = rows.find(
      (r) =>
        (r.plans.length === 0 || (plan != null && r.plans.includes(plan))) &&
        (r.statuses.length === 0 || (status != null && r.statuses.includes(status))),
    );
    return row ? toBannerDto(row) : null;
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

  /** Lo que ve un administrador: los avisos del equipo y los suyos. */
  private notificationScope(viewerId: string) {
    return { OR: [{ recipientId: null }, { recipientId: viewerId }] };
  }

  async listNotifications(viewerId: string): Promise<SuperAdminNotificationDto[]> {
    const rows = await this.admin.superAdminNotification.findMany({
      where: this.notificationScope(viewerId),
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body,
      link: r.link,
      readAt: r.readAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Notificaciones paginadas por cursor (de la más nueva a la más antigua),
   * todas o solo las sin leer.
   */
  async pageNotifications(args: {
    viewerId: string;
    cursor?: string;
    limit?: number;
    unread?: boolean;
  }): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
    const rows = await this.admin.superAdminNotification.findMany({
      where: {
        ...this.notificationScope(args.viewerId),
        ...(args.unread ? { readAt: null } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    });
    const items = rows.slice(0, limit).map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body,
      link: r.link,
      readAt: r.readAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
    return {
      items,
      nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }

  async markRead(id: string, viewerId: string): Promise<void> {
    await this.admin.superAdminNotification.updateMany({
      where: { id, readAt: null, ...this.notificationScope(viewerId) },
      data: { readAt: new Date() },
    });
  }

  async unreadCount(viewerId: string): Promise<{ count: number }> {
    const count = await this.admin.superAdminNotification.count({
      where: { readAt: null, ...this.notificationScope(viewerId) },
    });
    return { count };
  }

  async markAllRead(viewerId: string): Promise<void> {
    await this.admin.superAdminNotification.updateMany({
      where: { readAt: null, ...this.notificationScope(viewerId) },
      data: { readAt: new Date() },
    });
  }

  // ---- documentos legales (términos, privacidad) ----

  /**
   * Documento legal por slug. Si no se ha guardado nunca en BD, devuelve el
   * contenido por defecto (el redactado en `@storageos/shared`) con
   * `updatedAt: null`, para que la landing siempre tenga texto que mostrar.
   */
  async getLegal(slug: LegalSlug): Promise<LegalDocumentDto> {
    const row = await this.admin.platformLegalDocument.findUnique({ where: { slug } });
    if (row) {
      return {
        slug,
        title: row.title,
        content: row.content,
        updatedAt: row.updatedAt.toISOString(),
      };
    }
    const def = DEFAULT_LEGAL_DOCUMENTS[slug];
    return { slug, title: def.title, content: def.content, updatedAt: null };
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
    const [row, version] = await this.admin.$transaction([
      this.admin.platformLegalDocument.upsert({
        where: { slug },
        create: { slug, title: input.title, content: input.content },
        update: { title: input.title, content: input.content },
      }),
      this.admin.platformLegalVersion.create({
        data: {
          slug,
          title: input.title,
          content: input.content,
          createdById: superAdminId,
          notifyTenants,
        },
      }),
    ]);
    if (notifyTenants) {
      this.events.emit(PLATFORM_LEGAL_PUBLISHED, {
        versionId: version.id,
        slug,
        title: input.title,
      } satisfies PlatformLegalPublishedEvent);
    }
    return {
      slug,
      title: row.title,
      content: row.content,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listLegalVersions(slug: LegalSlug): Promise<LegalVersionDto[]> {
    const rows = await this.admin.platformLegalVersion.findMany({
      where: { slug },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        createdBy: { select: { fullName: true } },
        _count: { select: { acceptances: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      slug,
      title: r.title,
      authorName: r.createdBy?.fullName ?? null,
      notifyTenants: r.notifyTenants,
      acceptedCount: r._count.acceptances,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async getLegalVersion(slug: LegalSlug, id: string): Promise<LegalVersionDto> {
    const r = await this.admin.platformLegalVersion.findFirst({
      where: { id, slug },
      include: {
        createdBy: { select: { fullName: true } },
        _count: { select: { acceptances: true } },
      },
    });
    if (!r) {
      throw new NotFoundException({ code: 'version_not_found', message: 'Versión no encontrada' });
    }
    return {
      id: r.id,
      slug,
      title: r.title,
      content: r.content,
      authorName: r.createdBy?.fullName ?? null,
      notifyTenants: r.notifyTenants,
      acceptedCount: r._count.acceptances,
      createdAt: r.createdAt.toISOString(),
    };
  }

  /** Datos fiscales de Facturación SaaS para rellenar los huecos de los textos. */
  async legalFillData(): Promise<LegalFillDataDto> {
    const b = await this.admin.platformBillingSettings.findFirst();
    const fields: Record<string, string | null | undefined> = {
      taxId: b?.taxId,
      address: [b?.address, b?.postalCode, b?.city].filter(Boolean).join(', ') || null,
      city: b?.city,
      email: b?.email,
    };
    const values: Record<string, string> = {};
    const missing: string[] = [];
    for (const p of LEGAL_PLACEHOLDERS) {
      const v = fields[p.field]?.trim();
      if (v) values[p.key] = v;
      else missing.push(p.label);
    }
    if (b?.legalName?.trim()) values['**TrasterOS**'] = `**${b.legalName.trim()}**`;
    return { values, missing };
  }

  /**
   * Versiones que el tenant tiene pendientes de aceptar: la última de cada
   * documento que se pidió aceptar, publicada después de darse de alta.
   */
  async pendingLegalForTenant(tenantId: string): Promise<PendingLegalVersionDto[]> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { createdAt: true },
    });
    if (!tenant) return [];
    const versions = await this.admin.platformLegalVersion.findMany({
      where: { notifyTenants: true, createdAt: { gt: tenant.createdAt } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        slug: true,
        title: true,
        createdAt: true,
        acceptances: { where: { tenantId }, select: { id: true } },
      },
    });
    const latest = new Map<string, (typeof versions)[number]>();
    for (const v of versions) if (!latest.has(v.slug)) latest.set(v.slug, v);
    return [...latest.values()]
      .filter((v) => v.acceptances.length === 0)
      .map((v) => ({
        id: v.id,
        slug: v.slug as LegalSlug,
        title: v.title,
        createdAt: v.createdAt.toISOString(),
      }));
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
    const version = await this.admin.platformLegalVersion.findFirst({
      where: { id: args.versionId, notifyTenants: true },
      select: { id: true },
    });
    if (!version) {
      throw new NotFoundException({ code: 'version_not_found', message: 'Versión no encontrada' });
    }
    await this.admin.platformLegalAcceptance.upsert({
      where: { tenantId_versionId: { tenantId: args.tenantId, versionId: version.id } },
      create: {
        tenantId: args.tenantId,
        userId: args.userId,
        versionId: version.id,
        ipAddress: args.ipAddress,
      },
      update: {},
    });
  }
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
};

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
    plans: input.plans,
    statuses: input.statuses,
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
    // Un aviso crítico no se puede cerrar.
    dismissible: row.dismissible && level !== 'critical',
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAdminBannerDto(row: BannerRow, now: Date): AdminPlatformBannerDto {
  const level = row.level as AdminPlatformBannerDto['level'];
  return {
    id: row.id,
    message: row.message,
    level,
    enabled: row.enabled,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    dismissible: row.dismissible && level !== 'critical',
    linkUrl: row.linkUrl,
    linkLabel: row.linkLabel,
    plans: row.plans,
    statuses: row.statuses,
    priority: row.priority,
    live:
      row.enabled && (!row.startsAt || row.startsAt <= now) && (!row.endsAt || row.endsAt > now),
    updatedAt: row.updatedAt.toISOString(),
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
