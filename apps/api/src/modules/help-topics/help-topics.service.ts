import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type PlatformHelpTopic } from '@storageos/database';
import {
  HELP_IMAGE_MAX_BYTES,
  HELP_IMAGE_MIME_TYPES,
  HELP_IMAGE_PREFIX,
  HELP_TOPIC_GROUPS,
  HELP_TOPICS,
  TenantFeatures,
  helpTopicHash,
  isPanelRoute,
  mergeHelpTopics,
  visibleHelpTopics,
} from '@storageos/shared';

import { TtlCache } from '../../common/cache/ttl-cache';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import type {
  AdminHelpTopicDto,
  CreateHelpTopicInput,
  HelpImageUploadDto,
  HelpTopicContent,
  HelpTopicContentInput,
  HelpTopicDto,
  HelpTopicGroup,
  HelpTopicOverride,
  TenantFeature,
  UpdateHelpTopicInput,
} from '@storageos/shared';

/**
 * Guías de «Cómo funciona»: las del código (`HELP_TOPICS`) con lo que el
 * super admin haya cambiado, ocultado o añadido (`platform_help_topics`).
 */
@Injectable()
export class HelpTopicsService {
  /** Lo que ven los tenants, unos segundos en memoria (se vacía al guardar). */
  private readonly cache = new TtlCache<HelpTopicDto[]>(
    process.env.NODE_ENV === 'test' ? 0 : 30_000,
  );

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
  ) {}

  listForTenant(): Promise<HelpTopicDto[]> {
    return this.cache.get('visible', async () => visibleHelpTopics(await this.merged()));
  }

  listForAdmin(): Promise<AdminHelpTopicDto[]> {
    return this.merged();
  }

  async create(input: CreateHelpTopicInput): Promise<AdminHelpTopicDto> {
    if (HELP_TOPICS.some((t) => t.id === input.id)) {
      throw new ConflictException({
        code: 'help_topic_exists',
        message: 'Ya hay una guía con ese identificador',
      });
    }
    const existing = await this.admin.platformHelpTopic.findUnique({
      where: { topicId: input.id },
    });
    if (existing) {
      throw new ConflictException({
        code: 'help_topic_exists',
        message: 'Ya hay una guía con ese identificador',
      });
    }
    await this.checkImage(input.imageKey ?? null);
    try {
      await this.admin.platformHelpTopic.create({
        data: {
          topicId: input.id,
          ...contentData(input.content),
          imageKey: input.imageKey ?? null,
          videoUrl: input.videoUrl || null,
          position: input.position ?? null,
          published: input.published ?? true,
        },
      });
    } catch (err) {
      // Dos altas a la vez con el mismo identificador: gana una.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'help_topic_exists',
          message: 'Ya hay una guía con ese identificador',
        });
      }
      throw err;
    }
    return this.done(input.id);
  }

  /**
   * Cambios de una guía. Solo se escribe lo que de verdad cambia (guardar un
   * formulario sin tocar nada no deja huella) y, si el formulario trae
   * `expectedUpdatedAt`, se rechaza con 409 cuando otra persona la ha cambiado
   * desde que se abrió. Devuelve también los campos cambiados (para el registro).
   */
  async update(
    topicId: string,
    input: UpdateHelpTopicInput,
  ): Promise<{ topic: AdminHelpTopicDto; changed: string[] }> {
    const original = HELP_TOPICS.find((t) => t.id === topicId);
    if (!original && !(await this.admin.platformHelpTopic.findUnique({ where: { topicId } }))) {
      throw notFound();
    }
    if (!original && input.content === null) {
      throw new BadRequestException({
        code: 'help_topic_content_required',
        message: 'Una guía creada en el panel necesita su texto',
      });
    }
    // La imagen nueva tiene que existir y ser de verdad una imagen.
    if (input.imageKey !== undefined) await this.checkImage(input.imageKey ?? null);

    const outcome = await this.admin.$transaction(async (tx) => {
      // Bloquea la fila (si existe) para que dos guardados a la vez se ordenen.
      await tx.$queryRaw`SELECT 1 FROM platform_help_topics WHERE topic_id = ${topicId} FOR UPDATE`;
      const row = await tx.platformHelpTopic.findUnique({ where: { topicId } });
      if (input.expectedUpdatedAt !== undefined) {
        const current = row?.updatedAt.toISOString() ?? null;
        if (current !== input.expectedUpdatedAt) throw staleTopic();
      }

      const data: Prisma.PlatformHelpTopicUncheckedCreateInput = { topicId };
      const changed: string[] = [];
      if (input.content !== undefined) {
        if (input.content) {
          const next = contentData(input.content);
          const baseline: HelpTopicContent | null = row?.title
            ? rowContent(row)
            : original
              ? {
                  group: original.group,
                  title: original.title,
                  summary: original.summary,
                  steps: original.steps,
                  links: original.links,
                  keywords: original.keywords ?? null,
                  feature: original.feature ?? null,
                }
              : null;
          const same = baseline ? sameContent(baseline, input.content) : false;
          if (!same) {
            Object.assign(data, next);
            if (original) data.originalHash = helpTopicHash(original);
            changed.push('content');
          }
        } else if (row?.title) {
          Object.assign(data, emptyContent());
          changed.push('content');
        }
      }
      if (input.imageKey !== undefined && (input.imageKey ?? null) !== (row?.imageKey ?? null)) {
        data.imageKey = input.imageKey ?? null;
        changed.push('imageKey');
      }
      if (input.videoUrl !== undefined && (input.videoUrl || null) !== (row?.videoUrl ?? null)) {
        data.videoUrl = input.videoUrl || null;
        changed.push('videoUrl');
      }
      if (input.position !== undefined && (input.position ?? null) !== (row?.position ?? null)) {
        data.position = input.position ?? null;
        changed.push('position');
      }
      if (input.published !== undefined && input.published !== (row?.published ?? true)) {
        data.published = input.published;
        changed.push('published');
      }
      if (input.hidden !== undefined && input.hidden !== (row?.hidden ?? false)) {
        data.hidden = input.hidden;
        changed.push('hidden');
      }

      if (changed.length > 0) {
        const { topicId: _id, ...changes } = data;
        await tx.platformHelpTopic.upsert({
          where: { topicId },
          create: data,
          update: changes,
        });
      }
      return { changed, previousImage: row?.imageKey ?? null };
    });

    if (outcome.changed.includes('imageKey')) {
      await this.dropImage(outcome.previousImage, input.imageKey ?? null);
    }
    return { topic: await this.done(topicId), changed: outcome.changed };
  }

  /**
   * Una guía creada en el panel se borra; en una del código se quitan los
   * cambios (vuelve a la original y deja de estar oculta).
   */
  async remove(topicId: string): Promise<'deleted' | 'reset' | 'unchanged'> {
    const fromCode = HELP_TOPICS.some((t) => t.id === topicId);
    const row = await this.admin.platformHelpTopic.findUnique({ where: { topicId } });
    if (!row) {
      if (fromCode) return 'unchanged';
      throw notFound();
    }
    await this.admin.platformHelpTopic.delete({ where: { topicId } });
    await this.dropImage(row.imageKey, null);
    this.cache.clear();
    return fromCode ? 'reset' : 'deleted';
  }

  /**
   * Comprueba una imagen recién subida (existe, es PNG/JPG/WebP de verdad y
   * no pasa de 2 MB) antes de guardar la guía; si no vale, se borra.
   */
  async confirmImage(key: string): Promise<void> {
    await this.checkImage(key);
  }

  /** URL firmada para subir la imagen de una guía al bucket público. */
  async requestImageUpload(mimeType: string): Promise<HelpImageUploadDto> {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const key = `${HELP_IMAGE_PREFIX}${randomUUID()}.${ext}`;
    const { uploadUrl, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: mimeType,
    });
    return { uploadUrl, formFields, key, requiredHeaders: { 'Content-Type': mimeType } };
  }

  private async merged(): Promise<AdminHelpTopicDto[]> {
    const rows = await this.admin.platformHelpTopic.findMany({ orderBy: { createdAt: 'asc' } });
    return mergeHelpTopics(
      HELP_TOPICS,
      rows.map((r) => this.toOverride(r)),
    );
  }

  private async done(topicId: string): Promise<AdminHelpTopicDto> {
    this.cache.clear();
    const topic = (await this.merged()).find((t) => t.id === topicId);
    if (!topic) throw notFound();
    return topic;
  }

  private toOverride(row: PlatformHelpTopic): HelpTopicOverride {
    return {
      topicId: row.topicId,
      content: row.title ? rowContent(row) : null,
      imageUrl: row.imageKey ? this.files.buildPublicUrl('public', row.imageKey) : null,
      imageKey: row.imageKey,
      videoUrl: row.videoUrl,
      position: row.position,
      published: row.published,
      hidden: row.hidden,
      updatedAt: row.updatedAt.toISOString(),
      originalHash: row.originalHash,
    };
  }

  /** Los bytes subidos son de verdad una imagen permitida y no pasan de 2 MB. */
  private async checkImage(key: string | null): Promise<void> {
    if (!key) return;
    if (!key.startsWith(HELP_IMAGE_PREFIX) || key.includes('..')) {
      throw new BadRequestException({ code: 'invalid_image_key', message: 'Imagen no válida' });
    }
    // `mustExist`: una clave que nunca se subió se rechaza (si no, la guía
    // quedaría con una imagen rota y se borraría la buena).
    await this.files.assertObjectMimeType(
      'public',
      key,
      HELP_IMAGE_MIME_TYPES,
      HELP_IMAGE_MAX_BYTES,
      { mustExist: true },
    );
  }

  /** La imagen sustituida o quitada ya no la usa nadie: fuera del bucket. */
  private async dropImage(previous: string | null, current: string | null): Promise<void> {
    if (previous && previous !== current) {
      await this.files.deleteObjects('public', [previous]).catch(() => undefined);
    }
  }
}

