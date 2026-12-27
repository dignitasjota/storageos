import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  WEB_ANALYTICS_DAYS,
  redactSecretPaths,
  shiftDate,
  summarizeGa4,
  type Ga4ReportDto,
  type Ga4SettingsDto,
  type Ga4Status,
} from '@storageos/shared';

import { notifyClaimConflict } from '../../../common/claim-conflict';
import {
  googleUnavailable,
  isGoogleTransient,
} from '../../../common/google/google-service-account';
import { noteConnectionResult } from '../../../common/marketing/connection-alert';
import { tenantHasFeature } from '../../../common/tenant-features';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';

import { ga4OwnershipProblem } from './ga4-ownership';
import { Ga4Client } from './ga4.client';

/** Días que se descargan al conectar la propiedad. */
const INITIAL_DAYS = 120;
/** Días que se repasan cada día (GA4 termina de procesar 1-2 días después). */
const DAILY_DAYS = 6;
/** Se guardan unos 16 meses. */
const KEEP_DAYS = 480;

const today = () => new Date().toISOString().slice(0, 10);
const asDate = (d: string) => new Date(`${d}T00:00:00Z`);

/**
 * Google Analytics 4 de la web del tenant (Web Premium): conectar la
 * propiedad, descargar cada día sesiones por origen y páginas, y resumirlas.
 */
@Injectable()
export class Ga4Service {
  private readonly logger = new Logger(Ga4Service.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly client: Ga4Client,
    private readonly notifications: NotificationsService,
  ) {}

  async settings(tenantId: string): Promise<Ga4SettingsDto> {
    const row = await this.prisma.withTenant(
      (tx) => tx.tenantGa4.findUnique({ where: { tenantId } }),
      tenantId,
    );
    return {
      available: this.client.available,
      serviceAccountEmail: this.client.serviceAccountEmail,
      propertyId: row?.propertyId ?? null,
      status: (row?.status as Ga4Status | undefined) ?? null,
      lastError: row?.lastError ?? null,
      connectedAt: row?.connectedAt?.toISOString() ?? null,
      lastSyncedAt: row?.lastSyncedAt?.toISOString() ?? null,
    };
  }

