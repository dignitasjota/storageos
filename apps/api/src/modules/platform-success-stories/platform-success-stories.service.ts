import { createHash, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  SuccessStoryBlockSchema,
  SuccessStoryMetricSchema,
  blogImageFileName,
  defaultSuccessStoryBlocks,
  successStoryPublishIssues,
  type SuccessStoryBlockInput,
  type SuccessStoryForCheck,
  type SuccessStoryMetricInput,
} from '@storageos/shared';

import {
  PROMO_PREVIEW_TTL_MS,
  buildPromoPreviewToken,
  verifyPromoPreviewToken,
} from '../../common/marketing/promo-preview-token';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { redirectDestination } from '../platform-blog/platform-blog-redirect';

import type { Env } from '../../config/env.schema';
import type { PlatformSuccessStory, Prisma } from '@storageos/database';
import type {
  CreateSuccessStoryInput,
  PublicSuccessStoryDto,
  PublicSuccessStorySummaryDto,
  SuccessStoryBlockDto,
  SuccessStoryDto,
  SuccessStoryPreviewDto,
  UpdateSuccessStoryInput,
} from '@storageos/shared';

/** Imágenes del caso: mismos formatos y tamaño que las del blog. */
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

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

/** Prefijo de las imágenes de un caso en el bucket público. */
function imagePrefix(id: string): string {
  return `platform/success-stories/${id}/`;
}

/**
 * Clave de los enlaces de vista previa de los casos: el mismo formato que las
 * landings y el blog, con otra clave derivada (un enlace no abre otra cosa).
 */
function previewKey(masterKey: string): Buffer {
  return createHash('sha256').update(`platform-success-story-preview:v1:${masterKey}`).digest();
}

/** Bloques guardados: los que no se pueden leer se descartan (nunca rompen la página). */
function parseBlocks(raw: unknown): SuccessStoryBlockInput[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SuccessStoryBlockInput[] = [];
  for (const item of raw) {
    const parsed = SuccessStoryBlockSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.key)) continue;
    seen.add(parsed.data.key);
    out.push(parsed.data);
  }
  return out;
}

function parseHighlights(raw: unknown): SuccessStoryMetricInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((h) => {
    const parsed = SuccessStoryMetricSchema.safeParse(h);
    return parsed.success ? [parsed.data] : [];
  });
}

function storyImageKeys(s: {
  logoKey: string | null;
  coverImageKey: string | null;
  ogImageKey: string | null;
  blocks: SuccessStoryBlockInput[];
}): string[] {
  return [
    s.logoKey,
    s.coverImageKey,
    s.ogImageKey,
    ...s.blocks.flatMap((b) => b.images.map((i) => i.key)),
  ].filter((k): k is string => Boolean(k));
}

/**
 * Casos de éxito de la web de TrasterOS (`trasteros.pro/casos-de-exito`). Los
 * escribe el super admin; la web pública solo ve los publicados, y de ellos solo
 * los bloques activos.
 */
