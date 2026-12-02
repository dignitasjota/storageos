import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PROMO_PREFIX,
  SEO_WEBS_PLAN_SAAS_HOSTS,
  SEO_WEBS_PLAN_TENANT_HOSTS,
  SEO_WEBS_PLAN_TENANT_SLUGS,
  areaPagePath,
  seoWebsPlanProposals,
  type SeoAnnotationProposalDto,
  type SeoAnnotationProposalsDto,
  type SeoSiteChangeDto,
} from '@storageos/shared';

import { isUniqueViolation } from '../../../common/prisma-errors';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { SeoSiteChangesService } from '../plan/seo-site-changes.service';
import { SeoProjectsService, type SeoActor, type SeoOwner } from '../seo-projects.service';

import type { Env } from '../../../config/env.schema';

/** Días hacia atrás del registro de actividad que se miran. */
const LOOKBACK_DAYS = 60;
const MAX_PROPOSALS = 50;

interface AuditRow {
  id: string;
  action: string;
  occurredAt: Date;
  entityId: string | null;
  changes: unknown;
}

/** Día y hora de España de un instante. */
export function madridParts(at: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Lo que se sabe hoy de la página de un registro (por su `entityId`). */
export interface AuditEntityState {
  /** Dirección pública de hoy (`/blog/x`, `/trasteros-en-x`, `/x`). */
  path: string | null;
  published: boolean;
}

/** Ruta de una página de zona (`/trasteros-en-mislata`): la que sirve la web. */
const zonePath = (slug: string) => `/${areaPagePath(slug)}`;

/** Qué páginas cambian con el título o la descripción de la web (SEO de la web). */
function webSeoUrls(fields: unknown): string[] {
  if (!Array.isArray(fields)) return ['/'];
  const urls = new Set<string>();
  for (const f of fields) {
    if (typeof f !== 'string') continue;
    if (f.startsWith('prices')) urls.add('/precios');
    else if (f.startsWith('contact')) urls.add('/contacto');
    else urls.add('/');
  }
  return urls.size ? [...urls] : ['/'];
}

/**
 * Una entrada del registro de actividad como actuación propuesta (o null si no
 * toca el SEO). Pura: la prueban los tests. `entity` es lo que se sabe hoy de
 * la página (dirección y si está publicada), para los registros que no traen
 * la dirección (publicar desde «editar») y para no proponer borradores.
 */
export function proposalFromAudit(
  row: AuditRow,
  entity: AuditEntityState | null = null,
): SeoAnnotationProposalDto | null {
  const c = obj(row.changes);
  const when = madridParts(row.occurredAt);
  const base = { sourceRef: row.id, changeDate: when.date, changeTime: when.time };
  switch (row.action) {
    case 'tenant.web_settings.changed': {
      const seo = 'webSeo' in c;
      const h1 = 'webHeadline' in c;
      const content = h1 || 'webAbout' in c || 'webContent' in c;
      const template = 'webTemplate' in c;
      if (!seo && !content && !template) return null;
      return {
        ...base,
        type: seo ? 'title_meta' : 'content',
        title: seo
          ? 'Cambio del título o la descripción de la web'
          : template
            ? 'Cambio de la plantilla de la web'
            : h1
              ? 'Cambio del H1 de la portada'
              : 'Cambio de los textos de la web',
        description: seo
          ? 'Editado desde Configuración → Web (SEO de la web).'
          : 'Editado desde Configuración → Web.',
        // `/precios` y `/contacto` tienen su propio título desde #1050.
        urls: seo ? webSeoUrls(c.webSeoFields) : ['/'],
        origin: 'Registro de actividad: ajustes de la web',
      };
    }
    case 'blog_post.created':
    case 'blog_post.published': {
      if (row.action === 'blog_post.created' && c.isPublished !== true) return null;
      const slug = text(c.slug) ?? text(obj(c.seo).slug);
      const title = text(c.title) ?? 'Entrada del blog';
      const url = slug ? `/blog/${slug}` : entity?.path;
      return {
        ...base,
        type: 'new_page',
        title: `Entrada publicada: ${title}`,
        description: 'Publicada en el blog.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: blog',
      };
    }
    case 'blog_post.seo_changed': {
      // Un borrador no está en Google: cambiar su título no se mide.
      if (entity && !entity.published) return null;
      const slug = text(obj(c.seo).slug);
      const url = slug ? `/blog/${slug}` : entity?.path;
      return {
        ...base,
        type: 'title_meta',
        title: `Título o descripción de la entrada: ${text(c.title) ?? 'del blog'}`,
        description: 'Editado el título o la descripción para Google de una entrada del blog.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: blog',
      };
    }
    case 'blog_post.slug_changed': {
      const slug = obj(c.slug);
      const to = text(slug.to);
      const from = text(slug.from);
      return {
        ...base,
        type: 'redirect',
        title: `Cambio de dirección de la entrada: ${text(c.title) ?? 'del blog'}`,
        description: from && to ? `De /blog/${from} a /blog/${to}.` : null,
        urls: [from, to].filter((x): x is string => !!x).map((x) => `/blog/${x}`),
        origin: 'Registro de actividad: blog',
      };
    }
    case 'blog_post.unpublished':
    case 'blog_post.deleted': {
      const slug = text(c.slug) ?? text(obj(c.seo).slug);
      const url = slug ? `/blog/${slug}` : entity?.path;
      return {
        ...base,
        type: 'other',
        title: `Entrada retirada del blog: ${text(c.title) ?? 'entrada'}`,
        description:
          row.action === 'blog_post.deleted' ? 'Entrada borrada.' : 'Entrada despublicada.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: blog',
      };
    }
    case 'area_page.created':
    case 'area_page.published': {
      if (row.action === 'area_page.created' && c.isPublished !== true) return null;
      const slug = text(c.slug);
      const url = slug ? zonePath(slug) : entity?.path;
      return {
        ...base,
        type: 'new_page',
        title: `Página de zona publicada: ${text(c.name) ?? 'zona'}`,
        description: 'Publicada una página de zona.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: páginas de zona',
      };
    }
    case 'area_page.content_changed': {
      if (entity && !entity.published) return null;
      const slug = text(c.slug);
      const url = slug ? zonePath(slug) : entity?.path;
      const seoOnly = c.seo === true && c.content !== true;
      return {
        ...base,
        type: seoOnly ? 'title_meta' : 'content',
        title: `${seoOnly ? 'Título o descripción' : 'Texto'} de la página de zona: ${text(c.name) ?? 'zona'}`,
        description: 'Editada una página de zona.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: páginas de zona',
      };
    }
    case 'area_page.slug_changed': {
      const slug = obj(c.slug);
      const from = text(slug.from);
      const to = text(slug.to);
      // Las zonas no guardan la dirección antigua: deja de existir (no redirige).
      return {
        ...base,
        type: 'other',
        title: `Cambio de dirección de la página de zona: ${text(c.name) ?? 'zona'}`,
        description:
          from && to
            ? `De ${zonePath(from)} a ${zonePath(to)}. La dirección antigua deja de existir (no redirige).`
            : null,
        urls: [from, to].filter((x): x is string => !!x).map(zonePath),
        origin: 'Registro de actividad: páginas de zona',
      };
    }
    case 'area_page.unpublished':
    case 'area_page.deleted': {
      const slug = text(c.slug);
      const url = slug ? zonePath(slug) : entity?.path;
      return {
        ...base,
        type: 'other',
        title: `Página de zona retirada: ${text(c.name) ?? 'zona'}`,
        description:
          row.action === 'area_page.deleted'
            ? 'Página de zona borrada.'
            : 'Página de zona despublicada.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: páginas de zona',
      };
    }
    case 'facility.updated': {
      // Solo el cambio de dirección del local se sabe que es un cambio (los
      // demás campos se guardan enteros aunque no cambien). La antigua redirige.
      const slug = text(c.publicSlug);
      if (!slug) return null;
      return {
        ...base,
        type: 'redirect',
        title: `Cambio de dirección de la ficha del local: ${text(c.name) ?? slug}`,
        description: `La ficha pasa a /${slug}; la dirección antigua redirige a la nueva.`,
        urls: [`/${slug}`],
        origin: 'Registro de actividad: locales',
      };
    }
    case 'admin.tenant.web_indexing_changed': {
      return {
        ...base,
        type: 'noindex',
        title: `Cambio de la indexación de la web: ${text(c.from) ?? '—'} → ${text(c.to) ?? '—'}`,
        description: 'Cambiado por TrasterOS desde el panel de administración.',
        urls: [],
        origin: 'Registro de actividad: indexación de la web',
      };
    }
    case 'admin.tenant.city_page_single_facility_changed': {
      return {
        ...base,
        type: 'redirect',
        title:
          c.to === true
            ? 'La página de la ciudad sustituye a la ficha del único local'
            : 'La ficha del único local vuelve a ser su propia página',
        description: 'Cambiado por TrasterOS desde el panel de administración.',
        urls: [],
        origin: 'Registro de actividad: indexación de la web',
      };
    }
    case 'admin.tenant.custom_domain_verified': {
      const domain = text(c.customDomain);
      return {
        ...base,
        type: 'redirect',
        title: `Dominio propio activado${domain ? `: ${domain}` : ''}`,
        description:
          'La web pasa a servirse en el dominio propio; las direcciones de la plataforma redirigen a él (D4).',
        urls: ['/'],
        origin: 'Registro de actividad: dominio propio',
      };
    }
    case 'admin.tenant.custom_domain_revoked':
    case 'tenant.custom_domain_released': {
      const domain = text(c.customDomain);
      return {
        ...base,
        type: 'other',
        title: `Dominio propio quitado${domain ? `: ${domain}` : ''}`,
        description:
          'La web deja de servirse en el dominio propio: sin él no sale en Google (el subdominio no se indexa).',
        urls: ['/'],
        origin: 'Registro de actividad: dominio propio',
      };
    }
    case 'promo_landing.created':
    case 'promo_landing.published': {
      if (row.action === 'promo_landing.created' && c.isActive !== true) return null;
      const slug = text(c.slug);
      const url = slug ? `/${PROMO_PREFIX}/${slug}` : entity?.path;
      return {
        ...base,
        type: 'new_page',
        title: `Landing de promoción activada: ${text(c.name) ?? 'landing'}`,
        description: 'Activada una landing de promoción.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: landings de promoción',
      };
    }
    case 'promo_landing.unpublished':
    case 'promo_landing.deleted': {
      const slug = text(c.slug);
      const url = slug ? `/${PROMO_PREFIX}/${slug}` : entity?.path;
      return {
        ...base,
        type: 'other',
        title: `Landing de promoción retirada: ${text(c.name) ?? 'landing'}`,
        description:
          row.action === 'promo_landing.deleted' ? 'Landing borrada.' : 'Landing apagada.',
        urls: url ? [url] : [],
        origin: 'Registro de actividad: landings de promoción',
      };
    }
    case 'promo_landing.slug_changed': {
      const slug = obj(c.slug);
      const from = text(slug.from);
      const to = text(slug.to);
      return {
        ...base,
        type: 'redirect',
        title: `Cambio de dirección de la landing: ${text(c.name) ?? 'landing'}`,
        description:
          from && to
            ? `De /${PROMO_PREFIX}/${from} a /${PROMO_PREFIX}/${to}; la antigua redirige a la nueva.`
            : null,
        urls: [from, to].filter((x): x is string => !!x).map((x) => `/${PROMO_PREFIX}/${x}`),
        origin: 'Registro de actividad: landings de promoción',
      };
    }
    default:
      return null;
  }
}

export const AUDIT_ACTIONS_FOR_SEO = [
  'tenant.web_settings.changed',
  'blog_post.created',
  'blog_post.published',
  'blog_post.seo_changed',
  'blog_post.slug_changed',
  'blog_post.unpublished',
  'blog_post.deleted',
  'area_page.created',
  'area_page.published',
  'area_page.content_changed',
  'area_page.slug_changed',
  'area_page.unpublished',
  'area_page.deleted',
  'facility.updated',
  'admin.tenant.web_indexing_changed',
  'admin.tenant.city_page_single_facility_changed',
  'admin.tenant.custom_domain_verified',
  'admin.tenant.custom_domain_revoked',
  'tenant.custom_domain_released',
  'promo_landing.created',
  'promo_landing.published',
  'promo_landing.unpublished',
  'promo_landing.deleted',
  'promo_landing.slug_changed',
];

/** Host sin `www.` ni puerto. */
const hostOf = (urlOrHost: string): string => {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(urlOrHost.trim());
  return (m?.[1] ?? urlOrHost)
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/:\d+$/, '');
};

