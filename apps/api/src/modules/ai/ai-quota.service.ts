import { InjectQueue } from '@nestjs/bullmq';
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AI_LIMIT_WARNING_RATIO,
  aiPackOffer,
  effectiveAiMonthlyLimit,
  WEB_CHAT_AI_FEATURE,
  type AiKeyMode,
  type AiReplyPackDto,
  type AiUsageDto,
  type TenantAiSettingsDto,
  type UpdateTenantAiSettingsInput,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { findPack, packExtra, packExtraByTenant } from '../../common/ai-reply-packs';
import { loadAiSpend } from '../../common/ai-spend';
import { TtlCache } from '../../common/cache/ttl-cache';
import { CryptoService } from '../../common/crypto/crypto.service';
import { currentMonth, zonedDayStart } from '../../common/format';
import { tenantHasFeature } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { aiNotConfigured } from './ai-provider';
import { DEFAULT_AI_MODEL } from './anthropic-ai-provider';
import { PlatformAiSettingsService } from './platform-ai-settings.service';

import type { Env } from '../../config/env.schema';

/** Clave propia del tenant (descifrada) con la que se hace una consulta. */
export interface AiOwnKey {
  apiKey: string;
  model: string;
}

/** Una consulta reservada: su fila y, si va con la clave del tenant, la clave. */
export interface AiReservation {
  id: string;
  ownKey: AiOwnKey | null;
}

/** Consultas que cuentan para el límite del panel (ni la clave propia ni el chat de la web). */
const PLATFORM_QUERY = {
  countsAsQuery: true,
  ownKey: false,
  feature: { not: WEB_CHAT_AI_FEATURE },
} as const;

/** Respuestas de la web que cuentan para su límite. */
const WEB_QUERY = { countsAsQuery: true, ownKey: false, feature: WEB_CHAT_AI_FEATURE } as const;

/** Clave del bloqueo de las respuestas del chat de la web (con el tenant). */
const WEB_QUOTA_LOCK = 7342;

/** Clave del bloqueo de las consultas (con el tenant). */
const AI_QUOTA_LOCK = 7341;

/** Día de hoy en la zona del tenant (YYYY-MM-DD). */
function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
}

/**
 * Límite de consultas del asistente IA: las del mes por tenant (las del plan,
 * o las que le ponga el super admin, más las de los extras contratados) y las
 * del día por usuario. 0 = bloqueado y null = sin tope. Una consulta es una
 * pregunta (la primera llamada al modelo de cada una); las vueltas para
 * consultar herramientas no cuentan. Sin clave con la que responder no se
 * reserva nada (503 `ai_not_configured`).
 */
@Injectable()
export class AiQuotaService {
  private readonly logger = new Logger(AiQuotaService.name);

  private readonly webUrl: string;

