import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  SEO_DEPLOY_CHECK_MAX_SITEMAPS,
  SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS,
  normalizeSeoUrl,
  parseSeoRobotsTxt,
  parseSeoSitemap,
  seoCrawlInSite,
  seoCrawlSiteOf,
  seoDeployCheckPlan,
  seoDeployCheckProblems,
  seoIntentionalIndexing,
  type SeoCrawlSite,
  type SeoDeployCheckDto,
  type SeoDeployCheckPage,
  type SeoDeployCheckResult,
  type SeoDeployCheckSitemap,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { SCHEDULED_TASKS_DISABLED } from '../../../config/scheduled-tasks';
import { WORKERS_ENABLED_IN_API } from '../../../config/workers-enabled';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { JOB_SEO_DEPLOY_CHECK, QUEUE_SEO } from '../../queues/queue-names';
import { SeoAlertsService } from '../reports/seo-alerts.service';
import { seoProjectEligible } from '../reports/seo-eligible';
import { SeoProjectsService, type SeoOwner } from '../seo-projects.service';

import { deployCheckDto } from './seo-crawl-dto';
import { CRAWL_ERROR_TEXT, SeoCrawlFetcher } from './seo-crawl-fetcher';
import { SeoCrawlerService } from './seo-crawler.service';
import { parseSeoHtml, seoRobotsDirectives } from './seo-html';
import { bareHost, seoSiteNoindexReason } from './seo-web-rules';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Espera tras detectar la versión, para que la web nueva termine de arrancar. */
const START_DELAY_MS = process.env.NODE_ENV === 'test' ? 0 : 2 * 60_000;
/** Pausa entre peticiones a la misma web. */
const PAUSE_MS = process.env.NODE_ENV === 'test' ? 0 : 500;
/** Una comprobación «en curso» sin terminar tras esto se da por fallida. */
const STALE_MS = 30 * 60_000;

/**
 * La versión desplegada (el sha con el que se compiló la imagen: `APP_VERSION`,
 * que pone `.github/workflows/images.yml`). Sin ella (desarrollo) no se comprueba.
 */
export function deployedVersion(): string | null {
  const v = (process.env.APP_VERSION ?? '').trim();
  return /^[A-Za-z0-9._-]{4,80}$/.test(v) ? v : null;
}

/**
 * Comprobación de las webs tras cada despliegue (funcionalidad 6 de la
 * segunda revisión del SEO de las webs). Al arrancar el worker con una versión
 * nueva, una sola vez por versión (aunque haya varias réplicas), encola un
 * rastreo corto (portada, precios, contacto, un local y lo primero del mapa
 * del sitio; 20 URL como mucho) del proyecto de la plataforma y de los
 * proyectos de negocios con SEO Avanzado y dominio propio. Si algo deja de ser
 * indexable, da error del servidor o sale del mapa del sitio, la alerta
 * `deploy_check` avisa (`seo.deploy_check`). Solo pide a los dominios del
 * proyecto, con el mismo GET seguro del rastreador. Sin coste de terceros.
 */
