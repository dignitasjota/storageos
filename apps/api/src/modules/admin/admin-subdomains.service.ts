import { randomBytes } from 'node:crypto';

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WILDCARD_CHECK_PREFIX } from '@storageos/shared';

import {
  forgetWildcardSubdomains,
  wildcardSubdomainsActive,
} from '../../common/platform-subdomains';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Env } from '../../config/env.schema';
import type {
  AdminSubdomainCheckDto,
  AdminSubdomainSettingsDto,
  AdminTenantSubdomainDto,
  WildcardCheckResultDto,
} from '@storageos/shared';

interface ActionMeta {
  superAdminId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

const READY_ACTION = 'admin.tenant.subdomain_ready_changed';
const WILDCARD_ACTION = 'admin.platform.subdomain_wildcard_changed';
const CHECK_TIMEOUT_MS = 8_000;

/**
 * Subdominios `<slug>.<plataforma>` de cada negocio (SEO web, D4). El
 * certificado de cada subdominio se crea A MANO en el proxy (Nginx Proxy Manager,
 * desafío HTTP): el código no lo hace. Aquí solo se lleva la cuenta de los que
 * faltan por configurar, se marcan como hechos y se comprueba que respondan.
 *
 * Pendiente = `subdomain_ready_at` nulo, en un negocio activo, en prueba o
 * suspendido (un dado de baja no necesita subdominio).
 *
 * Con los subdominios comodín activos (un certificado `*.<plataforma>` y un
 * Proxy Host comodín, `docs/DEPLOYMENT.md §239`) no hay nada pendiente: todos
 * cuentan como listos y la cola queda vacía.
 */
@Injectable()
export class AdminSubdomainsService {
  private readonly logger = new Logger(AdminSubdomainsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Host de la plataforma con su puerto si lo tiene (`trasteros.pro`, `localhost:3000`). */
  private platformUrl(): URL {
    return new URL(this.config.get('WEB_BASE_URL', { infer: true }));
  }

  /** Subdominio completo de un identificador (`garcia.trasteros.pro`). */
  hostFor(slug: string): string {
    return `${slug}.${this.platformUrl().host}`;
  }

  /** Pendientes con el formato de «Hoy» (dominio = el subdominio completo). */
  async pendingForToday(): Promise<{ tenantId: string; tenantName: string; domain: string }[]> {
    return (await this.list()).map((t) => ({
      tenantId: t.tenantId,
      tenantName: t.tenantName,
      domain: t.host,
    }));
  }

  /** Subdominios pendientes de configurar en el proxy (ninguno con el comodín activo). */
  async list(): Promise<AdminTenantSubdomainDto[]> {
    if (await wildcardSubdomainsActive(this.admin)) return [];
    const rows = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        subdomainReadyAt: null,
        status: { in: ['trial', 'active', 'suspended'] },
      },
      orderBy: [{ createdAt: 'asc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        customDomain: true,
        customDomainVerifiedAt: true,
      },
    });
    return rows.map((t) => ({
      tenantId: t.id,
      tenantName: t.name,
      tenantSlug: t.slug,
      status: t.status,
      host: this.hostFor(t.slug),
      redirectHost: t.customDomain && t.customDomainVerifiedAt ? t.customDomain : null,
      readyAt: null,
    }));
  }

