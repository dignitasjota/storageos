import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AREA_PAGE_CITY_MIN_WORDS,
  AREA_PAGE_MIN_WORDS,
  MAX_NEARBY_AREA_PAGES,
  areaPageSlug,
  citySlug,
  parseAreaPageDraft,
  resolveAreaPages,
  wordCount,
  type AreaPageDraftDto,
  type AreaPageOverviewDto,
  type AreaPagesSettingsDto,
  type CreateAreaPageInput,
  type DraftAreaPageInput,
  type UpdateAreaPageInput,
} from '@storageos/shared';

import { AiService } from '../ai/ai.service';
import { AuditService } from '../auth/audit.service';
import { PrismaService } from '../database/prisma.service';
import { LandingService } from '../landing/landing.service';

import { AREA_PAGE_DRAFT_SYSTEM, areaPageDraftContext } from './area-page-draft';
import { toAreaContent, toAreaPageDto } from './area-page.mapper';

import type { Prisma, WebAreaPage } from '@storageos/database';

/**
 * Páginas de zona de la web del tenant (`/trasteros-en-<zona>`): el texto propio
 * de la página de cada ciudad con locales y las páginas de zonas cercanas.
 * `LandingService` las sirve; la lógica de qué se muestra vive en shared
 * (`resolveAreaPages`).
 */
