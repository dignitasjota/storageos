import { BadRequestException, Injectable } from '@nestjs/common';
import {
  BLOG_POST_IMPORT_FIELDS,
  CreatePlatformBlogPostSchema,
  ImportColumnMapError,
  matchImportColumns,
  type CreatePlatformBlogPostInput,
  type ImportCommitDto,
  type ImportPreviewDto,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  BLOG_IMPORT_ALIASES,
  blogImportEvaluator,
  type BlogImportField,
  type BlogImportSchema,
} from '../imports/blog-posts-import-rows';
import {
  buildPreview,
  buildTemplateCsv,
  buildTemplateXlsx,
  importAliases,
  parseRaw,
  runCommit,
} from '../imports/import-engine';

import { PlatformBlogService } from './platform-blog.service';

/**
 * Importa entradas al blog de trasteros.pro desde CSV o Excel, con las mismas
 * columnas que el blog de los negocios. Todas entran en borrador y sin portada;
 * una entrada cuya dirección ya existe se salta. La relación de columnas no se
 * guarda (es por negocio y aquí no hay negocio).
 */
@Injectable()
export class PlatformBlogImportService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly blog: PlatformBlogService,
  ) {}

  template(): string {
    return buildTemplateCsv(BLOG_POST_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(
      BLOG_POST_IMPORT_FIELDS,
      'Plantilla de importación: Blog de TrasterOS',
    );
  }

  async preview(csv: string, columnMap?: Record<string, string> | null): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const cols = this.columns(columns, records, columnMap);
    const evaluate = blogImportEvaluator({
      fieldByColumn: cols.fieldByColumn,
      existingSlugs: await this.existingSlugs(),
      schema: CreatePlatformBlogPostSchema as unknown as BlogImportSchema,
      create: () => Promise.reject(new Error('Solo vista previa')),
    });
    return buildPreview(columns, records, evaluate, cols.mapping);
  }

  async commit(csv: string, columnMap?: Record<string, string> | null): Promise<ImportCommitDto> {
    const { columns, records } = parseRaw(csv);
    const cols = this.columns(columns, records, columnMap);
    const evaluate = blogImportEvaluator({
      fieldByColumn: cols.fieldByColumn,
      existingSlugs: await this.existingSlugs(),
      schema: CreatePlatformBlogPostSchema as unknown as BlogImportSchema,
      create: async (input) => {
        const post = await this.blog.create(input as CreatePlatformBlogPostInput);
        return post.id;
      },
    });
    // Las que repiten dirección se saltan siempre.
    return runCommit(records, evaluate, 'skip');
  }

  private columns(
    columns: string[],
    records: Record<string, string>[],
    columnMap?: Record<string, string> | null,
  ) {
    try {
      const resolved = matchImportColumns({
        columns,
        records,
        fields: BLOG_POST_IMPORT_FIELDS,
        aliases: importAliases(BLOG_POST_IMPORT_FIELDS, BLOG_IMPORT_ALIASES),
        columnMap: columnMap ?? null,
        mapSource: 'manual',
      });
      return {
        ...resolved,
        fieldByColumn: resolved.fieldByColumn as Map<string, BlogImportField>,
      };
    } catch (err) {
      if (err instanceof ImportColumnMapError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      throw err;
    }
  }

  private async existingSlugs(): Promise<Set<string>> {
    const rows = await this.admin.platformBlogPost.findMany({ select: { slug: true } });
    return new Set(rows.map((r) => r.slug));
  }
}