@Injectable()
export class PlatformSuccessStoriesService {
  private readonly logger = new Logger(PlatformSuccessStoriesService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ── Panel admin ─────────────────────────────────────────────────────────

  async list(): Promise<SuccessStoryDto[]> {
    const rows = await this.admin.platformSuccessStory.findMany({
      orderBy: [{ isPublished: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(id: string): Promise<SuccessStoryDto> {
    return this.toDto(await this.findOrThrow(id));
  }

  async create(input: CreateSuccessStoryInput): Promise<SuccessStoryDto> {
    const slug = input.slug?.trim() || slugify(input.name) || 'caso';
    await this.assertSlugFree(slug);
    // Un caso nuevo trae los siete bloques apagados para rellenarlos.
    const blocks = input.blocks ?? defaultSuccessStoryBlocks();
    if (blocks.some((b) => b.images.length > 0)) {
      throw new BadRequestException({
        code: 'invalid_image_key',
        message: 'Guarda el caso antes de añadirle imágenes.',
      });
    }
    const row = await this.admin.$transaction(async (tx) => {
      // Un caso nuevo que toma una dirección antigua deja de redirigir a otro.
      await tx.platformSuccessStorySlugRedirect.deleteMany({ where: { oldSlug: slug } });
      return tx.platformSuccessStory.create({
        data: {
          slug,
          name: input.name.trim(),
          location: input.location?.trim() || null,
          unitsCount: input.unitsCount ?? null,
          summary: input.summary?.trim() ?? '',
          websiteUrl: input.websiteUrl?.trim() || null,
          logoAlt: input.logoAlt?.trim() ?? '',
          coverImageAlt: input.coverImageAlt?.trim() ?? '',
          highlights: (input.highlights ?? []) as unknown as Prisma.InputJsonValue,
          blocks: blocks as unknown as Prisma.InputJsonValue,
          seoTitle: input.seoTitle?.trim() || null,
          seoDescription: input.seoDescription?.trim() || null,
        },
      });
    });
    return this.toDto(row);
  }

  async update(id: string, input: UpdateSuccessStoryInput): Promise<SuccessStoryDto> {
    const existing = await this.findOrThrow(id);
    const current = {
      logoKey: existing.logoKey,
      coverImageKey: existing.coverImageKey,
      ogImageKey: existing.ogImageKey,
      blocks: parseBlocks(existing.blocks),
    };
    const next = {
      logoKey: input.logoKey !== undefined ? input.logoKey : existing.logoKey,
      coverImageKey:
        input.coverImageKey !== undefined ? input.coverImageKey : existing.coverImageKey,
      ogImageKey: input.ogImageKey !== undefined ? input.ogImageKey : existing.ogImageKey,
      blocks: input.blocks ?? current.blocks,
    };

    // Las imágenes nuevas tienen que ser de este caso y una imagen de verdad.
    const before = new Set(storyImageKeys(current));
    const after = storyImageKeys(next);
    for (const key of after) {
      if (before.has(key)) continue;
      if (!key.startsWith(imagePrefix(id)) || key.includes('..')) {
        throw new BadRequestException({
          code: 'invalid_image_key',
          message: 'La imagen no es de este caso.',
        });
      }
      await this.files.assertObjectMimeType('public', key, IMAGE_TYPES, IMAGE_MAX_BYTES, {
        mustExist: true,
      });
    }

    const data: Prisma.PlatformSuccessStoryUpdateInput = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.slug !== undefined && input.slug !== existing.slug) {
      await this.assertSlugFree(input.slug, id);
      data.slug = input.slug;
    }
    if (input.location !== undefined) data.location = input.location.trim() || null;
    if (input.unitsCount !== undefined) data.unitsCount = input.unitsCount;
    if (input.summary !== undefined) data.summary = input.summary.trim();
    if (input.websiteUrl !== undefined) data.websiteUrl = input.websiteUrl.trim() || null;
    if (input.logoAlt !== undefined) data.logoAlt = input.logoAlt.trim();
    if (input.coverImageAlt !== undefined) data.coverImageAlt = input.coverImageAlt.trim();
    if (input.highlights !== undefined) {
      data.highlights = input.highlights as unknown as Prisma.InputJsonValue;
    }
    if (input.blocks !== undefined) {
      data.blocks = input.blocks as unknown as Prisma.InputJsonValue;
    }
    if (input.seoTitle !== undefined) data.seoTitle = input.seoTitle.trim() || null;
    if (input.seoDescription !== undefined) {
      data.seoDescription = input.seoDescription.trim() || null;
    }
    if (input.logoKey !== undefined) data.logoKey = input.logoKey;
    if (input.coverImageKey !== undefined) data.coverImageKey = input.coverImageKey;
    if (input.ogImageKey !== undefined) data.ogImageKey = input.ogImageKey;

    const willBePublished = input.isPublished ?? existing.isPublished;
    if (willBePublished) {
      // Publicar, o cambiar un caso publicado: sin huecos, sin imágenes sin
      // texto alternativo y sin bloques activos vacíos.
      const { errors } = successStoryPublishIssues(
        this.checkOf({
          summary: input.summary ?? existing.summary,
          location: input.location ?? existing.location,
          unitsCount: input.unitsCount !== undefined ? input.unitsCount : existing.unitsCount,
          logoKey: next.logoKey,
          logoAlt: input.logoAlt ?? existing.logoAlt,
          coverImageKey: next.coverImageKey,
          coverImageAlt: input.coverImageAlt ?? existing.coverImageAlt,
          seoDescription: input.seoDescription ?? existing.seoDescription,
          highlights: input.highlights ?? parseHighlights(existing.highlights),
          blocks: next.blocks,
        }),
      );
      if (errors.length > 0) {
        throw new BadRequestException({
          code: 'story_not_ready',
          message: existing.isPublished
            ? 'El caso está publicado: corrige esto antes de guardar.'
            : 'Corrige esto antes de publicar el caso.',
          details: { issues: errors },
        });
      }
    }
    if (input.isPublished !== undefined) {
      data.isPublished = input.isPublished;
      // La fecha se fija la primera vez y no se mueve al despublicar y volver a publicar.
      if (input.isPublished && !existing.publishedAt) data.publishedAt = new Date();
    }

    const row = await this.admin.$transaction(async (tx) => {
      const updated = await tx.platformSuccessStory.update({ where: { id }, data });
      if (updated.slug !== existing.slug) {
        // La dirección que se deja sigue llevando al caso (308); la nueva deja
        // de redirigir a otro si era la antigua de alguno.
        await tx.platformSuccessStorySlugRedirect.upsert({
          where: { oldSlug: existing.slug },
          create: { oldSlug: existing.slug, targetId: id },
          update: { targetId: id },
        });
        await tx.platformSuccessStorySlugRedirect.deleteMany({
          where: { oldSlug: updated.slug },
        });
      }
      return updated;
    });

    // Las imágenes que ya no usa el caso se borran del almacenamiento.
    const kept = new Set(after);
    const removed = [...before].filter((k) => !kept.has(k));
    if (removed.length > 0) {
      await this.files
        .deleteObjects('public', removed)
        .catch((err) => this.logger.warn(`[casos] no se borraron imágenes: ${String(err)}`));
    }
    return this.toDto(row);
  }

  async remove(id: string): Promise<void> {
    await this.findOrThrow(id);
    await this.admin.platformSuccessStory.delete({ where: { id } });
    await this.files
      .deleteByPrefix('public', imagePrefix(id))
      .catch((err) => this.logger.warn(`[casos] no se borraron las imágenes: ${String(err)}`));
  }

  /** URL firmada para subir una imagen del caso (bucket público). */
  async requestImageUpload(
    id: string,
    args: { mimeType: string; sizeBytes: number; fileName?: string },
  ): Promise<{ uploadUrl: string; key: string; url: string; expiresIn: number }> {
    await this.findOrThrow(id);
    const ext =
      args.mimeType === 'image/png' ? 'png' : args.mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    const name = args.fileName ? blogImageFileName(args.fileName) : '';
    const key = `${imagePrefix(id)}${randomUUID().slice(0, 8)}/${name || 'imagen'}.${ext}`;
    const { uploadUrl, expiresIn } = await this.files.getPresignedPutUrl({
      bucket: 'public',
      key,
      contentType: args.mimeType,
      contentLengthRange: { min: 1, max: args.sizeBytes },
    });
    return { uploadUrl, key, url: this.files.buildPublicUrl('public', key), expiresIn };
  }

  /** Enlace para ver el caso como el visitante, aunque sea un borrador (30 min). */
  async previewLink(id: string): Promise<SuccessStoryPreviewDto> {
    const story = await this.findOrThrow(id);
    const expires = Date.now() + PROMO_PREVIEW_TTL_MS;
    const token = buildPromoPreviewToken(this.previewKey(), story.id, expires);
    const base = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    return {
      url: `${base}/casos-de-exito/${story.slug}?preview=${encodeURIComponent(token)}`,
      expiresAt: new Date(expires).toISOString(),
    };
  }

  // ── Web pública ─────────────────────────────────────────────────────────

  async listPublished(): Promise<PublicSuccessStorySummaryDto[]> {
    const rows = await this.admin.platformSuccessStory.findMany({
      where: { isPublished: true },
      orderBy: { publishedAt: 'desc' },
    });
    return rows.map((r) => this.toSummary(r));
  }

  async getPublished(slug: string): Promise<PublicSuccessStoryDto> {
    const row = await this.admin.platformSuccessStory.findFirst({
      where: { slug, isPublished: true },
    });
    if (!row) throw new NotFoundException({ code: 'story_not_found', message: 'No existe' });
    return this.toPublic(row);
  }

  /** El caso del enlace de vista previa (aunque no esté publicado). 404 si caducó. */
  async getPreview(token: string): Promise<PublicSuccessStoryDto> {
    const id = verifyPromoPreviewToken(this.previewKey(), token);
    const row = id ? await this.admin.platformSuccessStory.findUnique({ where: { id } }) : null;
    if (!row) {
      throw new NotFoundException({
        code: 'preview_expired',
        message: 'El enlace de vista previa ha caducado o no es válido.',
      });
    }
    return {
      ...this.toPublic(row),
      preview: true,
      previewState: row.isPublished ? 'published' : 'draft',
    };
  }

  /** Dirección actual de una dirección antigua de un caso publicado. 404 si no hay. */
  async redirectFor(oldSlug: string): Promise<{ slug: string }> {
    const redirect = await this.admin.platformSuccessStorySlugRedirect.findUnique({
      where: { oldSlug },
      include: { target: { select: { slug: true, isPublished: true } } },
    });
    const slug = redirectDestination({ oldSlug, target: redirect?.target ?? null });
    if (!slug) throw new NotFoundException({ code: 'story_not_found', message: 'No existe' });
    return { slug };
  }

  // ── Interno ─────────────────────────────────────────────────────────────

  private previewKey(): Buffer {
    return previewKey(this.config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
  }

  private async findOrThrow(id: string): Promise<PlatformSuccessStory> {
    const row = await this.admin.platformSuccessStory.findUnique({ where: { id } });
    if (!row) throw new NotFoundException({ code: 'story_not_found', message: 'No existe' });
    return row;
  }

  private async assertSlugFree(slug: string, exceptId?: string): Promise<void> {
    const taken = await this.admin.platformSuccessStory.findFirst({
      where: { slug, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (taken) {
      throw new ConflictException({
        code: 'slug_taken',
        message: 'Ya hay un caso con esa dirección: elige otra.',
      });
    }
  }

  private checkOf(s: {
    summary: string;
    location: string | null;
    unitsCount: number | null;
    logoKey: string | null;
    logoAlt: string;
    coverImageKey: string | null;
    coverImageAlt: string;
    seoDescription: string | null;
    highlights: SuccessStoryMetricInput[];
    blocks: SuccessStoryBlockInput[];
  }): SuccessStoryForCheck {
    return {
      summary: s.summary,
      location: s.location,
      unitsCount: s.unitsCount,
      hasLogo: Boolean(s.logoKey),
      logoAlt: s.logoAlt,
      hasCover: Boolean(s.coverImageKey),
      coverImageAlt: s.coverImageAlt,
      seoDescription: s.seoDescription,
      highlights: s.highlights,
      blocks: s.blocks,
    };
  }

  private url(key: string | null): string | null {
    return key ? this.files.buildPublicUrl('public', key) : null;
  }

  private blockDtos(blocks: SuccessStoryBlockInput[]): SuccessStoryBlockDto[] {
    return blocks.map((b) => ({
      ...b,
      images: b.images.map((i) => ({ ...i, url: this.files.buildPublicUrl('public', i.key) })),
    }));
  }

  private toDto(row: PlatformSuccessStory): SuccessStoryDto {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      location: row.location,
      unitsCount: row.unitsCount,
      summary: row.summary,
      websiteUrl: row.websiteUrl,
      logoKey: row.logoKey,
      logoUrl: this.url(row.logoKey),
      logoAlt: row.logoAlt,
      coverImageKey: row.coverImageKey,
      coverImageUrl: this.url(row.coverImageKey),
      coverImageAlt: row.coverImageAlt,
      ogImageKey: row.ogImageKey,
      ogImageUrl: this.url(row.ogImageKey),
      highlights: parseHighlights(row.highlights),
      blocks: this.blockDtos(parseBlocks(row.blocks)),
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      isPublished: row.isPublished,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toSummary(row: PlatformSuccessStory): PublicSuccessStorySummaryDto {
    return {
      slug: row.slug,
      name: row.name,
      location: row.location,
      unitsCount: row.unitsCount,
      summary: row.summary,
      logoUrl: this.url(row.logoKey),
      logoAlt: row.logoAlt || `Logo de ${row.name}`,
      coverImageUrl: this.url(row.coverImageKey),
      coverImageAlt: row.coverImageAlt || row.name,
      highlights: parseHighlights(row.highlights),
      // En la vista previa de un borrador, la fecha de hoy.
      publishedAt: (row.publishedAt ?? row.createdAt).toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toPublic(row: PlatformSuccessStory): PublicSuccessStoryDto {
    return {
      ...this.toSummary(row),
      websiteUrl: row.websiteUrl,
      blocks: this.blockDtos(parseBlocks(row.blocks).filter((b) => b.enabled)),
      seoTitle: row.seoTitle,
      seoDescription: row.seoDescription,
      ogImageUrl: this.url(row.ogImageKey),
    };
  }
}