function staleTopic(): ConflictException {
  return new ConflictException({
    code: 'help_topic_changed',
    message:
      'Otra persona ha cambiado esta guía mientras la editabas. Recarga la lista y vuelve a intentarlo.',
  });
}

/** El texto guardado es el mismo que el del formulario. */
function sameContent(saved: HelpTopicContent, input: HelpTopicContentInput): boolean {
  return (
    saved.group === input.group &&
    saved.title === input.title &&
    saved.summary === input.summary &&
    JSON.stringify(saved.steps) === JSON.stringify(input.steps) &&
    JSON.stringify(saved.links) === JSON.stringify(input.links) &&
    (saved.keywords ?? '') === (input.keywords ?? '') &&
    (saved.feature ?? null) === (input.feature ?? null)
  );
}

function notFound(): NotFoundException {
  return new NotFoundException({ code: 'help_topic_not_found', message: 'La guía no existe' });
}

function contentData(c: HelpTopicContentInput) {
  return {
    group: c.group,
    title: c.title,
    summary: c.summary,
    steps: c.steps as Prisma.InputJsonValue,
    links: c.links as unknown as Prisma.InputJsonValue,
    keywords: c.keywords || null,
    feature: c.feature ?? null,
    originalHash: null,
  };
}

function emptyContent() {
  return {
    group: null,
    title: null,
    summary: null,
    steps: Prisma.DbNull,
    links: Prisma.DbNull,
    keywords: null,
    feature: null,
    originalHash: null,
  };
}

/** El texto guardado, a prueba de datos raros (los JSON no los valida la BD). */
function rowContent(row: PlatformHelpTopic): HelpTopicContent {
  const group = (HELP_TOPIC_GROUPS as readonly string[]).includes(row.group ?? '')
    ? (row.group as HelpTopicGroup)
    : 'Tu negocio';
  const steps = Array.isArray(row.steps)
    ? row.steps.filter((s): s is string => typeof s === 'string')
    : [];
  const links = Array.isArray(row.links)
    ? row.links.flatMap((l) => {
        if (!l || typeof l !== 'object' || Array.isArray(l)) return [];
        const { label, href } = l as Record<string, unknown>;
        // Se vuelve a comprobar al leer: una fila escrita a mano o un enlace a una
        // pantalla que ya no existe no llegan al tenant.
        return typeof label === 'string' && typeof href === 'string' && isPanelRoute(href)
          ? [{ label, href }]
          : [];
      })
    : [];
  const feature = (TenantFeatures as readonly string[]).includes(row.feature ?? '')
    ? (row.feature as TenantFeature)
    : null;
  return {
    group,
    title: row.title ?? '',
    summary: row.summary ?? '',
    steps,
    links,
    keywords: row.keywords,
    feature,
  };
}
