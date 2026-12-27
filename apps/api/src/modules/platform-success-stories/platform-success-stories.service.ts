import { createHash, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  SuccessStoryBlockSchema,
  SuccessStoryMetricSchema,
  SuccessStoryPlacementError,
  blogImageFileName,
  defaultSuccessStoryBlocks,
  hasComputedSuccessStoryMetric,
  parseSuccessStorySnapshot,
  placeSuccessStoryMetrics,
  refreshSuccessStoryMetrics,
  successStoryCampaign,
  successStoryExcerpt,
  successStoryPublishIssues,
  successStorySnapshotDto,
  type ApplySuccessStoryMetricsInput,
  type PublicSuccessStoryFeatureUseDto,
  type SuccessStoryBlockInput,
  type SuccessStoryComputedKey,
  type SuccessStoryComputedSnapshot,
  type SuccessStoryEvent,
  type SuccessStoryForCheck,
  type SuccessStoryMetricInput,
  type SuccessStoryStatsDto,
  type SuccessStoryStatsPeriod,
} from '@storageos/shared';

import {
  deriveLinkKeys,
  linkSecrets,
  type LinkKeys,
  type LinkSecrets,
} from '../../common/crypto/link-keys';
import { todayInTimezone } from '../../common/format';
import {
  PROMO_PREVIEW_TTL_MS,
  buildPromoPreviewToken,
  verifyPromoPreviewToken,
} from '../../common/marketing/promo-preview-token';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { redirectDestination } from '../platform-blog/platform-blog-redirect';

import { SuccessStoryMetricsService } from './success-story-metrics.service';

import type { Env } from '../../config/env.schema';
import type { PlatformSuccessStory } from '@storageos/database';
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

/** Día de hoy en España (AAAA-MM-DD): el de los recuentos y el de los datos. */
function madridDay(at: Date): string {
  return todayInTimezone('Europe/Madrid', at).toISOString().slice(0, 10);
}