/**
 * Qué parte de la carga inicial del plan de SEO de las webs le toca a un
 * proyecto: `saas` si es el de trasteros.pro (de la plataforma), `tenant` si es
 * el de GUÁRDALO (por su negocio o por su dominio), null si ninguna.
 */
export function websPlanScopeOf(
  project: { tenantId: string | null; tenantSlug: string | null; primaryDomain: string | null },
  platformHosts: readonly string[],
): 'saas' | 'tenant' | null {
  const host = project.primaryDomain ? hostOf(project.primaryDomain) : '';
  if (
    (project.tenantSlug && SEO_WEBS_PLAN_TENANT_SLUGS.includes(project.tenantSlug)) ||
    (host && SEO_WEBS_PLAN_TENANT_HOSTS.includes(host))
  ) {
    return 'tenant';
  }
  const saas = new Set([...platformHosts, ...SEO_WEBS_PLAN_SAAS_HOSTS].map(hostOf).filter(Boolean));
  if (!project.tenantId && host && saas.has(host)) return 'saas';
  return null;
}

/**
 * Anotaciones automáticas (mejora 6): lo que el negocio cambia en su web (SEO
 * de la web, blog, páginas de zona) queda en el registro de actividad; aquí se
 * propone como actuación ya rellenada. Nunca se crea nada sin que alguien la
 * confirme, y lo descartado no vuelve a proponerse.
 */