@Injectable()
export class SeoDeployCheckService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SeoDeployCheckService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly projects: SeoProjectsService,
    private readonly fetcher: SeoCrawlFetcher,
    private readonly crawler: SeoCrawlerService,
    private readonly alerts: SeoAlertsService,
    @InjectQueue(QUEUE_SEO) private readonly queue: Queue,
  ) {}

  /** Solo en el proceso que atiende las colas (el worker), fuera de las pruebas. */
  async onApplicationBootstrap(): Promise<void> {
    if (!WORKERS_ENABLED_IN_API || SCHEDULED_TASKS_DISABLED || process.env.NODE_ENV === 'test')
      return;
    const version = deployedVersion();
    if (!version) return;
    // Sin esperar al arranque: un fallo aquí no debe parar el worker.
    void this.detect(version).catch((err) =>
      this.logger.warn(`[deploy-check] ${version}: ${(err as Error).message}`),
    );
  }

  /**
   * Una versión nueva: la anota (la primera réplica que llega se la queda) y
   * encola las comprobaciones. Devuelve cuántos proyectos se encolaron (0 si
   * la versión ya se había visto).
   */
  async detect(version: string): Promise<{ isNew: boolean; projects: number }> {
    const inserted = await this.admin.$queryRaw<{ version: string }[]>(Prisma.sql`
      INSERT INTO seo_deploy_versions (version) VALUES (${version})
      ON CONFLICT DO NOTHING RETURNING version`);
    if (inserted.length === 0) return { isNew: false, projects: 0 };
    const ids = await this.eligibleProjects();
    let queued = 0;
    for (const id of ids) {
      if (await this.enqueue(id, version)) queued++;
    }
    await this.admin.seoDeployVersion.update({
      where: { version },
      data: { projects: queued },
    });
    this.logger.log(`[deploy-check] versión ${version}: ${queued} webs para comprobar`);
    return { isNew: true, projects: queued };
  }

  /**
   * Los proyectos vigilados: los de la plataforma y los de negocios con SEO
   * Avanzado cuyo dominio principal es su dominio propio verificado.
   */
  async eligibleProjects(): Promise<string[]> {
    const rows = await this.admin.seoProject.findMany({
      where: { status: 'active', domains: { some: { role: 'primary' } } },
      select: {
        id: true,
        tenantId: true,
        domains: { where: { role: 'primary' }, select: { domain: true } },
      },
    });
    const out: string[] = [];
    for (const p of rows) {
      if (!p.tenantId) {
        out.push(p.id);
        continue;
      }
      if (!(await seoProjectEligible(this.admin, p.tenantId))) continue;
      const tenant = await this.admin.tenant.findUnique({
        where: { id: p.tenantId },
        select: { customDomain: true, customDomainVerifiedAt: true },
      });
      const own = tenant?.customDomainVerifiedAt && tenant.customDomain;
      if (own && p.domains.some((d) => bareHost(d.domain) === bareHost(own))) out.push(p.id);
    }
    return out;
  }

  /** Crea la comprobación de esa versión (si no existe) y la pone en la cola. */
  private async enqueue(projectId: string, version: string): Promise<string | null> {
    const project = await this.admin.seoProject.findUnique({
      where: { id: projectId },
      select: { tenantId: true },
    });
    if (!project) return null;
    const rows = await this.admin.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO seo_deploy_checks (tenant_id, project_id, version)
      VALUES (${project.tenantId}::uuid, ${projectId}::uuid, ${version})
      ON CONFLICT (project_id, version) DO NOTHING
      RETURNING id::text`);
    const id = rows[0]?.id;
    if (!id) return null;
    try {
      await this.queue.add(
        JOB_SEO_DEPLOY_CHECK,
        { checkId: id },
        {
          jobId: `seo-deploy-${id}`,
          ...(START_DELAY_MS > 0 ? { delay: START_DELAY_MS } : {}),
          attempts: 3,
          backoff: { type: 'exponential', delay: 60_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (err) {
      this.logger.warn(`[deploy-check] no se pudo encolar ${id}: ${(err as Error).message}`);
    }
    return id;
  }

  /** «Comprobar ahora» desde el panel (con su propia «versión»: la hora). */
  async checkNow(owner: SeoOwner | undefined, projectId: string): Promise<SeoDeployCheckDto> {
    await this.projects.resolveProject(owner, projectId);
    const version = `manual-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const id = await this.enqueue(projectId, version);
    if (!id)
      throw new NotFoundException({
        code: 'seo_deploy_check_not_created',
        message: 'No se pudo crear la comprobación.',
      });
    const row = await this.admin.seoDeployCheck.findUniqueOrThrow({ where: { id } });
    return deployCheckDto(row);
  }

  async list(owner: SeoOwner | undefined, projectId: string): Promise<SeoDeployCheckDto[]> {
    await this.projects.resolveProject(owner, projectId);
    const rows = await this.admin.seoDeployCheck.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map(deployCheckDto);
  }

  /** Hace la comprobación (desde la cola). Idempotente: solo la que está en cola. */
  async run(checkId: string): Promise<void> {
    const now = new Date();
    const claimed = await this.admin.seoDeployCheck.updateMany({
      where: {
        id: checkId,
        OR: [
          { status: 'queued' },
          // Una que se quedó a medias (el proceso murió) se retoma.
          { status: 'running', startedAt: { lt: new Date(now.getTime() - STALE_MS) } },
        ],
      },
      data: { status: 'running', startedAt: now },
    });
    if (claimed.count === 0) return;
    const check = await this.admin.seoDeployCheck.findUniqueOrThrow({ where: { id: checkId } });
    try {
      const project = await this.admin.seoProject.findUnique({
        where: { id: check.projectId },
        include: { domains: true },
      });
      const primary = project?.domains.find((d) => d.role === 'primary');
      if (!project || !primary) {
        await this.fail(checkId, 'El proyecto ya no tiene dominio principal.');
        return;
      }
      const site = seoCrawlSiteOf(primary.gscProperty, primary.domain);
      const result = await this.inspect(project, site);
      const siteNoindex = await seoSiteNoindexReason(
        this.admin,
        project,
        site.host,
        this.crawler.platformHosts(),
      );
      const previous = await this.admin.seoDeployCheck.findFirst({
        where: { projectId: project.id, status: 'done', id: { not: checkId } },
        orderBy: { finishedAt: 'desc' },
      });
      const problems = seoDeployCheckProblems({
        current: result,
        previous: (previous?.results as SeoDeployCheckResult | null) ?? null,
        siteIndexable: siteNoindex === null,
        siteHosts: [...this.crawler.allowedHosts(project)],
      });
      await this.admin.seoDeployCheck.update({
        where: { id: checkId },
        data: {
          status: 'done',
          finishedAt: new Date(),
          error: null,
          results: result as unknown as Prisma.InputJsonValue,
          problems: problems as unknown as Prisma.InputJsonValue,
        },
      });
      // La alerta (y su aviso) sale de la última comprobación terminada.
      try {
        await this.alerts.evaluate(project.id);
      } catch (err) {
        this.logger.warn(`[deploy-check] alertas de ${project.id}: ${(err as Error).message}`);
      }
    } catch (err) {
      await this.fail(checkId, (err as Error).message.slice(0, 500));
      throw err;
    }
  }

  private async fail(checkId: string, error: string): Promise<void> {
    await this.admin.seoDeployCheck.update({
      where: { id: checkId },
      data: { status: 'failed', error, finishedAt: new Date() },
    });
  }

  /** Pide el mapa del sitio y las páginas del plan, y las describe. */
  private async inspect(
    project: { id: string; tenantId: string | null; domains: { domain: string }[] },
    site: SeoCrawlSite,
  ): Promise<SeoDeployCheckResult> {
    const hosts = this.crawler.allowedHosts(project);
    const allowHost = (h: string) => hosts.has(h);
    const sitemap = await this.readSitemap(site, allowHost);
    const sitemapKeys = new Set(sitemap.keys);
    let facilityPaths: string[] = [];
    if (project.tenantId) {
      const facility = await this.admin.facility.findFirst({
        where: {
          tenantId: project.tenantId,
          deletedAt: null,
          isActive: true,
          publicSlug: { not: null },
        },
        orderBy: { createdAt: 'asc' },
        select: { publicSlug: true },
      });
      if (facility?.publicSlug) facilityPaths = [`/${facility.publicSlug}`];
    }
    const plan = seoDeployCheckPlan({
      startUrl: site.startUrl,
      scope: project.tenantId ? 'tenant' : 'platform',
      facilityPaths,
      sitemapUrls: sitemap.urls,
    });
    const pages: SeoDeployCheckPage[] = [];
    for (const item of plan) {
      if (pages.length > 0 && PAUSE_MS > 0) await sleep(PAUSE_MS);
      const res = await this.fetcher.fetch(item.url, { allowHost });
      const key = normalizeSeoUrl(item.url);
      // Una variante de la misma página (barra final, www) que redirige a ella es ella.
      const same =
        res.chain.length > 0 && res.finalStatus !== null && normalizeSeoUrl(res.finalUrl) === key;
      const status = same ? res.finalStatus : res.status;
      const ct = res.contentType;
      const isHtml = !!ct && /text\/html|application\/xhtml\+xml/i.test(ct) && !!res.body;
      const parsed =
        isHtml && status !== null && status >= 200 && status < 300
          ? parseSeoHtml(res.body!, res.finalUrl)
          : null;
      const robots = seoRobotsDirectives(parsed?.robots ?? '', res.headers['x-robots-tag']);
      const canonical = parsed?.canonical ?? null;
      pages.push({
        url: item.url,
        role: item.role,
        status,
        finalUrl: status !== null && status >= 300 && status < 400 ? res.finalUrl : null,
        error: res.error ? (CRAWL_ERROR_TEXT[res.error] ?? res.error) : null,
        noindex: robots.noindex,
        canonical,
        inSitemap: sitemapKeys.has(key),
        intended: seoIntentionalIndexing(item.url, canonical).noindex,
      });
    }
    return {
      pages,
      sitemap: {
        found: sitemap.found,
        complete: sitemap.complete,
        keys: sitemap.keys,
        total: sitemap.total,
        error: sitemap.error,
      },
    };
  }

  /** El mapa del sitio (el de robots.txt o `/sitemap.xml`), con tope de ficheros. */
  private async readSitemap(
    site: SeoCrawlSite,
    allowHost: (h: string) => boolean,
  ): Promise<SeoDeployCheckSitemap & { urls: string[] }> {
    const origin = site.startUrl.replace(/^(https?:\/\/[^/]+).*$/i, '$1');
    const robots = await this.fetcher.fetch(`${origin}/robots.txt`, {
      allowHost,
      accept: 'text/plain,*/*;q=0.5',
      readBody: () => true,
    });
    const declared =
      robots.finalStatus !== null && robots.finalStatus < 300 && robots.body
        ? parseSeoRobotsTxt(robots.body).sitemaps
        : [];
    const queue =
      declared.length > 0
        ? declared.slice(0, SEO_DEPLOY_CHECK_MAX_SITEMAPS)
        : [`${origin}/sitemap.xml`];
    const urls: string[] = [];
    const keys = new Set<string>();
    let found = false;
    let complete = true;
    let error: string | null = null;
    let total = 0;
    for (let i = 0; i < queue.length; i++) {
      if (i >= SEO_DEPLOY_CHECK_MAX_SITEMAPS) {
        complete = false;
        break;
      }
      const u = queue[i]!;
      const res = await this.fetcher.fetch(u, {
        allowHost,
        accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5',
        readBody: () => true,
      });
      if (
        res.error ||
        res.finalStatus === null ||
        res.finalStatus >= 400 ||
        !res.body ||
        !/<(urlset|sitemapindex)[\s>]/i.test(res.body)
      ) {
        complete = false;
        error ??= res.error
          ? (CRAWL_ERROR_TEXT[res.error] ?? res.error)
          : `${u} responde ${res.finalStatus ?? 'sin código'}`;
        continue;
      }
      found = true;
      const parsed = parseSeoSitemap(res.body);
      if (parsed.index) {
        for (const x of parsed.urls) {
          if (queue.length >= SEO_DEPLOY_CHECK_MAX_SITEMAPS * 4) {
            complete = false;
            break;
          }
          queue.push(x);
        }
        continue;
      }
      for (const x of parsed.urls) {
        if (!seoCrawlInSite(x, site)) continue;
        total++;
        if (keys.size >= SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS) continue;
        const k = normalizeSeoUrl(x);
        if (keys.has(k)) continue;
        keys.add(k);
        urls.push(x);
      }
    }
    return { found, complete: found && complete, keys: [...keys], total, error, urls };
  }
}
