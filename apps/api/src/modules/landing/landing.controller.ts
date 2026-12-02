import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  isTenantLegalDoc,
  PromoLeadSchema,
  BlogLeadSchema,
  PromoVisitSchema,
  PublicContactSchema,
  type PublicLegalDocDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { LandingService } from './landing.service';
import { WebLegalService } from './web-legal.service';

import type { RequestMeta } from '../auth/auth.service';
import type {
  ExternalSiteDto,
  LeadDto,
  PublicBlogListDto,
  PublicBlogPostDto,
  PublicFacilityLandingDto,
  PublicLandingDto,
  PublicPromoPageDto,
  PublicSitemapDto,
  PublicTenantBrandDto,
  ResolveDomainDto,
  ResolveSubdomainDto,
} from '@storageos/shared';
import type { Request, Response } from 'express';

class PublicContactDto extends createZodDto(PublicContactSchema) {}
class PromoVisitDto extends createZodDto(PromoVisitSchema) {}
class PromoLeadDto extends createZodDto(PromoLeadSchema) {}
class BlogLeadDto extends createZodDto(BlogLeadSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

/**
 * Express enruta SIN distinguir mayúsculas: `/s/<slug>/Blog` cae en la ruta
 * `:slug/blog` (declarada antes que la de la ficha) y el listado del blog
 * respondía a una dirección que no existe. Un segmento literal que no
 * coincide exacto da 404 limpio, igual que cualquier dirección desconocida.
 * `fromEnd` = 0 para el último segmento, 1 para el penúltimo.
 */
function assertLiteralSegment(req: Request, literal: string, fromEnd: number): void {
  const parts = req.path.split('/').filter(Boolean);
  if (parts[parts.length - 1 - fromEnd] !== literal) {
    throw new NotFoundException({ code: 'not_found', message: 'No encontrado' });
  }
}

/**
 * Endpoint público de la landing por tenant (`/s/[slug]`). Sin auth ni
 * versión (`VERSION_NEUTRAL`) para una URL estable; throttle por IP.
 */
@Public()
@Controller({ path: 'public/landing', version: VERSION_NEUTRAL })
export class LandingController {
  constructor(
    private readonly landing: LandingService,
    private readonly legal: WebLegalService,
  ) {}

  // `sitemap` y `resolve-domain` se declaran antes que `:slug` para que el
  // param no los capture.
  // `?slug=`: solo ese negocio (el `sitemap.xml` y el `robots.txt` de su dominio propio).
  @Get('sitemap')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  sitemap(@Query('slug') slug?: string): Promise<PublicSitemapDto> {
    return this.landing.sitemap(slug || undefined);
  }

  /** Resolución dominio propio → tenant, que consume el middleware del web. */
  @Get('resolve-domain')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  resolveDomain(@Query('host') host: string): Promise<ResolveDomainDto> {
    return this.landing.resolveDomain(host ?? '');
  }

  /**
   * Subdominio `<slug>.<plataforma>` (SEO web D4): consume el middleware del web
   * para decidir entre redirigir al dominio propio, servir la web o dar 404.
   */
  @Get('resolve-subdomain')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  resolveSubdomain(@Query('slug') slug: string): Promise<ResolveSubdomainDto> {
    return this.landing.resolveSubdomain(slug ?? '');
  }

  /** Marca del operador por slug (login del inquilino white-label). */
  @Get('brand/:slug')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  brand(@Param('slug') slug: string): Promise<PublicTenantBrandDto> {
    return this.landing.getBrand(slug);
  }

  /** Logo subido del tenant (solo el subido), para el icono de su app. */
  @Get('brand/:slug/logo')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async brandLogo(@Param('slug') slug: string, @Res() res: Response): Promise<void> {
    const { bytes, mimeType } = await this.landing.getUploadedLogo(slug);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(bytes);
  }

  @Get(':slug')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async get(@Param('slug') slug: string): Promise<PublicLandingDto> {
    await this.landing.assertWebPublished(slug);
    return this.landing.getBySlug(slug);
  }

  /** Formulario de contacto de la web pública → crea un lead (source `web`). */
  @Post(':slug/contact')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  contact(
    @Param('slug') slug: string,
    @Body() body: PublicContactDto,
    @Req() req: Request,
  ): Promise<LeadDto> {
    return this.landing.submitContact(slug, body, extractMeta(req));
  }

  /**
   * URL base de la web externa del tenant (proxy inverso). Ligero, alto
   * volumen (una llamada por asset de la web del tenant) — declarado antes de
   * `:slug/:facilitySlug` para que ese param dinámico no lo capture.
   */
  @Get(':slug/external-site')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  externalSite(@Param('slug') slug: string): Promise<ExternalSiteDto> {
    return this.landing.getExternalSite(slug);
  }

  /**
   * Blog del tenant (feature `web_premium`), ligero (lista sin el contenido
   * completo) — declarado antes de `:slug/:facilitySlug` para que ese param
   * dinámico no capture el segmento literal `blog`.
   */
  @Get(':slug/blog')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  blogList(@Req() req: Request, @Param('slug') slug: string): Promise<PublicBlogListDto> {
    assertLiteralSegment(req, 'blog', 0);
    return this.landing.listBlogPosts(slug);
  }

  @Get(':slug/blog/:postSlug')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  blogPost(
    @Req() req: Request,
    @Param('slug') slug: string,
    @Param('postSlug') postSlug: string,
  ): Promise<PublicBlogPostDto> {
    assertLiteralSegment(req, 'blog', 1);
    return this.landing.getBlogPost(slug, postSlug);
  }

  /** Aviso legal, privacidad o cookies de la web del tenant. */
  @Get(':slug/legal/:doc')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  legalDoc(@Param('slug') slug: string, @Param('doc') doc: string): Promise<PublicLegalDocDto> {
    if (!isTenantLegalDoc(doc)) {
      throw new NotFoundException({ code: 'legal_doc_not_found', message: 'No encontrado' });
    }
    return this.legal.getPublicDoc(slug, doc);
  }

  /** Landing de promoción en vigor (`/promo/<slug>`); 404 si no existe, está apagada o caducó. */
  @Get(':slug/promo/:promoSlug')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async promo(
    @Param('slug') slug: string,
    @Param('promoSlug') promoSlug: string,
    @Query('preview') preview?: string,
    @Query('via') via?: string,
  ): Promise<PublicPromoPageDto> {
    if (!preview) await this.landing.assertWebPublished(slug);
    return this.landing.getPromo(slug, promoSlug, preview || undefined, via === 'short');
  }

  /** Formulario de la landing → contacto con origen `landing` y su campaña. */
  @Post(':slug/promo/:promoSlug/lead')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  promoLead(
    @Param('slug') slug: string,
    @Param('promoSlug') promoSlug: string,
    @Body() body: PromoLeadDto,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    return this.landing.submitPromoLead(slug, promoSlug, body, extractMeta(req));
  }

  /** Formulario corto de una entrada del blog → contacto con origen `blog` y su campaña. */
  @Post(':slug/blog/:postSlug/lead')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  blogLead(
    @Param('slug') slug: string,
    @Param('postSlug') postSlug: string,
    @Body() body: BlogLeadDto,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    return this.landing.submitBlogLead(slug, postSlug, body, extractMeta(req));
  }

  /** Visita a una landing de promoción (para saber de dónde vienen). */
  @Post(':slug/promo/:promoSlug/visit')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async promoVisit(
    @Param('slug') slug: string,
    @Param('promoSlug') promoSlug: string,
    @Body() body: PromoVisitDto,
  ): Promise<void> {
    await this.landing.recordPromoVisit(slug, promoSlug, body);
  }

  @Get(':slug/:facilitySlug')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async facility(
    @Param('slug') slug: string,
    @Param('facilitySlug') facilitySlug: string,
  ): Promise<PublicFacilityLandingDto> {
    await this.landing.assertWebPublished(slug);
    return this.landing.getFacilityBySlug(slug, facilitySlug);
  }
}
