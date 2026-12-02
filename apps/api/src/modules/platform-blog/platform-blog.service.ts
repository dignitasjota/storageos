import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { blogImageFileName, normalizeBlogCategories, readingMinutes } from '@storageos/shared';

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
import type { PlatformBlogPost, Prisma } from '@storageos/database';
import type {
  CreatePlatformBlogPostInput,
  PlatformBlogPostDto,
  PlatformBlogPreviewDto,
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

/**
 * Blog de la web de TrasterOS (`trasteros.pro/blog`). Lo escribe el super
 * admin; la web pública solo ve las entradas publicadas.
 */
@Injectable()
export class PlatformBlogService {
  private readonly logger = new Logger(PlatformBlogService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ── Panel admin ─────────────────────────────────────────────────────────

  async list(): Promise<PlatformBlogPostDto[]> {
    const rows = await this.admin.platformBlogPost.findMany({
      orderBy: [
        { isPublished: 'asc' },
        { publishAt: { sort: 'asc', nulls: 'last' } },
        { publishedAt: 'desc' },
        { createdAt: 'desc' },
      ],
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(id: string): Promise<PlatformBlogPostDto> {
    return this.toDto(await this.findOrThrow(id));
  }

  async create(input: CreatePlatformBlogPostInput): Promise<PlatformBlogPostDto> {
    const slug = await this.freeSlug(slugify(input.slug?.trim() || input.title));
    // Programada: queda en borrador hasta la fecha.
    const publishAt = input.publishAt ? scheduledDate(input.publishAt) : null;
    const publish = !publishAt && input.isPublished === true;
    const row = await this.admin.$transaction(async (tx) => {
      // Una entrada nueva que toma una dirección antigua deja de redirigir a otra.
      await tx.platformBlogSlugRedirect.deleteMany({ where: { oldSlug: slug } });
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
    if (input.isPublished !== undefined) {
      data.isPublished = input.isPublished;
      // La fecha de publicación se fija la primera vez y no se mueve al
      // despublicar y volver a publicar (es la que ven el lector y Google).
      if (input.isPublished && !existing.publishedAt) data.publishedAt = new Date();
    }
    const row = await this.admin.$transaction(async (tx) => {
      const updated = await tx.platformBlogPost.update({ where: { id }, data });
      if (updated.slug !== existing.slug) {
        // La dirección que se deja sigue llevando a la entrada (308), y la nueva
        // deja de redirigir a otra si era la antigua de alguna.
        await tx.platformBlogSlugRedirect.upsert({
          where: { oldSlug: existing.slug },
          create: { oldSlug: existing.slug, targetId: id },
          update: { targetId: id },
        });
        await tx.platformBlogSlugRedirect.deleteMany({ where: { oldSlug: updated.slug } });
      }
      return updated;
    });
    return this.toDto(row);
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
    await this.admin.platformBlogPost.delete({ where: { id } });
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
      await this.files.assertObjectMimeType('public', coverImageKey, [
        'image/png',
        'image/jpeg',
        'image/webp',
      ]);
    }
    const row = await this.admin.platformBlogPost.update({
      where: { id },
      data: { coverImageKey },
    });
    if (existing.coverImageKey && existing.coverImageKey !== coverImageKey) {
      await this.files
        .deleteObjects('public', [existing.coverImageKey])
        .catch((err) => this.logger.warn(`[blog] no se borró la portada anterior: ${String(err)}`));
    }
    return this.toDto(row);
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
    const related = await this.admin.platformBlogPost.findMany({
      where: { isPublished: true, id: { not: row.id } },
      orderBy: { publishedAt: 'desc' },
      take: 3,
    });
    return {
      ...this.toSummary(row),
      contentMarkdown: row.contentMarkdown,
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      related: related.map((r) => this.toSummary(r)),
    };
  }

  // ── Interno ─────────────────────────────────────────────────────────────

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

  private coverUrl(row: PlatformBlogPost): string | null {
    return row.coverImageKey ? this.files.buildPublicUrl('public', row.coverImageKey) : null;
  }

  private toDto(row: PlatformBlogPost): PlatformBlogPostDto {
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt,
      contentMarkdown: row.contentMarkdown,
      coverImageUrl: this.coverUrl(row),
      coverImageAlt: row.coverImageAlt,
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      authorName: row.authorName,
      categories: row.categories,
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
      updatedAt: row.updatedAt.toISOString(),
      readingMinutes: readingMinutes(row.contentMarkdown),
    };
  }
}
