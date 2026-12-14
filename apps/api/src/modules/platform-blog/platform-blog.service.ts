import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PLATFORM_BLOG_MAX_RELATED,
  PLATFORM_BLOG_MAX_VERSIONS,
  blogCampaign,
  blogCouponCodes,
  blogImageFileName,
  blogPublishBlockers,
  blogReadingMinutes,
  normalizeBlogCategories,
  parsePlatformBlogSettings,
} from '@storageos/shared';

import { insensitiveEquals } from '../../common/insensitive-match';
import {
  PROMO_PREVIEW_TTL_MS,
  buildPromoPreviewToken,
  verifyPromoPreviewToken,
} from '../../common/marketing/promo-preview-token';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import { platformBlogPreviewKey } from './platform-blog-preview';
import { redirectDestination } from './platform-blog-redirect';

import type { Env } from '../../config/env.schema';
import type { PlatformBlogPost, PlatformBlogPostVersion, Prisma } from '@storageos/database';
import type {
  CreatePlatformBlogPostInput,
  PlatformBlogPostDto,
  PlatformBlogPostListItemDto,
  PlatformBlogPreviewDto,
  PlatformBlogSettings,
  PlatformBlogStatsDto,
  PlatformBlogLinkTargetsDto,
  PlatformBlogVersionDto,
  PlatformBlogVersionSummaryDto,
  BlogPublishCheckInput,
  PublicBlogCouponDto,
  PublicPlatformBlogPostDto,
  PublicPlatformBlogPostSummaryDto,
  UpdatePlatformBlogPostInput,
} from '@storageos/shared';