/** Columna de cada evento en la medición del día. */
const EVENT_COLUMNS = {
  visit: 'visits',
  demo_click: 'demoClicks',
  trial_click: 'trialClicks',
  website_click: 'websiteClicks',
} as const satisfies Record<SuccessStoryEvent, string>;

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
function previewKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHash('sha256').update(`platform-success-story-preview:v1:${s}`).digest(),
  );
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
    private readonly metrics: SuccessStoryMetricsService,
  ) {}

  // ── Panel admin ─────────────────────────────────────────────────────────

  async list(): Promise<SuccessStoryDto[]> {
    const rows = await this.admin.platformSuccessStory.findMany({
      orderBy: [{ isPublished: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }],
    });
    const names = await this.tenantNames(rows.map((r) => r.tenantId));
    return rows.map((r) => this.toDto(r, names));
  }

  async get(id: string): Promise<SuccessStoryDto> {
    return this.dto(await this.findOrThrow(id));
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
    return this.dto(row);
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
    if (input.featuredOnHome !== undefined) data.featuredOnHome = input.featuredOnHome;
    // Las cifras calculadas publicadas: si ya no queda ninguna, sin fecha de datos.
    if (
      (input.highlights !== undefined || input.blocks !== undefined) &&
      !hasComputedSuccessStoryMetric({
        highlights: input.highlights ?? parseHighlights(existing.highlights),
        blocks: next.blocks,
      })
    ) {
      data.metricsAsOf = null;
    }

    const row = await this.admin.$transaction(async (tx) => {
      // La portada destaca un caso a la vez: al marcar este, los demás dejan de estarlo.
      if (input.featuredOnHome && !existing.featuredOnHome) {
        await tx.platformSuccessStory.updateMany({
          where: { featuredOnHome: true, id: { not: id } },
          data: { featuredOnHome: false },
        });
      }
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
    return this.dto(row);
  }

  // ── Cifras calculadas con los datos del centro ──────────────────────────

  /** Vincula el caso a un centro (tenant) o lo desvincula. El cálculo anterior se descarta. */
  async linkTenant(id: string, tenantId: string | null): Promise<SuccessStoryDto> {
    const existing = await this.findOrThrow(id);
    if (tenantId) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true },
      });
      if (!tenant) throw new NotFoundException({ code: 'tenant_not_found', message: 'No existe' });
    }
    if (existing.tenantId === tenantId) return this.dto(existing);
    const row = await this.admin.platformSuccessStory.update({
      where: { id },
      data: { tenantId, computedMetrics: Prisma.DbNull },
    });
    return this.dto(row);
  }

  /**
   * «Calcular con los datos del centro»: guarda el cálculo como propuesta. No
   * cambia nada de lo publicado (eso lo hacen «Publicar» y «Recalcular»).
   */
  async calculate(id: string): Promise<SuccessStoryDto> {
    const story = await this.findOrThrow(id);
    const snapshot = await this.computeSnapshot(story);
    const row = await this.admin.platformSuccessStory.update({
      where: { id },
      data: { computedMetrics: snapshot as unknown as Prisma.InputJsonValue },
    });
    return this.dto(row);
  }

  /**
   * Publica las cifras elegidas del último cálculo (en una cifra destacada o en
   * la de un bloque). Quedan fijadas con la fecha de sus datos.
   */
  async applyMetrics(
    id: string,
    placements: ApplySuccessStoryMetricsInput['placements'],
  ): Promise<SuccessStoryDto> {
    const story = await this.findOrThrow(id);
    const snapshot = parseSuccessStorySnapshot(story.computedMetrics);
    if (!snapshot || snapshot.tenantId !== story.tenantId) {
      throw new BadRequestException({
        code: 'metrics_not_calculated',
        message: 'Calcula antes las cifras con los datos del centro.',
      });
    }
    const placed = this.place(
      { highlights: parseHighlights(story.highlights), blocks: parseBlocks(story.blocks) },
      placements,
      snapshot,
    );
    const row = await this.admin.platformSuccessStory.update({
      where: { id },
      data: {
        highlights: placed.highlights as unknown as Prisma.InputJsonValue,
        blocks: placed.blocks as unknown as Prisma.InputJsonValue,
        metricsAsOf: new Date(`${madridDay(new Date(snapshot.calculatedAt))}T00:00:00.000Z`),
      },
    });
    return this.dto(row);
  }

  /**
   * «Recalcular»: vuelve a calcular con los datos de hoy y actualiza las cifras
   * calculadas que estén publicadas (las escritas a mano no se tocan).
   */
  async recalculate(id: string): Promise<SuccessStoryDto & { updated: number }> {
    const story = await this.findOrThrow(id);
    const snapshot = await this.computeSnapshot(story);
    const refreshed = refreshSuccessStoryMetrics(
      { highlights: parseHighlights(story.highlights), blocks: parseBlocks(story.blocks) },
      this.valuesOf(snapshot),
    );
    const anyPlaced = hasComputedSuccessStoryMetric(refreshed);
    const row = await this.admin.platformSuccessStory.update({
      where: { id },
      data: {
        computedMetrics: snapshot as unknown as Prisma.InputJsonValue,
        highlights: refreshed.highlights as unknown as Prisma.InputJsonValue,
        blocks: refreshed.blocks as unknown as Prisma.InputJsonValue,
        metricsAsOf: anyPlaced
          ? new Date(`${madridDay(new Date(snapshot.calculatedAt))}T00:00:00.000Z`)
          : null,
      },
    });
    return { ...(await this.dto(row)), updated: refreshed.updated };
  }

  // ── Medición ────────────────────────────────────────────────────────────

  /**
   * Visita o clic en un caso publicado: solo se suma uno al recuento del día (sin
   * datos de quien visita). Un caso que no existe o no está publicado no cuenta.
   */
  async recordEvent(slug: string, type: SuccessStoryEvent): Promise<void> {
    const story = await this.admin.platformSuccessStory.findFirst({
      where: { slug, isPublished: true },
      select: { id: true },
    });
    if (!story) return;
    const day = new Date(`${madridDay(new Date())}T00:00:00.000Z`);
    const column = EVENT_COLUMNS[type];
    await this.admin.platformSuccessStoryStat.upsert({
      where: { storyId_day: { storyId: story.id, day } },
      create: { storyId: story.id, day, [column]: 1 },
      update: { [column]: { increment: 1 } },
    });
  }

  /**
   * Lo que ha traído el caso: visitas y clics (medición propia), formularios
   * enviados desde él y los leads del panel admin con su campaña (`caso-<slug>`,
   * también de sus direcciones antiguas), y de ellos los que crearon su cuenta o
   * pagan, con el mismo criterio que los resultados de Leads (las fases por las
   * que pasaron de verdad).
   */
  async stats(id: string, period: SuccessStoryStatsPeriod): Promise<SuccessStoryStatsDto> {
    const story = await this.findOrThrow(id);
    const since = period === 'all' ? null : new Date(Date.now() - Number(period) * 86_400_000);
    const sinceDay = since ? new Date(`${madridDay(since)}T00:00:00.000Z`) : null;
    const oldSlugs = await this.admin.platformSuccessStorySlugRedirect.findMany({
      where: { targetId: id },
      select: { oldSlug: true },
    });
    const campaigns = [story.slug, ...oldSlugs.map((r) => r.oldSlug)].map(successStoryCampaign);
    const created = since ? { createdAt: { gte: since } } : {};
    const [counters, formSubmissions, leads] = await Promise.all([
      this.admin.platformSuccessStoryStat.aggregate({
        where: { storyId: id, ...(sinceDay ? { day: { gte: sinceDay } } : {}) },
        _sum: { visits: true, demoClicks: true, trialClicks: true, websiteClicks: true },
      }),
      this.admin.platformContactMessage.count({
        where: {
          kind: 'success_story',
          utmCampaign: { in: campaigns },
          spamReason: null,
          ...created,
        },
      }),
      this.admin.platformLead.findMany({
        where: { discardedAt: null, utmCampaign: { in: campaigns }, ...created },
        select: { trialAt: true, customerAt: true },
      }),
    ]);
    return {
      period,
      from: since?.toISOString() ?? null,
      visits: counters._sum.visits ?? 0,
      demoClicks: counters._sum.demoClicks ?? 0,
      trialClicks: counters._sum.trialClicks ?? 0,
      websiteClicks: counters._sum.websiteClicks ?? 0,
      formSubmissions,
      leads: leads.length,
      withAccount: leads.filter((l) => l.trialAt).length,
      paying: leads.filter((l) => l.customerAt).length,
    };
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
  ): Promise<{
    uploadUrl: string;
    formFields: Record<string, string> | null;
    key: string;
    url: string;
    expiresIn: number;
  }> {
    await this.findOrThrow(id);
    const ext =
      args.mimeType === 'image/png' ? 'png' : args.mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    const name = args.fileName ? blogImageFileName(args.fileName) : '';
    const key = `${imagePrefix(id)}${randomUUID().slice(0, 8)}/${name || 'imagen'}.${ext}`;
    const { uploadUrl, expiresIn, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: args.mimeType,
    });
    return { uploadUrl, formFields, key, url: this.files.buildPublicUrl('public', key), expiresIn };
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

  /** El caso destacado en la portada, si está publicado. */
  async featured(): Promise<PublicSuccessStorySummaryDto | null> {
    const row = await this.admin.platformSuccessStory.findFirst({
      where: { featuredOnHome: true, isPublished: true },
    });
    return row ? this.toSummary(row) : null;
  }

  /**
   * Bloques publicados que enlazan una página de funcionalidad: el recuadro
   * «Así lo usa…» de esa página (los casos más recientes primero).
   */
  async featureUses(featureSlug: string): Promise<PublicSuccessStoryFeatureUseDto[]> {
    const rows = await this.admin.platformSuccessStory.findMany({
      where: { isPublished: true },
      orderBy: { publishedAt: 'desc' },
    });
    const uses: PublicSuccessStoryFeatureUseDto[] = [];
    for (const row of rows) {
      const block = parseBlocks(row.blocks).find((b) => b.enabled && b.featureSlug === featureSlug);
      if (!block) continue;
      uses.push({
        storySlug: row.slug,
        storyName: row.name,
        blockKey: block.key,
        blockTitle: block.title,
        excerpt: successStoryExcerpt(block),
        logoUrl: this.url(row.logoKey),
        logoAlt: row.logoAlt || `Logo de ${row.name}`,
      });
    }
    return uses;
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

  private async computeSnapshot(
    story: PlatformSuccessStory,
  ): Promise<SuccessStoryComputedSnapshot> {
    if (!story.tenantId) {
      throw new BadRequestException({
        code: 'story_without_tenant',
        message: 'Vincula antes el caso al centro del que salen las cifras.',
      });
    }
    const values = await this.metrics.compute(story.tenantId);
    return { tenantId: story.tenantId, calculatedAt: new Date().toISOString(), values };
  }

  private valuesOf(
    snapshot: SuccessStoryComputedSnapshot,
  ): Map<SuccessStoryComputedKey, number | null> {
    return new Map(snapshot.values.map((v) => [v.key, v.value]));
  }

  private place(
    current: { highlights: SuccessStoryMetricInput[]; blocks: SuccessStoryBlockInput[] },
    placements: ApplySuccessStoryMetricsInput['placements'],
    snapshot: SuccessStoryComputedSnapshot,
  ) {
    try {
      return placeSuccessStoryMetrics(current, placements, this.valuesOf(snapshot));
    } catch (err) {
      if (err instanceof SuccessStoryPlacementError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      throw err;
    }
  }

  private async tenantNames(ids: (string | null)[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    if (unique.length === 0) return new Map();
    const rows = await this.admin.tenant.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((t) => [t.id, t.name]));
  }

  private async dto(row: PlatformSuccessStory): Promise<SuccessStoryDto> {
    return this.toDto(row, await this.tenantNames([row.tenantId]));
  }

  private previewKey(): LinkKeys {
    return previewKey(linkSecrets(this.config));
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

  private toDto(row: PlatformSuccessStory, tenantNames: Map<string, string>): SuccessStoryDto {
    const snapshot = parseSuccessStorySnapshot(row.computedMetrics);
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
      featuredOnHome: row.featuredOnHome,
      tenantId: row.tenantId,
      tenantName: row.tenantId ? (tenantNames.get(row.tenantId) ?? null) : null,
      computedMetrics: snapshot ? successStorySnapshotDto(snapshot) : null,
      metricsAsOf: row.metricsAsOf?.toISOString().slice(0, 10) ?? null,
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
      // La fecha de los datos solo si se ve alguna cifra calculada.
      metricsAsOf:
        row.metricsAsOf &&
        hasComputedSuccessStoryMetric({
          highlights: parseHighlights(row.highlights),
          blocks: parseBlocks(row.blocks),
        })
          ? row.metricsAsOf.toISOString().slice(0, 10)
          : null,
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