  /** ¿Alcanzado el tope de gasto? (se recalcula como mucho una vez por minuto). */
  private readonly capCache = new TtlCache<boolean>();

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly settings: PlatformAiSettingsService,
    private readonly notifications: NotificationsService,
    private readonly crypto: CryptoService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    private readonly config: ConfigService<Env, true>,
  ) {
    this.webUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/$/, '');
  }

  /**
   * ¿Ha llegado el gasto del mes al tope duro? Apagado por defecto (sin tope).
   * Con 0, siempre. Al alcanzarlo no se usa más la clave de la plataforma: los
   * tenants con su propia clave siguen con ella y el resto se queda sin IA
   * hasta el mes que viene o hasta que se suba el tope. Es aproximado: lo que ya
   * estaba en marcha termina. La IA de WhatsApp no cuenta ni se pausa.
   */
  async capReached(): Promise<boolean> {
    const cap = this.settings.monthlyCostCapUsd;
    if (cap === null) return false;
    if (cap <= 0) return true;
    const month = currentMonth();
    return this.capCache.get(`${month.key}:${cap}`, async () => {
      const spend = await loadAiSpend(
        this.admin,
        {
          inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
          outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
        },
        month.start,
      );
      return spend.totalUsd >= cap;
    });
  }

  /** Consultas al mes que añaden los extras activos del tenant («IA ampliada»). */
  private extraQueries(tenantId: string): Promise<number> {
    return packExtra(this.admin, tenantId, 'ai');
  }

  /** Respuestas al mes que añaden al chat de la web sus paquetes activos. */
  private webExtra(tenantId: string): Promise<number> {
    return packExtra(this.admin, tenantId, 'web_chat');
  }

  /**
   * Paquete con el que el negocio puede ampliar el chat de su web, o null si
   * no se le ofrece: sin el asistente IA (lo exige el chat), con su propia
   * clave siempre, sin tope, o si el catálogo no tiene ninguno.
   */
  private async webPack(
    tenantId: string,
    tenant: { mode: AiKeyMode; planSlug: string | null },
    limit: number | null,
  ): Promise<AiReplyPackDto | null> {
    if (tenant.mode === 'own' || limit === null) return null;
    if (!(await tenantHasFeature(this.admin, tenantId, 'ai_assistant'))) return null;
    return findPack(this.admin, tenantId, 'web_chat', tenant.planSlug);
  }

  private async tenantInfo(tenantId: string) {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        aiMonthlyLimit: true,
        timezone: true,
        aiMode: true,
        aiOwnApiKeyEncrypted: true,
        aiOwnModel: true,
        webChatMonthlyLimit: true,
        subscription: { select: { plan: { select: { slug: true } } } },
      },
    });
    return {
      exists: !!tenant,
      webChatMonthlyLimit: tenant?.webChatMonthlyLimit ?? null,
      aiMonthlyLimit: tenant?.aiMonthlyLimit ?? null,
      timezone: tenant?.timezone || 'Europe/Madrid',
      mode: (tenant?.aiMode === 'own' ? 'own' : 'platform') as AiKeyMode,
      ownKeyEncrypted: tenant?.aiOwnApiKeyEncrypted ?? null,
      ownModel: tenant?.aiOwnModel ?? null,
      planSlug: tenant?.subscription?.plan.slug ?? null,
    };
  }

  /** La clave propia del tenant, descifrada (null si no tiene o no se puede leer). */
  private ownKeyOf(
    tenantId: string,
    t: { ownKeyEncrypted: string | null; ownModel: string | null },
  ): AiOwnKey | null {
    if (!t.ownKeyEncrypted) return null;
    try {
      return {
        apiKey: this.crypto.decryptString(t.ownKeyEncrypted, tenantId),
        model: t.ownModel || DEFAULT_AI_MODEL,
      };
    } catch {
      this.logger.error(`[ai-quota] no se pudo descifrar la clave de IA del tenant ${tenantId}`);
      return null;
    }
  }

  /** Consultas al mes del tenant, con sus extras (0 = bloqueado; null = sin tope). */
  private monthlyLimit(
    tenant: { aiMonthlyLimit: number | null; planSlug: string | null },
    extra: number,
  ): number | null {
    return effectiveAiMonthlyLimit({
      tenantLimit: tenant.aiMonthlyLimit,
      planLimits: this.settings.planLimits,
      planSlug: tenant.planSlug,
      general: this.settings.limits.monthlyQueryLimit,
      extra,
    });
  }

  /**
   * Respuestas al mes del chat de la web: las suyas o las generales, más las de
   * sus paquetes (la misma regla que las consultas: null = sin tope; 0 =
   * bloqueado salvo lo comprado). Único sitio donde se calcula.
   */
  private webLimit(tenant: { webChatMonthlyLimit: number | null }, extra: number): number | null {
    return effectiveAiMonthlyLimit({
      tenantLimit: tenant.webChatMonthlyLimit,
      planLimits: null,
      planSlug: null,
      general: this.settings.web.monthlyLimit,
      extra,
    });
  }

  /** Límite del chat de la web de varios tenants (listas del panel admin). */
  async webLimits(tenantIds: string[]): Promise<Map<string, number | null>> {
    if (tenantIds.length === 0) return new Map();
    const [tenants, extras] = await Promise.all([
      this.admin.tenant.findMany({
        where: { id: { in: tenantIds } },
        select: { id: true, webChatMonthlyLimit: true },
      }),
      packExtraByTenant(this.admin, 'web_chat', tenantIds),
    ]);
    return new Map(tenants.map((t) => [t.id, this.webLimit(t, extras.get(t.id) ?? 0)]));
  }

  /**
   * ¿Hay alguna clave con la que responderle? En modo «su clave», la suya; si
   * no, la de la plataforma o, si la plataforma no tiene, la suya.
   */
  async canAnswer(tenantId: string): Promise<boolean> {
    const tenant = await this.tenantInfo(tenantId);
    const own = !!this.ownKeyOf(tenantId, tenant);
    return tenant.mode === 'own' ? own : this.settings.platformReady || own;
  }

  async usage(tenantId: string, userId: string | null = null): Promise<AiUsageDto> {
    const month = currentMonth();
    const tenant = await this.tenantInfo(tenantId);
    if (!tenant.exists) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const today = todayIn(tenant.timezone);
    const [extra, webExtra, used, ownQueries, dailyUsed, webUsed] = await Promise.all([
      this.extraQueries(tenantId),
      this.webExtra(tenantId),
      this.admin.aiUsageEvent.count({
        where: { tenantId, ...PLATFORM_QUERY, createdAt: { gte: month.start } },
      }),
      this.admin.aiUsageEvent.count({
        where: {
          tenantId,
          countsAsQuery: true,
          ownKey: true,
          feature: { not: WEB_CHAT_AI_FEATURE },
          createdAt: { gte: month.start },
        },
      }),
      userId
        ? this.admin.aiUsageEvent.count({
            where: {
              tenantId,
              userId,
              ...PLATFORM_QUERY,
              createdAt: { gte: zonedDayStart(today, tenant.timezone) },
            },
          })
        : Promise.resolve(null),
      this.admin.aiUsageEvent.count({
        where: { tenantId, ...WEB_QUERY, createdAt: { gte: month.start } },
      }),
    ]);
    const { dailyUserLimit } = this.settings.limits;
    const customLimit = tenant.aiMonthlyLimit != null;
    const [y, m] = month.key.split('-').map(Number) as [number, number];
    const next = new Date(Date.UTC(y, m, 1));
    const webLimit = this.webLimit(tenant, webExtra);
    return {
      month: month.key,
      used,
      // El límite propio sustituye al del plan; el extra «IA ampliada» se suma
      // siempre (si no, comprarlo no daría nada a quien tiene límite propio).
      limit: this.monthlyLimit(tenant, extra),
      extra,
      customLimit,
      dailyUsed,
      dailyLimit: dailyUserLimit,
      resetsOn: next.toISOString().slice(0, 10),
      mode: tenant.mode,
      ownKeyConfigured: !!tenant.ownKeyEncrypted,
      ownQueries,
      webUsed,
      webLimit,
      webCustomLimit: tenant.webChatMonthlyLimit != null,
      webExtra,
      webPack: await this.webPack(tenantId, tenant, webLimit),
    };
  }

  /**
   * Reserva una respuesta del chat de la web pública. Tiene su propio límite
   * mensual (aparte del panel): al gastarlo sigue con la clave propia del
   * tenant si la tiene y, si no, no se responde con IA (`limit`). En modo
   * `own`, siempre con la clave del tenant. Nunca lanza.
   */
  async reserveWeb(
    tenantId: string,
    model: string,
  ): Promise<{ kind: 'ok'; reservation: AiReservation } | { kind: 'limit' }> {
    const month = currentMonth();
    const tenant = await this.tenantInfo(tenantId);
    const own = this.ownKeyOf(tenantId, tenant);
    const ownData = {
      tenantId,
      feature: WEB_CHAT_AI_FEATURE,
      countsAsQuery: true,
      ownKey: true,
    };
    // Con el tope de gasto alcanzado tampoco se usa la clave de la plataforma.
    const capped = tenant.mode !== 'own' && (await this.capReached());
    const ownOnly = tenant.mode === 'own' || !this.settings.platformReady || capped;
    if (ownOnly) {
      if (!own) {
        // Sin clave de la plataforma no se responde a nadie; no es cosa del negocio.
        if (tenant.mode === 'own') void this.notifyWebNoKey(tenantId, month.key);
        return { kind: 'limit' };
      }
      const row = await this.admin.aiUsageEvent.create({
        data: { ...ownData, model: own.model },
        select: { id: true },
      });
      return { kind: 'ok', reservation: { id: row.id, ownKey: own } };
    }
    const limit = this.webLimit(tenant, await this.webExtra(tenantId));
    const outcome = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), ${WEB_QUOTA_LOCK}::int4)`;
      const used = await tx.aiUsageEvent.count({
        where: { tenantId, ...WEB_QUERY, createdAt: { gte: month.start } },
      });
      if (limit !== null && used >= limit) {
        if (!own) return { kind: 'limit' as const, used };
        const row = await tx.aiUsageEvent.create({
          data: { ...ownData, model: own.model },
          select: { id: true },
        });
        return { kind: 'own' as const, id: row.id, used };
      }
      const row = await tx.aiUsageEvent.create({
        data: { tenantId, feature: WEB_CHAT_AI_FEATURE, model, countsAsQuery: true },
        select: { id: true },
      });
      return { kind: 'ok' as const, id: row.id, used: used + 1 };
    });
    if (outcome.kind === 'limit') {
      // Con el límite a 0 está bloqueado: no se «ha gastado» nada.
      if (limit) void this.notifyWebLimit(tenantId, month.key, limit, tenant);
      return { kind: 'limit' };
    }
    if (outcome.kind === 'own') return { kind: 'ok', reservation: { id: outcome.id, ownKey: own } };
    if (limit && outcome.used >= limit) {
      void this.notifyWebLimit(tenantId, month.key, limit, tenant);
    } else if (limit && outcome.used >= Math.ceil(limit * AI_LIMIT_WARNING_RATIO)) {
      void this.notifyWebNearLimit(tenantId, month.key, limit, !!own, tenant);
    }
    return { kind: 'ok', reservation: { id: outcome.id, ownKey: null } };
  }

  /** Cómo puede ampliar el chat de la web, para decirlo en un aviso (null = no se le ofrece). */
  private async webPackOffer(
    tenantId: string,
    tenant: { mode: AiKeyMode; planSlug: string | null },
    limit: number,
  ) {
    const pack = await this.webPack(tenantId, tenant, limit).catch(() => null);
    return pack ? aiPackOffer(pack) : null;
  }

  /** Aviso (una vez al mes) de que el chat de la web va por el 80 % de sus respuestas. */
  private async notifyWebNearLimit(
    tenantId: string,
    month: string,
    limit: number,
    hasOwnKey: boolean,
    tenant: { mode: AiKeyMode; planSlug: string | null },
  ): Promise<void> {
    try {
      const claimed = await this.admin.tenant.updateMany({
        where: {
          id: tenantId,
          OR: [{ webChatLimitWarned: null }, { webChatLimitWarned: { not: month } }],
        },
        data: { webChatLimitWarned: month },
      });
      if (claimed.count === 0) return;
      const pack = await this.webPackOffer(tenantId, tenant, limit);
      await this.notifications.create(tenantId, {
        type: 'ai.web_chat_limit_near',
        title: 'El chat de tu web va por el 80 % de sus respuestas del mes',
        body: `${
          hasOwnKey
            ? `Lleva ${Math.ceil(limit * 0.8)} de ${limit}. Al llegar al límite seguirá respondiendo con tu clave de IA.`
            : `Lleva ${Math.ceil(limit * 0.8)} de ${limit}. Al llegar al límite dejará de responder hasta el mes que viene; con tu propia clave de IA seguiría respondiendo.`
        }${pack ? ` ${pack.text}` : ''}`,
        link: pack ? pack.href : '/settings/ai',
      });
    } catch (err) {
      this.logger.warn(
        `[ai-quota] aviso del 80 % del chat de la web: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Aviso (una vez al mes) de que el chat no responde: va con su clave y no hay ninguna. */
  private async notifyWebNoKey(tenantId: string, month: string): Promise<void> {
    try {
      const claimed = await this.admin.tenant.updateMany({
        where: {
          id: tenantId,
          OR: [{ webChatKeyNotified: null }, { webChatKeyNotified: { not: month } }],
        },
        data: { webChatKeyNotified: month },
      });
      if (claimed.count === 0) return;
      await this.notifications.create(tenantId, {
        type: 'ai.web_chat_key_missing',
        title: 'El chat de tu web no responde: falta tu clave de IA',
        body: 'Tu asistente IA funciona con tu propia clave y no hay ninguna guardada (o no se puede leer). Hasta que la pongas, los visitantes verán tu teléfono, WhatsApp y el formulario de contacto.',
        link: '/settings/ai',
      });
    } catch (err) {
      this.logger.warn(
        `[ai-quota] aviso de clave del chat de la web: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Aviso (una vez al mes) de que el chat de la web gastó sus respuestas. */
  private async notifyWebLimit(
    tenantId: string,
    month: string,
    limit: number,
    tenant: { mode: AiKeyMode; planSlug: string | null },
  ): Promise<void> {
    try {
      const claimed = await this.admin.tenant.updateMany({
        where: {
          id: tenantId,
          OR: [{ webChatLimitNotified: null }, { webChatLimitNotified: { not: month } }],
        },
        data: { webChatLimitNotified: month },
      });
      if (claimed.count === 0) return;
      const pack = await this.webPackOffer(tenantId, tenant, limit);
      await this.notifications.create(tenantId, {
        type: 'ai.web_chat_limit_reached',
        title: 'El chat de tu web ha gastado sus respuestas del mes',
        body: `Ha respondido ${limit} veces este mes. Hasta el mes que viene, los visitantes verán tu teléfono, WhatsApp y el formulario de contacto. ${
          pack ? `${pack.text} ` : ''
        }Con tu propia clave de IA seguiría respondiendo.`,
        link: pack ? pack.href : '/settings/ai',
      });
    } catch (err) {
      this.logger.warn(
        `[ai-quota] aviso del chat de la web: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Reserva una consulta antes de llamar al modelo: 429 si el tenant gastó las
   * del mes o la persona (usuario del equipo o inquilino del área de clientes)
   * las de hoy. El recuento y la reserva van con un bloqueo por tenant, así que
   * dos preguntas a la vez no se cuelan en la última. Con clave propia: en modo
   * `own` siempre va con ella; en `platform`, al gastar el límite (o si la
   * plataforma no tiene clave) sigue con ella en vez de cortar (esas no
   * cuentan). Sin ninguna clave, 503 sin gastar nada. Avisa al equipo al pasar del 80 %
   * y al llegar al límite. Devuelve la reserva, para `release` si la llamada al
   * modelo falla.
   */
  async reserve(args: {
    tenantId: string;
    feature: string;
    model: string;
    userId?: string | null;
    customerId?: string | null;
  }): Promise<AiReservation> {
    const { tenantId } = args;
    const portal = !!args.customerId;
    const month = currentMonth();
    const tenant = await this.tenantInfo(tenantId);
    const own = this.ownKeyOf(tenantId, tenant);
    const ownRow = {
      tenantId,
      userId: args.userId ?? null,
      customerId: args.customerId ?? null,
      feature: args.feature,
      countsAsQuery: true,
      ownKey: true,
    };
    if (tenant.mode === 'own' && !own) {
      throw new ServiceUnavailableException({
        code: 'ai_own_key_missing',
        message: portal
          ? 'El asistente no está disponible ahora. Escríbenos en «Mensajes».'
          : 'El asistente usa vuestra propia clave de IA y no hay ninguna guardada. Añádela en Configuración → Asistente IA.',
      });
    }
    if (tenant.mode === 'own' || !this.settings.platformReady) {
      if (!own) {
        throw aiNotConfigured(
          portal
            ? 'El asistente no está disponible ahora. Escríbenos en «Mensajes».'
            : 'La IA no está configurada.',
        );
      }
      const row = await this.admin.aiUsageEvent.create({
        data: { ...ownRow, model: own.model },
        select: { id: true },
      });
      return { id: row.id, ownKey: own };
    }
    if (await this.capReached()) {
      if (!own) {
        // Al tenant no se le habla del gasto de la plataforma.
        throw new ServiceUnavailableException({
          code: 'ai_spend_cap_reached',
          message: portal
            ? 'El asistente no está disponible ahora. Escríbenos en «Mensajes».'
            : 'El asistente IA no está disponible ahora mismo. Inténtalo más adelante o escribe a soporte.',
        });
      }
      const row = await this.admin.aiUsageEvent.create({
        data: { ...ownRow, model: own.model },
        select: { id: true },
      });
      return { id: row.id, ownKey: own };
    }
    const extra = await this.extraQueries(tenantId);
    const { dailyUserLimit, portalDailyLimit } = this.settings.limits;
    const limit = this.monthlyLimit(tenant, extra);
    const dailyLimit = portal ? portalDailyLimit : dailyUserLimit;
    const dayStart = zonedDayStart(todayIn(tenant.timezone), tenant.timezone);
    const person = portal
      ? { customerId: args.customerId! }
      : args.userId
        ? { userId: args.userId }
        : null;

    const outcome = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), ${AI_QUOTA_LOCK}::int4)`;
      const used = await tx.aiUsageEvent.count({
        where: { tenantId, ...PLATFORM_QUERY, createdAt: { gte: month.start } },
      });
      let over: 'month' | 'day' | null = limit !== null && used >= limit ? 'month' : null;
      if (!over && person && dailyLimit !== null) {
        const today = await tx.aiUsageEvent.count({
          where: { tenantId, ...person, ...PLATFORM_QUERY, createdAt: { gte: dayStart } },
        });
        if (today >= dailyLimit) over = 'day';
      }
      if (over) {
        // Con su clave sigue respondiendo (esas consultas no cuentan).
        if (!own) {
          return over === 'month'
            ? { kind: 'month' as const, used }
            : { kind: 'day' as const, used };
        }
        const row = await tx.aiUsageEvent.create({
          data: { ...ownRow, model: own.model },
          select: { id: true },
        });
        return { kind: 'own' as const, used, id: row.id, overMonth: over === 'month' };
      }
      const row = await tx.aiUsageEvent.create({
        data: {
          tenantId,
          userId: args.userId ?? null,
          customerId: args.customerId ?? null,
          feature: args.feature,
          model: args.model,
          countsAsQuery: true,
        },
        select: { id: true },
      });
      return { kind: 'ok' as const, used: used + 1, id: row.id };
    });
    if (outcome.kind === 'own') {
      if (outcome.overMonth && limit) {
        void this.notify(tenantId, { month: month.key, used: outcome.used, limit }, 100, true);
      }
      return { id: outcome.id, ownKey: own };
    }

    const [y, m] = month.key.split('-').map(Number) as [number, number];
    const resetsOn = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    // Con el límite a 0 está bloqueado: no se avisa de que «se ha gastado».
    const notice = limit ? { month: month.key, used: outcome.used, limit } : null;
    if (outcome.kind === 'month') {
      if (notice) void this.notify(tenantId, notice, 100);
      throw new HttpException(
        portal
          ? {
              code: 'ai_monthly_limit_reached',
              message: 'El asistente no está disponible ahora. Escríbenos en «Mensajes».',
            }
          : {
              code: 'ai_monthly_limit_reached',
              message:
                limit === 0
                  ? 'El asistente IA está bloqueado para tu negocio. Escribe a soporte si lo necesitas.'
                  : `Has usado las ${limit} consultas del asistente de este mes. Amplíalas con el extra «IA ampliada» en Configuración → Suscripción, o espera al ${resetsOn.split('-').reverse().join('/')}.`,
              details: { used: outcome.used, limit, resetsOn },
            },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (outcome.kind === 'day') {
      throw new HttpException(
        portal
          ? {
              code: 'ai_daily_limit_reached',
              message:
                dailyLimit === 0
                  ? 'El asistente no está disponible ahora. Escríbenos en «Mensajes».'
                  : 'Has hecho muchas preguntas hoy. Mañana podrás seguir, o escríbenos en «Mensajes».',
            }
          : {
              code: 'ai_daily_limit_reached',
              message:
                dailyLimit === 0
                  ? 'Las consultas al asistente están bloqueadas.'
                  : `Has hecho las ${dailyLimit} consultas que se permiten al día por persona. Mañana podrás seguir.`,
              details: { dailyLimit },
            },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (notice && outcome.used >= notice.limit) void this.notify(tenantId, notice, 100, !!own);
    else if (notice && outcome.used >= Math.ceil(notice.limit * AI_LIMIT_WARNING_RATIO)) {
      void this.notify(tenantId, notice, 80);
    }
    return { id: outcome.id, ownKey: null };
  }

  /** Devuelve una consulta reservada (la llamada al modelo falló). */
  async release(reservationId: string): Promise<void> {
    await this.admin.aiUsageEvent
      .deleteMany({ where: { id: reservationId, inputTokens: 0, outputTokens: 0 } })
      .catch((err: unknown) =>
        this.logger.warn(
          `[ai-quota] no se pudo devolver la consulta: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /** ¿Puede gastar una consulta? (sin lanzar; para lo que la IA hace sola). */
  async hasRoom(tenantId: string): Promise<boolean> {
    const u = await this.usage(tenantId);
    return u.limit === null || u.used < u.limit;
  }

  private async notify(
    tenantId: string,
    u: { month: string; used: number; limit: number },
    level: 80 | 100,
    usingOwnKey = false,
  ): Promise<void> {
    const mark = `${u.month}:${level}`;
    try {
      // Reserva atómica: un aviso por nivel y mes; el de 100 sustituye al de 80.
      const claimed = await this.admin.tenant.updateMany({
        where: {
          id: tenantId,
          OR: [
            { aiLimitNotified: null },
            { aiLimitNotified: { not: { startsWith: u.month } } },
            ...(level === 100 ? [{ aiLimitNotified: `${u.month}:80` }] : []),
          ],
        },
        data: { aiLimitNotified: mark },
      });
      if (claimed.count === 0) return;
      const title =
        level === 100
          ? 'Has llegado al límite del asistente IA'
          : 'Te queda poco del asistente IA este mes';
      const body =
        level === 100
          ? usingOwnKey
            ? `Se han usado las ${u.limit} consultas del mes. El asistente sigue con vuestra propia clave de IA hasta que empiece el mes que viene.`
            : `Se han usado las ${u.limit} consultas del mes y el asistente no responderá hasta el mes que viene. Puedes ampliarlas con el extra «IA ampliada».`
          : `Llevas ${u.used} de ${u.limit} consultas este mes.`;
      await this.notifications.create(tenantId, {
        type: 'ai.limit',
        title,
        body,
        link: '/settings/saas-billing',
      });
      if (level === 100) await this.emailOwners(tenantId, title, body);
    } catch (err) {
      this.logger.warn(
        `[ai-quota] aviso no enviado: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Correo a los propietarios (al llegar al límite: el asistente deja de responder). */
  private async emailOwners(tenantId: string, title: string, body: string): Promise<void> {
    const [tenant, owners] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      this.admin.user.findMany({
        where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
        select: { email: true },
      }),
    ]);
    if (owners.length === 0) return;
    const text = [
      `Hola, equipo de ${tenant?.name ?? 'tu negocio'}:`,
      '',
      body,
      '',
      `Puedes ampliar las consultas en: ${this.webUrl}/settings/saas-billing`,
      '',
      'Un saludo,',
      'El equipo de TrasterOS',
    ].join('\n');
    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#111;line-height:1.6">${escapeHtml(
      text,
    ).replace(/\n/g, '<br>')}</div>`;
    await this.emailQueue.addBulk(
      owners.map((o) => ({
        name: JOB_EMAIL_SEND,
        data: {
          to: o.email,
          kind: 'staff_notice',
          aboutTenantId: tenantId,
          subject: title,
          html,
          text,
        },
      })),
    );
  }

  /** Ajustes del super admin: límite propio (null = el general) y de quién es la IA. */
  /** Los límites propios de un negocio, para dejar en el registro cómo estaban. */
  async tenantLimits(tenantId: string): Promise<Record<string, unknown>> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { aiMonthlyLimit: true, webChatMonthlyLimit: true, aiMode: true },
    });
    return t
      ? {
          monthlyLimit: t.aiMonthlyLimit,
          webMonthlyLimit: t.webChatMonthlyLimit,
          mode: t.aiMode,
        }
      : {};
  }

  async setTenantLimit(
    tenantId: string,
    input: {
      monthlyLimit?: number | null | undefined;
      webMonthlyLimit?: number | null | undefined;
      mode?: AiKeyMode | undefined;
    },
  ): Promise<AiUsageDto> {
    if (!(await this.tenantInfo(tenantId)).exists) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: {
        ...(input.monthlyLimit !== undefined ? { aiMonthlyLimit: input.monthlyLimit } : {}),
        ...(input.webMonthlyLimit !== undefined
          ? { webChatMonthlyLimit: input.webMonthlyLimit }
          : {}),
        ...(input.mode ? { aiMode: input.mode } : {}),
      },
    });
    return this.usage(tenantId);
  }

  /** Clave propia del tenant (Configuración → Asistente IA). Nunca devuelve la clave. */
  async tenantSettings(tenantId: string): Promise<TenantAiSettingsDto> {
    const t = await this.tenantInfo(tenantId);
    const own = this.ownKeyOf(tenantId, t);
    return {
      mode: t.mode,
      ownKeyConfigured: !!t.ownKeyEncrypted,
      ownKeyLast4: own ? own.apiKey.slice(-4) : null,
      ownModel: t.ownModel,
      defaultModel: DEFAULT_AI_MODEL,
    };
  }

  async updateTenantSettings(
    tenantId: string,
    input: UpdateTenantAiSettingsInput,
  ): Promise<TenantAiSettingsDto> {
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: {
        ...(input.apiKey !== undefined
          ? {
              aiOwnApiKeyEncrypted: input.apiKey
                ? this.crypto.encryptString(input.apiKey, tenantId)
                : null,
            }
          : {}),
        ...(input.model !== undefined ? { aiOwnModel: input.model || null } : {}),
      },
    });
    return this.tenantSettings(tenantId);
  }

  /** La clave propia del tenant (para probarla). */
  async ownKey(tenantId: string): Promise<AiOwnKey | null> {
    return this.ownKeyOf(tenantId, await this.tenantInfo(tenantId));
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