/** Slug URL-safe a partir de un texto (sin acentos, minúsculas, guiones). */
function slugify(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

/** No se publica (ni se programa) algo que dejaría la página rota. */
function assertPublishable(input: BlogPublishCheckInput): void {
  const issues = blogPublishBlockers(input);
  if (issues.length === 0) return;
  throw new BadRequestException({
    code: 'blog_post_not_ready',
    message: issues.map((i) => i.message).join(' '),
    details: { issues },
  });
}

/** Lo que se guarda en cada versión: si nada de esto cambia, no hay versión nueva. */
const VERSIONED_FIELDS = [
  'title',
  'excerpt',
  'contentMarkdown',
  'seoTitle',
  'seoDescription',
  'coverImageAlt',
  'authorName',
  'categories',
  'showToc',
] as const;

function contentChanged(before: PlatformBlogPost, after: PlatformBlogPost): boolean {
  return VERSIONED_FIELDS.some((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
}

/** La fecha programada debe ser futura (con un minuto de margen). */
function scheduledDate(iso: string): Date {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now() + 60_000) {
    throw new BadRequestException({
      code: 'publish_at_in_past',
      message: 'La fecha y hora de publicación deben ser futuras.',
    });
  }
  return at;
}

/** Prefijo de las portadas en el bucket público (`platform/blog/<id>/…`). */
const COVER_OWNER = 'platform';

/** Imágenes del texto y de la portada: mismos formatos y tamaño que el blog del negocio. */
const BLOG_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
const BLOG_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Margen para el reloj del navegador al fijar una fecha de publicación. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** Clics que cuenta una misma conexión en una entrada por hora (que no se inflen). */
const CTA_CLICKS_PER_HOUR = 5;
const CTA_SEEN_MAX = 5_000;

/** Último cambio de lo que se lee; sin cambios desde que salió, la fecha de publicación. */
function contentDate(row: PlatformBlogPost): Date {
  const published = row.publishedAt ?? row.createdAt;
  const changed = row.contentUpdatedAt;
  return changed && changed > published ? changed : published;
}

/** El blog de trasteros.pro lee su sintaxis (rutas de la web, planes, alta…). */
const PLATFORM = { site: 'platform' } as const;

/** Día de Madrid (`YYYY-MM-DD`) de un instante: los clics se cuentan por día de España. */
function madridDay(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(at);
}

/** Descuento de un cupón de la plataforma en pocas palabras («20 %», «10 € durante 3 meses»). */
function platformCouponSummary(c: {
  discountType: string;
  discountValue: number;
  durationMonths: number | null;
}): string {
  const value = Number.isInteger(c.discountValue)
    ? String(c.discountValue)
    : c.discountValue.toLocaleString('es-ES', { minimumFractionDigits: 2 });
  const amount = c.discountType === 'percentage' ? `${value} %` : `${value} €`;
  const months =
    c.durationMonths && c.durationMonths > 0
      ? ` durante ${c.durationMonths} ${c.durationMonths === 1 ? 'mes' : 'meses'}`
      : '';
  return `${amount} de descuento${months}`;
}

/**
 * Blog de la web de TrasterOS (`trasteros.pro/blog`). Lo escribe el super
 * admin; la web pública solo ve las entradas publicadas.
 */
@Injectable()
export class PlatformBlogService {
  private readonly logger = new Logger(PlatformBlogService.name);
  /** Minutos de lectura ya calculados: el listado no vuelve a analizar cada texto. */
  private readonly minutes = new Map<string, { stamp: number; value: number }>();
  /** Clics recientes por conexión y entrada (en memoria, sin guardar la IP). */
  private readonly recentClicks = new Map<string, { until: number; count: number }>();

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ── Panel admin ─────────────────────────────────────────────────────────

  async list(): Promise<PlatformBlogPostListItemDto[]> {
    const rows = await this.admin.platformBlogPost.findMany({
      omit: { contentMarkdown: true },
      orderBy: [
        { isPublished: 'asc' },
        { publishAt: { sort: 'asc', nulls: 'last' } },
        { publishedAt: 'desc' },
        { createdAt: 'desc' },
      ],
    });
    return rows.map((r) => this.toListItem(r));
  }

  async get(id: string): Promise<PlatformBlogPostDto> {
    return this.toDto(await this.findOrThrow(id));
  }

  async create(input: CreatePlatformBlogPostInput): Promise<PlatformBlogPostDto> {
    const slug = await this.freeSlug(slugify(input.slug?.trim() || input.title));
    // Programada: queda en borrador hasta la fecha.
    const publishAt = input.publishAt ? scheduledDate(input.publishAt) : null;
    const publish = !publishAt && input.isPublished === true;
    if (publish || publishAt) {
      assertPublishable({
        title: input.title,
        excerpt: input.excerpt ?? null,
        contentMarkdown: input.contentMarkdown,
      });
    }
    const row = await this.admin.$transaction(async (tx) => {
      // Una entrada nueva que toma una dirección antigua deja de redirigir a otra,
      // pero solo cuando se publica: un borrador dejaría esa dirección en un 404.
      if (publish) await tx.platformBlogSlugRedirect.deleteMany({ where: { oldSlug: slug } });
      return tx.platformBlogPost.create({
        data: {
          slug,
          title: input.title.trim(),
          excerpt: input.excerpt?.trim() || null,
          contentMarkdown: input.contentMarkdown,
          seoTitle: input.seoTitle?.trim() || null,
          seoDescription: input.seoDescription?.trim() || null,
          coverImageAlt: input.coverImageAlt?.trim() || null,
          authorName: input.authorName?.trim() || null,
          categories: normalizeBlogCategories(input.categories ?? []),
          showToc: input.showToc ?? true,
          relatedPostIds: await this.checkRelated(tx, input.relatedPostIds),
          isPublished: publish,
          publishedAt: publish ? new Date() : null,
          publishAt,
        },
      });
    });
    return this.toDto(row);
  }

  async update(id: string, input: UpdatePlatformBlogPostInput): Promise<PlatformBlogPostDto> {
    const existing = await this.findOrThrow(id);
    if (input.expectedUpdatedAt)
      this.assertSameVersion(existing.updatedAt, input.expectedUpdatedAt);
    const data: Prisma.PlatformBlogPostUpdateInput = {};
    const willBePublished = input.isPublished ?? existing.isPublished;
    if (input.publishAt) {
      if (willBePublished) {
        throw new BadRequestException({
          code: 'blog_post_already_published',
          message: 'La entrada ya está publicada. Despublícala si quieres programarla.',
        });
      }
      data.publishAt = scheduledDate(input.publishAt);
      // Reprogramada: saldrá con la fecha programada, no con la de la vez anterior.
      data.publishedAt = null;
    } else if (input.publishAt === null || input.isPublished === true) {
      // Cancelar la programación, o publicar ya (deja de estar programada).
      data.publishAt = null;
    }
    if (input.title !== undefined) data.title = input.title.trim();
    if (input.slug !== undefined) {
      const base = slugify(input.slug?.trim() || existing.title);
      if (base !== existing.slug) data.slug = await this.freeSlug(base, id);
    }
    if (input.excerpt !== undefined) data.excerpt = input.excerpt?.trim() || null;
    if (input.contentMarkdown !== undefined) data.contentMarkdown = input.contentMarkdown;
    if (input.seoTitle !== undefined) data.seoTitle = input.seoTitle?.trim() || null;
    if (input.seoDescription !== undefined)
      data.seoDescription = input.seoDescription?.trim() || null;
    if (input.coverImageAlt !== undefined) data.coverImageAlt = input.coverImageAlt?.trim() || null;
    if (input.authorName !== undefined) data.authorName = input.authorName?.trim() || null;
    if (input.categories !== undefined) {
      data.categories = normalizeBlogCategories(input.categories);
    }
    if (input.showToc !== undefined) data.showToc = input.showToc;
    if (input.relatedPostIds !== undefined) {
      data.relatedPostIds = await this.checkRelated(this.admin, input.relatedPostIds, id);
    }
    if (input.isPublished !== undefined) {
      data.isPublished = input.isPublished;
      // La fecha de publicación se fija la primera vez y no se mueve al
      // despublicar y volver a publicar (es la que ven el lector y Google).
      if (input.isPublished && !existing.publishedAt) data.publishedAt = new Date();
    }
    if (input.publishedAt && willBePublished) {
      const at = new Date(input.publishedAt);
      if (at.getTime() > Date.now() + CLOCK_SKEW_MS) {
        throw new BadRequestException({
          code: 'published_at_in_future',
          message: 'La fecha de publicación no puede ser futura. Para eso, prográmala.',
        });
      }
      data.publishedAt = at;
    }
    // Solo al publicar, programar o cambiar lo que se lee de algo que se verá:
    // retocar la dirección o la fecha de una entrada antigua no se bloquea.
    const goesLive = (input.isPublished === true && !existing.isPublished) || !!input.publishAt;
    const next = {
      title: (data.title as string | undefined) ?? existing.title,
      excerpt: data.excerpt !== undefined ? (data.excerpt as string | null) : existing.excerpt,
      contentMarkdown: input.contentMarkdown ?? existing.contentMarkdown,
    };
    const rewritten =
      next.title !== existing.title ||
      next.excerpt !== existing.excerpt ||
      next.contentMarkdown !== existing.contentMarkdown;
    const staysVisible = willBePublished || (!!existing.publishAt && input.publishAt !== null);
    if (goesLive || (staysVisible && rewritten)) assertPublishable(next);
    const readable =
      (input.title !== undefined && data.title !== existing.title) ||
      (input.excerpt !== undefined && data.excerpt !== existing.excerpt) ||
      (input.contentMarkdown !== undefined && data.contentMarkdown !== existing.contentMarkdown);
    if (readable) data.contentUpdatedAt = new Date();
    const row = await this.admin.$transaction(async (tx) => {
      // Con la fila bloqueada: entre la lectura de arriba y aquí pudo guardar otro.
      await tx.$queryRaw`SELECT 1 FROM platform_blog_posts WHERE id = ${id}::uuid FOR UPDATE`;
      const before = await tx.platformBlogPost.findUniqueOrThrow({ where: { id } });
      if (input.expectedUpdatedAt) {
        this.assertSameVersion(before.updatedAt, input.expectedUpdatedAt);
      }
      const updated = await tx.platformBlogPost.update({ where: { id }, data });
      if (contentChanged(before, updated)) await this.keepVersion(tx, before);
      if (updated.slug !== existing.slug) {
        // La dirección que se deja sigue llevando a la entrada (308). Un borrador
        // que nunca se publicó no le quita la redirección a la entrada que la tenía.
        if (existing.publishedAt) {
          await tx.platformBlogSlugRedirect.upsert({
            where: { oldSlug: existing.slug },
            create: { oldSlug: existing.slug, targetId: id },
            update: { targetId: id },
          });
        } else {
          await tx.platformBlogSlugRedirect.createMany({
            data: [{ oldSlug: existing.slug, targetId: id }],
            skipDuplicates: true,
          });
        }
        await tx.platformBlogSlugRedirect.deleteMany({
          where: { oldSlug: updated.slug, targetId: id },
        });
      }
      // Publicada: su dirección ya no redirige a otra entrada.
      if (updated.isPublished) {
        await tx.platformBlogSlugRedirect.deleteMany({ where: { oldSlug: updated.slug } });
      }
      return updated;
    });
    return this.toDto(row);
  }

  // ── Historial de versiones ──────────────────────────────────────────────

  async listVersions(id: string): Promise<PlatformBlogVersionSummaryDto[]> {
    await this.findOrThrow(id);
    const rows = await this.admin.platformBlogPostVersion.findMany({
      where: { postId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: PLATFORM_BLOG_MAX_VERSIONS,
    });
    return rows.map((r) => this.toVersionSummary(r));
  }

  async getVersion(id: string, versionId: string): Promise<PlatformBlogVersionDto> {
    const row = await this.admin.platformBlogPostVersion.findFirst({
      where: { id: versionId, postId: id },
    });
    if (!row) {
      throw new NotFoundException({ code: 'version_not_found', message: 'Esa versión no existe' });
    }
    return {
      ...this.toVersionSummary(row),
      excerpt: row.excerpt,
      contentMarkdown: row.contentMarkdown,
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      coverImageAlt: row.coverImageAlt,
      authorName: row.authorName,
      categories: row.categories,
      showToc: row.showToc,
    };
  }

  /**
   * Devuelve el contenido a como estaba en una versión (lo de ahora queda a su
   * vez en el historial). No cambia la dirección, la portada ni si está publicada.
   */
  async restoreVersion(
    id: string,
    versionId: string,
    expectedUpdatedAt?: string,
  ): Promise<PlatformBlogPostDto> {
    const v = await this.getVersion(id, versionId);
    return this.update(id, {
      title: v.title,
      excerpt: v.excerpt ?? '',
      contentMarkdown: v.contentMarkdown,
      seoTitle: v.seoTitle ?? '',
      seoDescription: v.seoDescription ?? '',
      coverImageAlt: v.coverImageAlt ?? '',
      authorName: v.authorName ?? '',
      categories: v.categories,
      showToc: v.showToc,
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
  }

  private async keepVersion(tx: Prisma.TransactionClient, post: PlatformBlogPost): Promise<void> {
    await tx.platformBlogPostVersion.create({
      data: {
        postId: post.id,
        title: post.title,
        excerpt: post.excerpt,
        contentMarkdown: post.contentMarkdown,
        seoTitle: post.seoTitle,
        seoDescription: post.seoDescription,
        coverImageAlt: post.coverImageAlt,
        authorName: post.authorName,
        categories: post.categories,
        showToc: post.showToc,
        wasPublished: post.isPublished,
        savedAt: post.updatedAt,
      },
    });
    const old = await tx.platformBlogPostVersion.findMany({
      where: { postId: post.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: PLATFORM_BLOG_MAX_VERSIONS,
      select: { id: true },
    });
    if (old.length > 0) {
      await tx.platformBlogPostVersion.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    }
  }

  private toVersionSummary(row: PlatformBlogPostVersion): PlatformBlogVersionSummaryDto {
    return {
      id: row.id,
      savedAt: row.savedAt.toISOString(),
      replacedAt: row.createdAt.toISOString(),
      title: row.title,
      characters: row.contentMarkdown.length,
      wasPublished: row.wasPublished,
    };
  }

  /** Direcciones de entradas y casos de éxito (para avisar de enlaces rotos). */
  async linkTargets(): Promise<PlatformBlogLinkTargetsDto> {
    const [posts, redirects, stories] = await Promise.all([
      this.admin.platformBlogPost.findMany({ select: { slug: true, isPublished: true } }),
      this.admin.platformBlogSlugRedirect.findMany({
        select: { oldSlug: true, target: { select: { isPublished: true } } },
      }),
      this.admin.platformSuccessStory.findMany({ select: { slug: true, isPublished: true } }),
    ]);
    const all = [
      ...posts.map((p) => ({ path: `/blog/${p.slug}`, live: p.isPublished })),
      // Una dirección antigua responde 308: sirve si su entrada está publicada.
      ...redirects.map((r) => ({ path: `/blog/${r.oldSlug}`, live: r.target.isPublished })),
      ...stories.map((s) => ({ path: `/casos-de-exito/${s.slug}`, live: s.isPublished })),
    ];
    const published = new Set(all.filter((x) => x.live).map((x) => x.path));
    return {
      published: [...published],
      unpublished: all.filter((x) => !x.live && !published.has(x.path)).map((x) => x.path),
    };
  }

  /**
   * Dirección actual de una entrada publicada a la que se llegó por una
   * dirección antigua. 404 si no hay redirección o la entrada ya no está publicada.
   */
  async redirectFor(oldSlug: string): Promise<{ slug: string }> {
    const redirect = await this.admin.platformBlogSlugRedirect.findUnique({
      where: { oldSlug },
      include: { target: { select: { slug: true, isPublished: true } } },
    });
    const slug = redirectDestination({ oldSlug, target: redirect?.target ?? null });
    if (!slug) throw new NotFoundException({ code: 'post_not_found', message: 'No existe' });
    return { slug };
  }

  /**
   * Enlace para ver la entrada (también en borrador o programada) como la vería
   * el lector. Firmado y válido 30 minutos; la página no se indexa.
   */
  async previewLink(id: string): Promise<PlatformBlogPreviewDto> {
    const post = await this.findOrThrow(id);
    const expires = Date.now() + PROMO_PREVIEW_TTL_MS;
    const token = buildPromoPreviewToken(this.previewKey(), post.id, expires);
    const base = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    return {
      url: `${base}/blog/${post.slug}?preview=${encodeURIComponent(token)}`,
      expiresAt: new Date(expires).toISOString(),
    };
  }

  /** La entrada del enlace de vista previa (aunque no esté publicada). 404 si caducó o no vale. */
  async getPreview(token: string): Promise<PublicPlatformBlogPostDto> {
    const id = verifyPromoPreviewToken(this.previewKey(), token);
    const row = id ? await this.admin.platformBlogPost.findUnique({ where: { id } }) : null;
    if (!row) {
      throw new NotFoundException({
        code: 'preview_expired',
        message: 'El enlace de vista previa ha caducado o no es válido.',
      });
    }
    const previewState = row.isPublished ? 'published' : row.publishAt ? 'scheduled' : 'draft';
    return {
      ...(await this.toPublic(row)),
      // Programada: la fecha en que saldrá, no la de una publicación anterior
      // (una entrada despublicada y reprogramada conserva su primera fecha).
      ...(previewState === 'scheduled' && row.publishAt
        ? { publishedAt: row.publishAt.toISOString() }
        : {}),
      preview: true,
      previewState,
    };
  }

  private previewKey(): Buffer {
    return platformBlogPreviewKey(this.config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
  }

  async remove(id: string): Promise<void> {
    const existing = await this.findOrThrow(id);
    await this.admin.$transaction(async (tx) => {
      await tx.platformBlogPost.delete({ where: { id } });
      // Las entradas que la tenían como relacionada dejan de apuntar a ella.
      const others = await tx.platformBlogPost.findMany({
        where: { relatedPostIds: { has: id } },
        select: { id: true, relatedPostIds: true },
      });
      for (const p of others) {
        await tx.platformBlogPost.update({
          where: { id: p.id },
          data: { relatedPostIds: p.relatedPostIds.filter((x) => x !== id) },
        });
      }
    });
    if (existing.coverImageKey) {
      await this.files
        .deleteObjects('public', [existing.coverImageKey])
        .catch((err) => this.logger.warn(`[blog] no se borró la portada: ${String(err)}`));
    }
  }

  async requestCoverUpload(args: {
    id: string;
    mimeType: string;
    sizeBytes: number;
    fileName?: string;
  }): Promise<{ uploadUrl: string; key: string; expiresIn: number }> {
    await this.findOrThrow(args.id);
    const fileName = args.fileName ? blogImageFileName(args.fileName) : '';
    const key = this.files.buildBlogCoverImageKey(
      COVER_OWNER,
      args.id,
      args.mimeType,
      fileName || undefined,
    );
    const { uploadUrl, expiresIn } = await this.files.getPresignedPutUrl({
      bucket: 'public',
      key,
      contentType: args.mimeType,
      contentLengthRange: { min: 1, max: args.sizeBytes },
    });
    return { uploadUrl, key, expiresIn };
  }

  async setCover(id: string, coverImageKey: string | null): Promise<PlatformBlogPostDto> {
    const existing = await this.findOrThrow(id);
    if (coverImageKey) {
      if (!coverImageKey.startsWith(`${COVER_OWNER}/blog/${id}/`)) {
        throw new BadRequestException({
          code: 'invalid_cover_key',
          message: 'La imagen no es de esta entrada',
        });
      }
      await this.files.assertObjectMimeType(
        'public',
        coverImageKey,
        BLOG_IMAGE_TYPES,
        BLOG_IMAGE_MAX_BYTES,
        { mustExist: true },
      );
    }
    const row = await this.admin.platformBlogPost.update({
      where: { id },
      data: {
        coverImageKey,
        ...(coverImageKey !== existing.coverImageKey ? { contentUpdatedAt: new Date() } : {}),
      },
    });
    if (existing.coverImageKey && existing.coverImageKey !== coverImageKey) {
      await this.files
        .deleteObjects('public', [existing.coverImageKey])
        .catch((err) => this.logger.warn(`[blog] no se borró la portada anterior: ${String(err)}`));
    }
    return this.toDto(row);
  }

  /** URL firmada para subir una imagen del texto (`platform/blog/images/…`, bucket público). */
  async requestImageUpload(args: {
    mimeType: string;
    sizeBytes: number;
    fileName?: string;
  }): Promise<{ uploadUrl: string; key: string; expiresIn: number }> {
    const fileName = args.fileName ? blogImageFileName(args.fileName) : '';
    const key = this.files.buildBlogBodyImageKey(COVER_OWNER, args.mimeType, fileName || undefined);
    const { uploadUrl, expiresIn } = await this.files.getPresignedPutUrl({
      bucket: 'public',
      key,
      contentType: args.mimeType,
      contentLengthRange: { min: 1, max: args.sizeBytes },
    });
    return { uploadUrl, key, expiresIn };
  }

  /** Comprueba la imagen subida (de la plataforma y una imagen de verdad) y da su dirección. */
  async confirmImage(key: string): Promise<{ url: string }> {
    if (!key.startsWith(`${COVER_OWNER}/blog/images/`) || key.includes('..')) {
      throw new BadRequestException({
        code: 'invalid_image_key',
        message: 'La imagen no es del blog de TrasterOS',
      });
    }
    await this.files.assertObjectMimeType('public', key, BLOG_IMAGE_TYPES, BLOG_IMAGE_MAX_BYTES, {
      mustExist: true,
    });
    return { url: this.files.buildPublicUrl('public', key) };
  }

  // ── Llamadas a la acción ────────────────────────────────────────────────

  async getSettings(): Promise<PlatformBlogSettings> {
    const row = await this.admin.platformWebsite.findFirst({ select: { blogSettings: true } });
    return parsePlatformBlogSettings(row?.blogSettings ?? null);
  }

  async updateSettings(input: PlatformBlogSettings): Promise<PlatformBlogSettings> {
    const settings = parsePlatformBlogSettings(input);
    const json = settings as unknown as Prisma.InputJsonValue;
    const row = await this.admin.platformWebsite.findFirst({ select: { id: true } });
    if (row) {
      await this.admin.platformWebsite.update({
        where: { id: row.id },
        data: { blogSettings: json },
      });
    } else {
      await this.admin.platformWebsite.create({ data: { blogSettings: json } });
    }
    return settings;
  }

  /**
   * Clic en una llamada a la acción de una entrada publicada: solo suma uno al
   * día (sin datos de quien hace clic). Una entrada que no existe no cuenta.
   */
  async recordCtaClick(slug: string, from: string | null = null): Promise<void> {
    if (from && !this.countsClick(`${from}|${slug}`)) return;
    const post = await this.admin.platformBlogPost.findFirst({
      where: { slug, isPublished: true },
      select: { id: true },
    });
    if (!post) return;
    const day = new Date(`${madridDay(new Date())}T00:00:00.000Z`);
    await this.admin.platformBlogCtaClick.upsert({
      where: { postId_day: { postId: post.id, day } },
      create: { postId: post.id, day, clicks: 1 },
      update: { clicks: { increment: 1 } },
    });
  }

  /**
   * Lo que ha traído cada entrada en los últimos `days` días: clics en sus
   * llamadas a la acción, formularios (con su campaña `blog-<entrada>` o que
   * entraron a la web por la entrada) y cuentas creadas igual. Las visitas no
   * se cuentan: trasteros.pro no tiene medición propia de páginas (están en GA4).
   */
  async stats(days: 30 | 90): Promise<PlatformBlogStatsDto> {
    const since = new Date(Date.now() - days * 86_400_000);
    const sinceDay = new Date(`${madridDay(since)}T00:00:00.000Z`);
    const posts = await this.admin.platformBlogPost.findMany({
      select: { id: true, slug: true },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    if (posts.length === 0) return { days, posts: [] };
    const campaigns = posts.map((p) => blogCampaign(p.slug));
    const [clicks, messages, tenants] = await Promise.all([
      this.admin.platformBlogCtaClick.groupBy({
        by: ['postId'],
        where: { day: { gte: sinceDay } },
        _sum: { clicks: true },
      }),
      this.admin.platformContactMessage.findMany({
        where: {
          createdAt: { gte: since },
          spamReason: null,
          OR: [{ utmCampaign: { in: campaigns } }, { landingPath: { startsWith: '/blog/' } }],
        },
        select: { utmCampaign: true, landingPath: true },
        take: 10_000,
      }),
      this.admin.tenant.findMany({
        where: {
          createdAt: { gte: since },
          OR: [
            { signupUtmCampaign: { in: campaigns } },
            { signupLandingPath: { startsWith: '/blog/' } },
          ],
        },
        select: { signupUtmCampaign: true, signupLandingPath: true },
        take: 10_000,
      }),
    ]);
    const clicksBy = new Map(clicks.map((c) => [c.postId, c._sum.clicks ?? 0]));
    // Es de la entrada por su campaña o porque la primera página que vio fue ella.
    const mine = (slug: string, campaign: string | null, landing: string | null) =>
      campaign === blogCampaign(slug) || (landing ?? '').replace(/\/+$/, '') === `/blog/${slug}`;
    return {
      days,
      posts: posts.map((p) => ({
        postId: p.id,
        slug: p.slug,
        ctaClicks: clicksBy.get(p.id) ?? 0,
        leads: messages.filter((m) => mine(p.slug, m.utmCampaign, m.landingPath)).length,
        signups: tenants.filter((t) => mine(p.slug, t.signupUtmCampaign, t.signupLandingPath))
          .length,
      })),
    };
  }

  /**
   * Cupones de la plataforma anunciados en una entrada que se pueden usar ahora:
   * activos, en fecha y con usos. Solo el código y el descuento resumido.
   */
  private async publicCoupons(markdown: string): Promise<PublicBlogCouponDto[]> {
    const codes = blogCouponCodes(markdown, PLATFORM);
    if (codes.length === 0) return [];
    const now = new Date();
    const rows = await this.admin.platformCoupon.findMany({
      where: {
        isActive: true,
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
        durationMonths: true,
        maxUses: true,
        usedCount: true,
      },
    });
    return rows
      .filter((c) => c.maxUses === null || c.usedCount < c.maxUses)
      .map((c) => ({
        code: c.code.toUpperCase(),
        summary: platformCouponSummary({
          discountType: c.discountType,
          discountValue: Number(c.discountValue),
          durationMonths: c.durationMonths,
        }),
      }));
  }

  // ── Web pública ─────────────────────────────────────────────────────────

  async listPublished(): Promise<PublicPlatformBlogPostSummaryDto[]> {
    const rows = await this.admin.platformBlogPost.findMany({
      where: { isPublished: true },
      orderBy: { publishedAt: 'desc' },
    });
    return rows.map((r) => this.toSummary(r));
  }

  async getPublished(slug: string): Promise<PublicPlatformBlogPostDto> {
    const row = await this.admin.platformBlogPost.findFirst({
      where: { slug, isPublished: true },
    });
    if (!row) throw new NotFoundException({ code: 'post_not_found', message: 'No existe' });
    return this.toPublic(row);
  }

  private async toPublic(row: PlatformBlogPost): Promise<PublicPlatformBlogPostDto> {
    const [related, coupons, blogSettings] = await Promise.all([
      this.relatedFor(row),
      this.publicCoupons(row.contentMarkdown),
      this.getSettings(),
    ]);
    return {
      ...this.toSummary(row),
      contentMarkdown: row.contentMarkdown,
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      showToc: row.showToc,
      coupons,
      blogSettings,
      related: related.map((r) => this.toSummary(r)),
    };
  }

  // ── Interno ─────────────────────────────────────────────────────────────

  private assertSameVersion(current: Date, expected: string): void {
    if (current.getTime() === new Date(expected).getTime()) return;
    throw new ConflictException({
      code: 'blog_post_changed',
      message: 'La entrada ha cambiado desde que la abriste.',
    });
  }

  private countsClick(key: string): boolean {
    const now = Date.now();
    const seen = this.recentClicks.get(key);
    if (seen && seen.until > now) {
      seen.count += 1;
      return seen.count <= CTA_CLICKS_PER_HOUR;
    }
    if (this.recentClicks.size >= CTA_SEEN_MAX) this.recentClicks.clear();
    this.recentClicks.set(key, { until: now + 3_600_000, count: 1 });
    return true;
  }

  private readingMinutesOf(row: PlatformBlogPost): number {
    const stamp = row.updatedAt.getTime();
    const cached = this.minutes.get(row.id);
    if (cached?.stamp === stamp) return cached.value;
    const value = blogReadingMinutes(row.contentMarkdown, PLATFORM);
    this.minutes.set(row.id, { stamp, value });
    return value;
  }

  private async findOrThrow(id: string): Promise<PlatformBlogPost> {
    const row = await this.admin.platformBlogPost.findUnique({ where: { id } });
    if (!row) throw new NotFoundException({ code: 'post_not_found', message: 'No existe' });
    return row;
  }

  /** El slug pedido, o con `-2`, `-3`… si ya lo usa otra entrada. */
  private async freeSlug(base: string, exceptId?: string): Promise<string> {
    const root = base || 'entrada';
    for (let n = 1; n < 100; n++) {
      const candidate = n === 1 ? root : `${root}-${n}`;
      const taken = await this.admin.platformBlogPost.findFirst({
        where: { slug: candidate, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
      });
      if (!taken) return candidate;
    }
    throw new BadRequestException({ code: 'slug_taken', message: 'Elige otra dirección' });
  }

  private coverUrl(row: Pick<PlatformBlogPost, 'coverImageKey'>): string | null {
    return row.coverImageKey ? this.files.buildPublicUrl('public', row.coverImageKey) : null;
  }

  /**
   * Relacionadas que se guardan: sin repetir, sin la propia entrada (400
   * `related_post_self`) y solo las que existen.
   */
  private async checkRelated(
    tx: Prisma.TransactionClient,
    ids: string[] | undefined,
    selfId?: string,
  ): Promise<string[]> {
    const unique = [...new Set(ids ?? [])];
    if (unique.length === 0) return [];
    if (selfId && unique.includes(selfId)) {
      throw new BadRequestException({
        code: 'related_post_self',
        message: 'Una entrada no puede ser relacionada de sí misma',
      });
    }
    const found = await tx.platformBlogPost.findMany({
      where: { id: { in: unique } },
      select: { id: true },
    });
    const existing = new Set(found.map((p) => p.id));
    return unique.filter((id) => existing.has(id));
  }

  /**
   * Las relacionadas que se enseñan: las elegidas que estén publicadas, en su
   * orden; si no hay ninguna, las 3 últimas publicadas.
   */
  private async relatedFor(row: PlatformBlogPost): Promise<PlatformBlogPost[]> {
    const chosen = row.relatedPostIds.filter((id) => id !== row.id);
    if (chosen.length > 0) {
      const rows = await this.admin.platformBlogPost.findMany({
        where: { id: { in: chosen }, isPublished: true },
      });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = chosen
        .map((id) => byId.get(id))
        .filter((r): r is PlatformBlogPost => !!r)
        .slice(0, PLATFORM_BLOG_MAX_RELATED);
      if (ordered.length > 0) return ordered;
    }
    return this.admin.platformBlogPost.findMany({
      where: { isPublished: true, id: { not: row.id } },
      orderBy: { publishedAt: 'desc' },
      take: PLATFORM_BLOG_MAX_RELATED,
    });
  }

  private toDto(row: PlatformBlogPost): PlatformBlogPostDto {
    return { ...this.toListItem(row), contentMarkdown: row.contentMarkdown };
  }

  private toListItem(row: Omit<PlatformBlogPost, 'contentMarkdown'>): PlatformBlogPostListItemDto {
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt,
      coverImageUrl: this.coverUrl(row),
      coverImageAlt: row.coverImageAlt,
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      authorName: row.authorName,
      categories: row.categories,
      showToc: row.showToc,
      relatedPostIds: row.relatedPostIds,
      isPublished: row.isPublished,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      publishAt: row.publishAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toSummary(row: PlatformBlogPost): PublicPlatformBlogPostSummaryDto {
    return {
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt,
      coverImageUrl: this.coverUrl(row),
      coverImageAlt: row.coverImageAlt || row.title,
      authorName: row.authorName,
      categories: row.categories,
      // En la vista previa de un borrador, la fecha programada o la de hoy.
      publishedAt: (row.publishedAt ?? row.publishAt ?? row.createdAt).toISOString(),
      updatedAt: contentDate(row).toISOString(),
      // Lo que se lee: sin la sintaxis de los bloques (llamadas a la acción, vídeos…).
      readingMinutes: this.readingMinutesOf(row),
    };
  }
}
