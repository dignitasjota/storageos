import { Injectable } from '@nestjs/common';
import {
  BLOG_POST_IMPORT_FIELDS,
  CreateBlogPostSchema,
  type CreateBlogPostInput,
  type ImportCommitDto,
  type ImportPreviewDto,
} from '@storageos/shared';

import { BlogService } from '../blog/blog.service';
import { PrismaService } from '../database/prisma.service';

import {
  BLOG_IMPORT_ALIASES,
  blogImportEvaluator,
  type BlogImportSchema,
} from './blog-posts-import-rows';
import { ImportColumnMappingsService } from './import-column-mappings.service';
import {
  buildPreview,
  buildTemplateCsv,
  buildTemplateXlsx,
  parseRaw,
  runCommit,
} from './import-engine';

/** Importador (para la relación de columnas guardada). */
const IMPORTER = 'blog-posts';

/**
 * Importa entradas al blog de un negocio (Web Premium) desde CSV o Excel. Todas
 * entran en borrador y sin portada (la foto se sube después en el editor); una
 * entrada cuya dirección ya existe se salta.
 */
@Injectable()
export class BlogPostsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mappings: ImportColumnMappingsService,
    private readonly blog: BlogService,
  ) {}

  template(): string {
    return buildTemplateCsv(BLOG_POST_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(
      BLOG_POST_IMPORT_FIELDS,
      'Plantilla de importación: Entradas del blog',
    );
  }

  async preview(
    tenantId: string,
    csv: string,
    columnMap?: Record<string, string> | null,
  ): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const cols = await this.columns(tenantId, columns, records, columnMap);
    const evaluate = blogImportEvaluator({
      fieldByColumn: cols.fieldByColumn,
      existingSlugs: await this.existingSlugs(tenantId),
      schema: CreateBlogPostSchema as unknown as BlogImportSchema,
      create: () => Promise.reject(new Error('Solo vista previa')),
    });
    return buildPreview(columns, records, evaluate, cols.mapping);
  }

  async commit(args: {
    tenantId: string;
    userId: string;
    csv: string;
    columnMap?: Record<string, string> | null;
  }): Promise<ImportCommitDto> {
    const { columns, records } = parseRaw(args.csv);
    const cols = await this.columns(args.tenantId, columns, records, args.columnMap);
    const evaluate = blogImportEvaluator({
      fieldByColumn: cols.fieldByColumn,
      existingSlugs: await this.existingSlugs(args.tenantId),
      schema: CreateBlogPostSchema as unknown as BlogImportSchema,
      create: async (input) => {
        const post = await this.blog.create(
          args.tenantId,
          input as CreateBlogPostInput,
          args.userId,
        );
        return post.id;
      },
    });
    // Las que repiten dirección se saltan siempre.
    const result = await runCommit(records, evaluate, 'skip');
    await this.mappings
      .remember({
        tenantId: args.tenantId,
        importer: IMPORTER,
        columns,
        mapping: cols.mapping,
        userId: args.userId,
      })
      .catch(() => undefined);
    return result;
  }

  private columns(
    tenantId: string,
    columns: string[],
    records: Record<string, string>[],
    columnMap?: Record<string, string> | null,
  ) {
    return this.mappings.resolve({
      tenantId,
      importer: IMPORTER,
      columns,
      records,
      fields: BLOG_POST_IMPORT_FIELDS,
      aliases: BLOG_IMPORT_ALIASES,
      columnMap: columnMap ?? null,
    });
  }

  private async existingSlugs(tenantId: string): Promise<Set<string>> {
    const rows = await this.prisma.withTenant(
      (tx) => tx.blogPost.findMany({ select: { slug: true } }),
      tenantId,
    );
    return new Set(rows.map((r) => r.slug));
  }
}