@Injectable()
export class AreaPagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly landing: LandingService,
    private readonly ai: AiService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Borrador con IA de una página de zona con los datos reales de sus locales
   * (dirección, horario, tamaños y precios). No guarda nada: el tenant lo
   * revisa en el formulario. Ciudad = la zona tiene locales; si no, zona
   * cercana con los locales elegidos.
   */
  async draft(
    tenantId: string,
    userId: string,
    input: DraftAreaPageInput,
  ): Promise<AreaPageDraftDto> {
    const slug = areaPageSlug({ name: input.name });
    if (!slug) {
      throw new BadRequestException({ code: 'invalid_slug', message: 'Nombre no válido' });
    }
    const tenant = await this.prisma.withTenant(
      (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } }),
      tenantId,
    );
    if (!tenant)
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    const site = await this.landing.getBySlug(tenant.slug);
    const inCity = site.facilities.filter((f) => f.city && citySlug(f.city) === slug);
    const kind = inCity.length > 0 ? 'city' : 'nearby';
    const facilities =
      kind === 'city' ? inCity : site.facilities.filter((f) => input.facilityIds.includes(f.id));
    if (facilities.length === 0) {
      throw new BadRequestException({
        code: 'area_page_facilities_required',
        message: 'Elige qué local se muestra en esta zona',
      });
    }
    const text = await this.ai.completeText({
      tenantId,
      userId,
      feature: 'area_page_draft',
      system: AREA_PAGE_DRAFT_SYSTEM,
      user: areaPageDraftContext({
        tenantName: site.tenantName,
        zone: input.name,
        kind,
        facilities,
        existingFaqs: site.faqs.map((f) => f.question),
      }),
      // Si la respuesta no se puede leer, la consulta se devuelve.
      accept: (reply) => parseAreaPageDraft(reply, kind) !== null,
      rejected: () =>
        new BadGatewayException({
          code: 'ai_draft_failed',
          message: 'No se ha podido redactar el texto. Inténtalo de nuevo: no ha gastado consulta.',
        }),
    });
    const draft = parseAreaPageDraft(text, kind);
    if (!draft) {
      throw new BadGatewayException({
        code: 'ai_draft_failed',
        message: 'No se ha podido redactar el texto. Inténtalo de nuevo.',
      });
    }
    return draft;
  }

  async settings(tenantId: string): Promise<AreaPagesSettingsDto> {
    const { rows, facilities, cityPageForSingleFacility } = await this.prisma.withTenant(
      async (tx) => {
        const [rows, facilities, tenant] = await Promise.all([
          tx.webAreaPage.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
          this.facilities(tx, tenantId),
          tx.tenant.findUnique({
            where: { id: tenantId },
            select: { cityPageForSingleFacility: true },
          }),
        ]);
        return {
          rows,
          facilities,
          cityPageForSingleFacility: tenant?.cityPageForSingleFacility ?? false,
        };
      },
      tenantId,
    );

    const published = rows.filter((r) => r.isPublished);
    const resolved = resolveAreaPages(facilities, published.map(toAreaContent), {
      cityPageForSingleFacility,
    });
    const bySlug = new Map(rows.map((r) => [r.slug, r]));

    const overview: AreaPageOverviewDto[] = resolved.map((p) => {
      const row = bySlug.get(p.slug) ?? null;
      const words = wordCount(row?.intro);
      const warnings: AreaPageOverviewDto['warnings'] = [];
      // Texto propio de la ciudad apagado: la página sale con el texto generado.
      const textOff = p.kind === 'city' && !!row && !row.isPublished;
      if (textOff) warnings.push('not_published');
      if (p.kind === 'city' && p.redirect?.to !== 'home' && !textOff) {
        if (words === 0) warnings.push('no_intro');
        else if (words < AREA_PAGE_CITY_MIN_WORDS) warnings.push('short_intro');
      }
      if (p.kind === 'nearby' && words < AREA_PAGE_MIN_WORDS) warnings.push('short_intro');
      return {
        slug: p.slug,
        name: p.name,
        kind: p.kind,
        facilityNames: p.facilities.map((f) => f.name),
        pageId: row?.id ?? null,
        isPublished: row?.isPublished ?? true,
        redirect: p.redirect,
        soleFacilityName: p.soleFacility?.name ?? null,
        indexable: p.indexable,
        introWords: words,
        warnings,
      };
    });
    // Las guardadas que no salen en la web: apagadas o sin locales.
    const shown = new Set(resolved.map((p) => p.slug));
    for (const r of rows) {
      if (shown.has(r.slug)) continue;
      overview.push({
        slug: r.slug,
        name: r.name,
        kind: 'nearby',
        facilityNames: facilities.filter((f) => r.facilityIds.includes(f.id)).map((f) => f.name),
        pageId: r.id,
        isPublished: r.isPublished,
        redirect: null,
        soleFacilityName: null,
        indexable: false,
        introWords: wordCount(r.intro),
        warnings: [r.isPublished ? 'no_facilities' : 'not_published'],
      });
    }

    return {
      pages: rows.map(toAreaPageDto),
      overview,
      singleFacility: facilities.length === 1,
    };
  }

  async create(
    tenantId: string,
    input: CreateAreaPageInput,
    userId: string | null = null,
  ): Promise<AreaPagesSettingsDto> {
    const slug = areaPageSlug(input);
    if (!slug) {
      throw new BadRequestException({ code: 'invalid_slug', message: 'Nombre no válido' });
    }
    const createdId = await this.prisma.withTenant(async (tx) => {
      const isCity = await this.isCity(tx, tenantId, slug);
      let facilityIds: string[] = [];
      if (!isCity) {
        facilityIds = await this.liveFacilities(tx, tenantId, input.facilityIds);
        const nearby = await this.countNearby(tx, tenantId);
        if (nearby >= MAX_NEARBY_AREA_PAGES) {
          throw new BadRequestException({
            code: 'area_page_limit',
            message: `Como mucho ${MAX_NEARBY_AREA_PAGES} páginas de zonas cercanas.`,
          });
        }
      }
      try {
        const created = await tx.webAreaPage.create({
          data: {
            tenantId,
            slug,
            name: input.name,
            facilityIds,
            nearestNote: isCity ? null : (input.nearestNote ?? null),
            intro: input.intro ?? null,
            nearbyAreas: input.nearbyAreas,
            faqs: input.faqs as Prisma.InputJsonValue,
            seoTitle: input.seoTitle ?? null,
            seoDescription: input.seoDescription ?? null,
            h1: input.h1 || null,
            isPublished: input.isPublished,
          },
        });
        return created.id;
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          throw new ConflictException({
            code: 'area_page_slug_taken',
            message: 'Ya hay una página con esa dirección.',
          });
        }
        throw err;
      }
    }, tenantId);
    await this.audit.write({
      tenantId,
      userId,
      action: 'area_page.created',
      entityType: 'AreaPage',
      entityId: createdId,
      changes: { name: input.name, slug, isPublished: input.isPublished },
    });
    return this.settings(tenantId);
  }

  async update(
    tenantId: string,
    id: string,
    input: UpdateAreaPageInput,
    userId: string | null = null,
  ): Promise<AreaPagesSettingsDto> {
    const { before, after } = await this.prisma.withTenant(async (tx) => {
      const row = await this.findOrThrow(tx, tenantId, id);
      // La dirección solo cambia si se pide (cambiar el nombre no rompe enlaces).
      const slug = input.slug ? areaPageSlug({ name: row.name, slug: input.slug }) : row.slug;
      const isCity = await this.isCity(tx, tenantId, slug);
      const facilityIds =
        input.facilityIds === undefined
          ? undefined
          : isCity
            ? []
            : await this.liveFacilities(tx, tenantId, input.facilityIds);
      try {
        const updated = await tx.webAreaPage.update({
          where: { id },
          data: {
            slug,
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(facilityIds !== undefined ? { facilityIds } : {}),
            ...(input.nearestNote !== undefined ? { nearestNote: input.nearestNote || null } : {}),
            ...(input.intro !== undefined ? { intro: input.intro || null } : {}),
            ...(input.nearbyAreas !== undefined ? { nearbyAreas: input.nearbyAreas } : {}),
            ...(input.faqs !== undefined ? { faqs: input.faqs as Prisma.InputJsonValue } : {}),
            ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle || null } : {}),
            ...(input.seoDescription !== undefined
              ? { seoDescription: input.seoDescription || null }
              : {}),
            ...(input.h1 !== undefined ? { h1: input.h1 || null } : {}),
            ...(input.isPublished !== undefined ? { isPublished: input.isPublished } : {}),
          },
        });
        return { before: row, after: updated };
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          throw new ConflictException({
            code: 'area_page_slug_taken',
            message: 'Ya hay una página con esa dirección.',
          });
        }
        throw err;
      }
    }, tenantId);
    const changes: Record<string, unknown> = {};
    if (before.isPublished !== after.isPublished) changes.isPublished = after.isPublished;
    if (before.slug !== after.slug) changes.slug = { from: before.slug, to: after.slug };
    // Texto, H1 o título de la página: SEO Avanzado lo propone como actuación.
    const seoEdited =
      before.seoTitle !== after.seoTitle || before.seoDescription !== after.seoDescription;
    const contentEdited =
      before.intro !== after.intro ||
      before.h1 !== after.h1 ||
      JSON.stringify(before.faqs) !== JSON.stringify(after.faqs);
    if (Object.keys(changes).length === 0 && (seoEdited || contentEdited)) {
      await this.audit.write({
        tenantId,
        userId,
        action: 'area_page.content_changed',
        entityType: 'AreaPage',
        entityId: id,
        changes: { name: after.name, slug: after.slug, seo: seoEdited, content: contentEdited },
      });
    }
    if (Object.keys(changes).length > 0) {
      await this.audit.write({
        tenantId,
        userId,
        action:
          before.slug !== after.slug
            ? 'area_page.slug_changed'
            : after.isPublished
              ? 'area_page.published'
              : 'area_page.unpublished',
        entityType: 'AreaPage',
        entityId: id,
        changes: { name: after.name, ...changes },
      });
    }
    return this.settings(tenantId);
  }

  async remove(
    tenantId: string,
    id: string,
    userId: string | null = null,
  ): Promise<AreaPagesSettingsDto> {
    const row = await this.prisma.withTenant(async (tx) => {
      const found = await this.findOrThrow(tx, tenantId, id);
      await tx.webAreaPage.delete({ where: { id } });
      // La portada enlaza sus zonas: quitar una cambia la web (lastmod, SEO M11).
      await tx.tenant.update({
        where: { id: tenantId },
        data: { webContentUpdatedAt: new Date() },
      });
      return found;
    }, tenantId);
    await this.audit.write({
      tenantId,
      userId,
      action: 'area_page.deleted',
      entityType: 'AreaPage',
      entityId: id,
      changes: { name: row.name, slug: row.slug },
    });
    return this.settings(tenantId);
  }

  private facilities(tx: Prisma.TransactionClient, tenantId: string) {
    return tx.facility.findMany({
      where: { tenantId, deletedAt: null, isActive: true },
      select: { id: true, name: true, city: true, publicSlug: true },
      orderBy: { name: 'asc' },
    });
  }

  private async isCity(
    tx: Prisma.TransactionClient,
    tenantId: string,
    slug: string,
  ): Promise<boolean> {
    const facilities = await this.facilities(tx, tenantId);
    return facilities.some((f) => f.city && citySlug(f.city) === slug);
  }

  private async countNearby(tx: Prisma.TransactionClient, tenantId: string): Promise<number> {
    const [rows, facilities] = await Promise.all([
      tx.webAreaPage.findMany({ where: { tenantId }, select: { slug: true } }),
      this.facilities(tx, tenantId),
    ]);
    const cities = new Set(facilities.flatMap((f) => (f.city ? [citySlug(f.city)] : [])));
    return rows.filter((r) => !cities.has(r.slug)).length;
  }

  /**
   * Los locales elegidos que siguen existiendo (uno borrado mientras se
   * editaba se quita sin dar error). Al menos uno.
   */
  private async liveFacilities(
    tx: Prisma.TransactionClient,
    tenantId: string,
    ids: string[],
  ): Promise<string[]> {
    const found = ids.length
      ? await tx.facility.findMany({
          where: { tenantId, id: { in: ids }, deletedAt: null },
          select: { id: true },
        })
      : [];
    const live = new Set(found.map((f) => f.id));
    const kept = [...new Set(ids)].filter((id) => live.has(id));
    if (kept.length === 0) {
      throw new BadRequestException({
        code: 'area_page_facilities_required',
        message: 'Elige el local o los locales que se muestran en esta zona.',
      });
    }
    return kept;
  }

  private async findOrThrow(
    tx: Prisma.TransactionClient,
    tenantId: string,
    id: string,
  ): Promise<WebAreaPage> {
    const row = await tx.webAreaPage.findFirst({ where: { id, tenantId } });
    if (!row) {
      throw new NotFoundException({ code: 'area_page_not_found', message: 'No encontrada' });
    }
    return row;
  }
}