  /** Marca (o desmarca) el subdominio como configurado en el proxy. Auditado. */
  async setReady(tenantId: string, ready: boolean, meta: ActionMeta): Promise<void> {
    const tenant = await this.admin.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { id: true, slug: true, subdomainReadyAt: true },
    });
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    if ((tenant.subdomainReadyAt !== null) === ready) return;
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { subdomainReadyAt: ready ? new Date() : null },
    });
    const changes = { ready, host: this.hostFor(tenant.slug), superAdminId: meta.superAdminId };
    await this.audit.write({
      tenantId,
      userId: null,
      action: READY_ACTION,
      entityType: 'Tenant',
      entityId: tenantId,
      changes,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId,
      action: READY_ACTION,
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /** Ajuste global de los subdominios comodín (con la última prueba). */
  async getSettings(): Promise<AdminSubdomainSettingsDto> {
    const row = await this.settingsRow();
    return {
      wildcardEnabled: row.wildcardEnabled,
      wildcardEnabledAt: row.wildcardEnabledAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
      platformHost: this.platformUrl().host,
      lastCheck:
        row.lastCheckAt && row.lastCheckHost
          ? {
              host: row.lastCheckHost,
              ok: row.lastCheckOk === true,
              status: row.lastCheckStatus,
              detail: row.lastCheckDetail ?? '',
              checkedAt: row.lastCheckAt.toISOString(),
            }
          : null,
    };
  }

  /**
   * Activa o apaga los subdominios comodín. Activo: todo subdominio de un
   * negocio cuenta como listo (redirecciones de `/s/<slug>`, vuelta de pagos,
   * legales…). No exige haber probado antes: la prueba es una ayuda del panel.
   * Auditado en el registro del super admin.
   */
  async setWildcard(enabled: boolean, meta: ActionMeta): Promise<AdminSubdomainSettingsDto> {
    const row = await this.settingsRow();
    if (row.wildcardEnabled !== enabled) {
      await this.admin.platformSubdomainSettings.update({
        where: { id: row.id },
        data: {
          wildcardEnabled: enabled,
          wildcardEnabledAt: enabled ? new Date() : null,
          updatedById: meta.superAdminId,
        },
      });
      forgetWildcardSubdomains();
      await this.superAdminAudit.record({
        superAdminId: meta.superAdminId,
        action: WILDCARD_ACTION,
        targetType: 'platform',
        targetId: null,
        targetTenantId: null,
        changes: {
          wildcardEnabled: enabled,
          platformHost: this.platformUrl().host,
          lastCheckOk: row.lastCheckOk,
          lastCheckAt: row.lastCheckAt?.toISOString() ?? null,
        },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      });
    }
    return this.getSettings();
  }

  /**
   * Prueba el comodín: pide `https://check-<aleatorio>.<plataforma>/` (un
   * subdominio que no existe), sin seguir redirecciones y con límite de
   * tiempo, y dice si responde nuestra web. Solo hosts de la plataforma: el
   * host lo construye esta función. En tests no sale a la red.
   */
  async checkWildcard(): Promise<WildcardCheckResultDto> {
    const url = this.platformUrl();
    const label = `${WILDCARD_CHECK_PREFIX}${randomBytes(6).toString('hex')}`;
    const host = `${label}.${url.host}`;
    // En producción la plataforma va por https; en desarrollo se usa su protocolo.
    const protocol = url.protocol === 'http:' ? 'http:' : 'https:';
    let result: { ok: boolean; status: number | null; detail: string };
    if (process.env.NODE_ENV === 'test') {
      result = describeWildcardStatus(404, 'noindex, nofollow');
    } else {
      try {
        const res = await fetch(`${protocol}//${host}/`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        });
        result = describeWildcardStatus(res.status, res.headers.get('x-robots-tag'));
      } catch (err) {
        this.logger.warn(`Prueba del comodín en ${host} sin respuesta: ${String(err)}`);
        result = {
          ok: false,
          status: null,
          detail:
            'No responde o el certificado no vale para ese subdominio: revisa el registro DNS comodín, el certificado comodín y el Proxy Host comodín en Nginx Proxy Manager.',
        };
      }
    }
    const checkedAt = new Date();
    const row = await this.settingsRow();
    await this.admin.platformSubdomainSettings.update({
      where: { id: row.id },
      data: {
        lastCheckHost: host,
        lastCheckOk: result.ok,
        lastCheckStatus: result.status,
        lastCheckDetail: result.detail,
        lastCheckAt: checkedAt,
      },
    });
    return { host, ...result, checkedAt: checkedAt.toISOString() };
  }

  /** El único registro del ajuste (la migración lo crea; si faltara, se crea). */
  private async settingsRow() {
    const row = await this.admin.platformSubdomainSettings.findFirst({
      orderBy: { updatedAt: 'asc' },
    });
    return row ?? this.admin.platformSubdomainSettings.create({ data: {} });
  }

  /**
   * Pide el subdominio y dice si responde. Solo lectura. En tests no sale a la
   * red: un identificador que contiene `nodns` simula un subdominio sin
   * configurar.
   */
  async check(tenantId: string): Promise<AdminSubdomainCheckDto> {
    const tenant = await this.admin.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { slug: true },
    });
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const host = this.hostFor(tenant.slug);
    if (process.env.NODE_ENV === 'test') {
      return tenant.slug.includes('nodns')
        ? { host, ok: false, status: null, detail: 'No responde: subdominio sin configurar.' }
        : { host, ok: true, status: 200, detail: 'Responde 200: la web está en línea.' };
    }
    const url = this.platformUrl();
    try {
      const res = await fetch(`${url.protocol}//${host}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      return { host, ...describeStatus(res.status) };
    } catch (err) {
      this.logger.warn(`Comprobación de ${host} sin respuesta: ${String(err)}`);
      return {
        host,
        ok: false,
        status: null,
        detail:
          'No responde: revisa que el Proxy Host y su certificado estén creados en Nginx Proxy Manager.',
      };
    }
  }
}

/**
 * Lectura de la prueba del comodín: un subdominio inventado tiene que llegar a
 * NUESTRA web (certificado válido y su 404 neutral con `noindex`). Otro código o
 * una respuesta sin esa cabecera = el proxy no lo envía a la web.
 */
export function describeWildcardStatus(
  status: number,
  robots: string | null,
): { ok: boolean; status: number; detail: string } {
  const ours = (robots ?? '').toLowerCase().includes('noindex');
  if (status === 404 && ours) {
    return {
      ok: true,
      status,
      detail:
        'Responde la web con certificado válido (404 de un negocio que no existe, como debe). El comodín funciona.',
    };
  }
  if (status >= 500) {
    return {
      ok: false,
      status,
      detail: `Responde ${status}: el proxy llega a algo, pero da error. Revisa el Proxy Host comodín (web:3000).`,
    };
  }
  if (status >= 300 && status < 400) {
    return {
      ok: false,
      status,
      detail: `Responde ${status} (redirección): el Proxy Host comodín no apunta a la web (web:3000) o fuerza otra dirección.`,
    };
  }
  return {
    ok: false,
    status,
    detail: `Responde ${status}, pero no es la web de TrasterOS (falta su cabecera noindex). Revisa a dónde envía el Proxy Host comodín.`,
  };
}

/** Lectura de un código HTTP del subdominio para el panel. */
export function describeStatus(status: number): {
  ok: boolean;
  status: number;
  detail: string;
} {
  if (status >= 500) {
    return { ok: false, status, detail: `Responde ${status}: error del servidor.` };
  }
  if (status === 404) {
    return {
      ok: true,
      status,
      detail:
        'Responde 404: la web no se sirve (sin publicar, suspendida o dada de baja). Es lo esperado en esos casos.',
    };
  }
  if (status >= 300) {
    return { ok: true, status, detail: `Responde ${status} (redirección).` };
  }
  return { ok: true, status, detail: `Responde ${status}: la web está en línea.` };
}