@Injectable()
export class SeoAnnotationsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly projects: SeoProjectsService,
    private readonly changes: SeoSiteChangesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Qué parte de la carga inicial del plan de SEO de las webs le toca al proyecto. */
  private async websPlanScope(project: {
    tenantId: string | null;
    domains: { domain: string; role: string }[];
  }): Promise<'saas' | 'tenant' | null> {
    const tenant = project.tenantId
      ? await this.admin.tenant.findUnique({
          where: { id: project.tenantId },
          select: { slug: true },
        })
      : null;
    const primary = project.domains.find((d) => d.role === 'primary')?.domain ?? null;
    return websPlanScopeOf(
      { tenantId: project.tenantId, tenantSlug: tenant?.slug ?? null, primaryDomain: primary },
      [this.config.get('WEB_BASE_URL', { infer: true }) ?? ''],
    );
  }

  async proposals(
    owner: SeoOwner | undefined,
    projectId: string,
  ): Promise<SeoAnnotationProposalsDto> {
    const project = await this.projects.resolveProject(owner, projectId);
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
    const [rows, done, dismissed, scope] = await Promise.all([
      // El registro de actividad es de los negocios: el proyecto de la plataforma no tiene.
      project.tenantId
        ? this.admin.auditLog.findMany({
            where: {
              tenantId: project.tenantId,
              action: { in: AUDIT_ACTIONS_FOR_SEO },
              occurredAt: { gte: since },
            },
            orderBy: { occurredAt: 'desc' },
            take: 300,
            select: { id: true, action: true, occurredAt: true, entityId: true, changes: true },
          })
        : Promise.resolve([] as AuditRow[]),
      this.admin.seoSiteChange.findMany({
        where: { projectId, sourceRef: { not: null } },
        select: { sourceRef: true },
      }),
      this.admin.seoAnnotationDismissal.findMany({
        where: { projectId },
        select: { sourceRef: true },
      }),
      this.websPlanScope(project),
    ]);
    const skip = new Set([...done, ...dismissed].map((d) => d.sourceRef ?? ''));
    const entities = project.tenantId
      ? await this.entityStates(project.tenantId, rows)
      : new Map<string, AuditEntityState>();
    const items: SeoAnnotationProposalDto[] = [];
    for (const row of rows) {
      if (skip.has(row.id)) continue;
      const p = proposalFromAudit(row, row.entityId ? (entities.get(row.entityId) ?? null) : null);
      if (p) items.push(p);
      if (items.length >= MAX_PROPOSALS) break;
    }
    // Carga inicial: las PR del plan de SEO de las webs (trasteros.pro y GUÁRDALO).
    if (scope) items.push(...seoWebsPlanProposals(scope, skip));
    items.sort((a, b) =>
      `${b.changeDate} ${b.changeTime ?? ''}`.localeCompare(
        `${a.changeDate} ${a.changeTime ?? ''}`,
      ),
    );
    return { projectId, items };
  }

  /** Dirección de hoy y si está publicada, de las entradas y zonas del registro. */
  private async entityStates(
    tenantId: string,
    rows: AuditRow[],
  ): Promise<Map<string, AuditEntityState>> {
    const ids = (prefix: string) => [
      ...new Set(
        rows
          .filter((r) => r.action.startsWith(prefix) && r.entityId)
          .map((r) => r.entityId as string),
      ),
    ];
    const [posts, zones] = await Promise.all([
      ids('blog_post.').length
        ? this.admin.blogPost.findMany({
            where: { tenantId, id: { in: ids('blog_post.') } },
            select: { id: true, slug: true, isPublished: true },
          })
        : [],
      ids('area_page.').length
        ? this.admin.webAreaPage.findMany({
            where: { tenantId, id: { in: ids('area_page.') } },
            select: { id: true, slug: true, isPublished: true },
          })
        : [],
    ]);
    const out = new Map<string, AuditEntityState>();
    for (const p of posts) out.set(p.id, { path: `/blog/${p.slug}`, published: p.isPublished });
    for (const z of zones) out.set(z.id, { path: zonePath(z.slug), published: z.isPublished });
    return out;
  }

  /** Confirma una propuesta: crea la actuación con lo propuesto (se puede editar después). */
  async confirm(
    owner: SeoOwner,
    projectId: string,
    sourceRef: string,
    actor: SeoActor,
  ): Promise<SeoSiteChangeDto> {
    const { items } = await this.proposals(owner, projectId);
    const p = items.find((i) => i.sourceRef === sourceRef);
    if (!p) {
      throw new NotFoundException({
        code: 'seo_annotation_not_found',
        message: 'Esa propuesta ya no está (la confirmaron, la descartaron o es muy antigua).',
      });
    }
    const created = await this.changes.create(
      owner,
      projectId,
      {
        date: p.changeDate,
        time: p.changeTime,
        type: p.type as 'title_meta',
        title: p.title,
        description: p.description,
        urls: p.urls,
        keywords: [],
        notes: `${p.origin}.`,
      },
      actor,
    );
    try {
      await this.admin.seoSiteChange.update({
        where: { id: created.id },
        data: { source: 'auto', sourceRef },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        await this.admin.seoSiteChange.delete({ where: { id: created.id } });
        throw new ConflictException({
          code: 'seo_annotation_exists',
          message: 'Esa propuesta ya se confirmó.',
        });
      }
      throw err;
    }
    return created;
  }

  /**
   * Confirma varias propuestas de una vez (p. ej. toda la carga inicial del
   * plan). Cada una por su lado: las que ya no están se saltan.
   */
  async confirmMany(
    owner: SeoOwner,
    projectId: string,
    sourceRefs: string[],
    actor: SeoActor,
  ): Promise<{ confirmed: number; skipped: number }> {
    let confirmed = 0;
    let skipped = 0;
    for (const ref of [...new Set(sourceRefs)]) {
      try {
        await this.confirm(owner, projectId, ref, actor);
        confirmed++;
      } catch (err) {
        if (err instanceof NotFoundException || err instanceof ConflictException) skipped++;
        else throw err;
      }
    }
    return { confirmed, skipped };
  }

  async dismiss(owner: SeoOwner, projectId: string, sourceRefs: string[]): Promise<void> {
    const project = await this.projects.resolveProject(owner, projectId);
    await this.admin.seoAnnotationDismissal.createMany({
      data: [...new Set(sourceRefs)].map((sourceRef) => ({
        tenantId: project.tenantId,
        projectId,
        sourceRef,
      })),
      skipDuplicates: true,
    });
  }
}