  /**
   * Conecta la propiedad y descarga los últimos meses. Antes comprueba que es
   * de la web del negocio: la cuenta de servicio es la misma para todos y,
   * sin esto, un negocio podría ver los datos de otro. Si algo falla, la
   * conexión que hubiera se queda como estaba.
   */
  async connect(tenantId: string, propertyId: string): Promise<Ga4SettingsDto> {
    if (!this.client.available) {
      throw new ServiceUnavailableException({
        code: 'ga4_not_configured',
        message: 'La conexión con Google Analytics no está disponible todavía.',
      });
    }
    // La propiedad no puede ser la de otra cuenta (ni la de un proyecto de SEO de otro
    // negocio o de la plataforma: allí la cuenta de servicio también tiene acceso).
    const [taken, usedBySeo] = await Promise.all([
      this.admin.tenantGa4.findFirst({
        where: { propertyId, tenantId: { not: tenantId } },
        select: { id: true },
      }),
      this.admin.seoProject.findFirst({
        where: {
          ga4PropertyId: propertyId,
          OR: [{ tenantId: null }, { tenantId: { not: tenantId } }],
        },
        select: { id: true },
      }),
    ]);
    if (taken || usedBySeo) {
      await notifyClaimConflict(this.admin, { tenantId, kind: 'ga4_property', value: propertyId });
      throw new ConflictException({
        code: 'ga4_property_taken',
        message:
          'No se puede conectar esa propiedad de Google Analytics. Si es tuya, escríbenos a soporte.',
      });
    }
    let denied: string | null;
    try {
      denied = await this.client.checkAccess(propertyId);
    } catch (err) {
      // Google no responde ahora: no es que falte acceso.
      if (isGoogleTransient(err)) throw googleUnavailable(err);
      throw err;
    }
    if (denied) {
      throw new BadRequestException({
        code: 'ga4_no_access',
        message: `Nuestra cuenta (${this.client.serviceAccountEmail}) no puede leer la propiedad ${propertyId}. Añádela como «Lector» en Google Analytics → Administrar → Gestión del acceso a la propiedad. (${denied})`,
      });
    }
    const problem = await this.ownershipProblem(tenantId, propertyId);
    if (problem) throw new BadRequestException({ code: problem.code, message: problem.message });

    await this.prisma
      .withTenant(async (tx) => {
        const current = await tx.tenantGa4.findUnique({ where: { tenantId } });
        // Otra propiedad: lo descargado de la anterior ya no vale.
        if (current && current.propertyId !== propertyId) {
          await tx.ga4SourceRow.deleteMany({ where: { tenantId } });
          await tx.ga4PageRow.deleteMany({ where: { tenantId } });
        }
        const data = {
          propertyId,
          status: 'connected',
          lastError: null,
          connectedAt: new Date(),
          verifiedAt: new Date(),
        };
        await tx.tenantGa4.upsert({
          where: { tenantId },
          create: { tenantId, ...data },
          update: data,
        });
      }, tenantId)
      .catch((err: unknown) => {
        // Dos negocios a la vez con la misma propiedad: el índice único decide.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException({
            code: 'ga4_property_taken',
            message:
              'No se puede conectar esa propiedad de Google Analytics. Si es tuya, escríbenos a soporte.',
          });
        }
        throw err;
      });
    await this.sync(tenantId, INITIAL_DAYS);
    return this.settings(tenantId);
  }

  /** Ver `ga4OwnershipProblem` (lo usa también SEO Avanzado). */
  private ownershipProblem(
    tenantId: string,
    propertyId: string,
  ): Promise<{ code: string; message: string } | null> {
    return ga4OwnershipProblem(this.admin, this.client, tenantId, propertyId);
  }

  async disconnect(tenantId: string): Promise<Ga4SettingsDto> {
    await this.prisma.withTenant(async (tx) => {
      await tx.ga4SourceRow.deleteMany({ where: { tenantId } });
      await tx.ga4PageRow.deleteMany({ where: { tenantId } });
      await tx.tenantGa4.deleteMany({ where: { tenantId } });
    }, tenantId);
    return this.settings(tenantId);
  }

  /**
   * Descarga los últimos `days` días y sustituye lo guardado de ese tramo.
   * Si las últimas descargas fallaron, recupera desde la última buena (hasta
   * los días de la primera descarga). Un fallo queda en `lastError` (no lanza).
   */
  async sync(tenantId: string, minDays = DAILY_DAYS): Promise<{ ok: boolean }> {
    const row = await this.prisma.withTenant(
      (tx) => tx.tenantGa4.findUnique({ where: { tenantId } }),
      tenantId,
    );
    if (!row) return { ok: false };
    const sinceLast = row.lastSyncedAt
      ? Math.ceil((Date.now() - row.lastSyncedAt.getTime()) / 86_400_000) + DAILY_DAYS
      : INITIAL_DAYS;
    const days = Math.max(minDays, Math.min(sinceLast, INITIAL_DAYS));
    // Conectada antes de comprobar que es del negocio: se comprueba una vez.
    if (!row.verifiedAt) {
      const problem = await this.ownershipProblem(tenantId, row.propertyId);
      if (problem) {
        await this.prisma.withTenant(
          (tx) =>
            tx.tenantGa4.update({
              where: { tenantId },
              data: { status: 'error', lastError: problem.message.slice(0, 500) },
            }),
          tenantId,
        );
        return { ok: false };
      }
      await this.prisma.withTenant(
        (tx) => tx.tenantGa4.update({ where: { tenantId }, data: { verifiedAt: new Date() } }),
        tenantId,
      );
    }
    const end = shiftDate(today(), -1);
    const start = shiftDate(end, -(days - 1));
    try {
      const [sources, rawPages] = await Promise.all([
        this.client.sourceRows(row.propertyId, start, end),
        this.client.pageRows(row.propertyId, start, end),
      ]);
      // La firma del contrato llevaba el enlace secreto en la dirección: se
      // guarda sin él (y las visitas de varias firmas el mismo día, juntas).
      const pageMap = new Map<string, (typeof rawPages)[number]>();
      for (const page of rawPages) {
        const pagePath = redactSecretPaths(page.pagePath);
        const key = `${page.date}|${pagePath}`;
        const prev = pageMap.get(key);
        if (prev) {
          prev.pageViews += page.pageViews;
          prev.sessions += page.sessions;
        } else {
          pageMap.set(key, { ...page, pagePath });
        }
      }
      const pages = [...pageMap.values()];
      await this.prisma.withTenant(
        async (tx) => {
          const stale = {
            tenantId,
            OR: [
              { date: { gte: asDate(start) } },
              { date: { lt: asDate(shiftDate(today(), -KEEP_DAYS)) } },
            ],
          };
          await tx.ga4SourceRow.deleteMany({ where: stale });
          await tx.ga4PageRow.deleteMany({ where: stale });
          if (sources.length > 0) {
            await tx.ga4SourceRow.createMany({
              data: sources.map((r) => ({ tenantId, ...r, date: asDate(r.date) })),
              skipDuplicates: true,
            });
          }
          if (pages.length > 0) {
            await tx.ga4PageRow.createMany({
              data: pages.map((r) => ({ tenantId, ...r, date: asDate(r.date) })),
              skipDuplicates: true,
            });
          }
          await tx.tenantGa4.update({
            where: { tenantId },
            data: { status: 'connected', lastError: null, lastSyncedAt: new Date() },
          });
        },
        tenantId,
        { timeout: 60_000 },
      );
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[ga4] tenant ${tenantId}: ${message}`);
      await this.prisma.withTenant(
        (tx) =>
          tx.tenantGa4.update({
            where: { tenantId },
            data: { status: 'error', lastError: message.slice(0, 500) },
          }),
        tenantId,
      );
      return { ok: false };
    }
  }

  /** Cron diario: todos los tenants conectados que tienen Web Premium. */
  async syncAllDue(): Promise<{ tenants: number; synced: number }> {
    const rows = await this.admin.tenantGa4.findMany({
      // Sin los negocios dados de baja o anonimizados.
      where: {
        status: { in: ['connected', 'error'] },
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
      select: { tenantId: true },
    });
    let synced = 0;
    for (const { tenantId } of rows) {
      if (!(await tenantHasFeature(this.admin, tenantId, 'web_premium'))) continue;
      const { ok } = await this.sync(tenantId);
      if (ok) synced += 1;
      const error = ok
        ? null
        : ((
            await this.admin.tenantGa4.findUnique({
              where: { tenantId },
              select: { lastError: true },
            })
          )?.lastError ?? null);
      await noteConnectionResult(this.admin, this.notifications, tenantId, 'ga4', ok, error);
    }
    return { tenants: rows.length, synced };
  }

  /** Resumen de los últimos 7, 30 o 90 días (hasta ayer) frente al periodo anterior. */
  async report(tenantId: string, daysInput: number): Promise<Ga4ReportDto> {
    const days = (WEB_ANALYTICS_DAYS as readonly number[]).includes(daysInput) ? daysInput : 30;
    const to = shiftDate(today(), -1);
    const since = asDate(shiftDate(to, -(days * 2 - 1)));
    const [sources, pages] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.ga4SourceRow.findMany({ where: { date: { gte: since } } }),
          tx.ga4PageRow.findMany({ where: { date: { gte: since } } }),
        ]),
      tenantId,
    );
    const day = (d: Date) => d.toISOString().slice(0, 10);
    // Primer día descargado: los de la primera descarga y, como mucho, lo que se guarda.
    const conn = await this.prisma.withTenant(
      (tx) => tx.tenantGa4.findUnique({ where: { tenantId }, select: { connectedAt: true } }),
      tenantId,
    );
    const coverageFrom = conn?.connectedAt
      ? [shiftDate(day(conn.connectedAt), -INITIAL_DAYS), shiftDate(today(), -KEEP_DAYS)].sort()[1]!
      : null;
    return summarizeGa4(
      sources.map((r) => ({
        date: day(r.date),
        source: r.source,
        medium: r.medium,
        campaign: r.campaign,
        device: r.device,
        sessions: r.sessions,
        engagedSessions: r.engagedSessions,
        pageViews: r.pageViews,
        keyEvents: r.keyEvents,
      })),
      pages.map((r) => ({
        date: day(r.date),
        pagePath: r.pagePath,
        pageViews: r.pageViews,
        sessions: r.sessions,
      })),
      days,
      to,
      coverageFrom,
    );
  }
}
