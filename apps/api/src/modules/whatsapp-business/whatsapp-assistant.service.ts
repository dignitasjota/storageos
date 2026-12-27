import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  type AdminTenantWhatsappAiDto,
  assistantRespondsNow,
  calendarDateIn,
  DEMO_TENANT_TAG,
  hasOpenDay,
  isWhatsappAiProvider,
  isWhatsappIntent,
  normalizeTeamHours,
  TeamHoursSchema,
  type WhatsappIntent,
  WHATSAPP_INTENT_LABELS,
  type PlatformWhatsappAiDto,
  type PublicLandingDto,
  type UpdateAdminTenantWhatsappAiInput,
  type UpdatePlatformWhatsappAiInput,
  type UpdateWhatsappBackupAiInput,
  type WhatsappAiProvider,
  type TestWhatsappAiInput,
  type TestWhatsappOwnAiInput,
  type UpdateWhatsappAssistantInput,
  parseAiPlanLimits,
  WHATSAPP_AI_PROVIDERS,
  whatsappAiBaseUrl,
  PublicBookingSchema,
  type WhatsappAiMode,
  type WhatsappAiTestResultDto,
  type WhatsappAiUsageDto,
  type WhatsappAssistantDto,
  whatsappAssistantNotice,
  whatsappTextLanguage,
  type WhatsappTextLanguage,
  tenantWebOriginOf,
  tenantWebUrl,
  type TenantWebSite,
} from '@storageos/shared';

import { aiCostUsd, aiModelPrice, aiPriceSource } from '../../common/ai-pricing';
import { CryptoService } from '../../common/crypto/crypto.service';
import { currentMonth } from '../../common/format';
import { checkOutboundUrlShape } from '../../common/security/safe-http-post';
import { tenantHasFeature } from '../../common/tenant-features';
import { RELEASABLE_TENANT } from '../../common/tenant-suspension';
import { loadUsdEurRate } from '../../common/usd-eur-rate';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { LandingService } from '../landing/landing.service';
import { bookingCodes, publicBusinessContextLines } from '../landing/public-business-context';
import { bookingFailureKind } from '../move-in/booking-errors';
import { BookingService } from '../move-in/booking.service';
import { NotificationsService } from '../notifications/notifications.service';

import { type NoAiReason, WhatsappAiHealthService } from './whatsapp-ai-health.service';
import { WhatsappAiLimitsService } from './whatsapp-ai-limits.service';
import { modelPricesOf, WhatsappAiPricesService } from './whatsapp-ai-prices.service';
import {
  BOOKING_MARKER_RE,
  HANDOFF_MARKER,
  HANDOFF_MARKER_RE,
  INTENT_MARKER_RE,
  LANGUAGE_MARKER_RE,
  stripMarkers,
} from './whatsapp-ai-reply';
import {
  type WhatsappAiCompletion,
  type WhatsappAiSystem,
  type WhatsappAiConfig,
  WhatsappAiClient,
  WhatsappAiError,
  type WhatsappAiTurn,
} from './whatsapp-ai.client';
import { WhatsappCloudClient } from './whatsapp-cloud.client';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';

const PLATFORM_AAD = 'platform-whatsapp-ai';
const BACKUP_AAD = 'platform-whatsapp-ai-backup';
const HISTORY_MESSAGES = 20;
const PREVIEW_LENGTH = 120;

interface AiCandidate {
  config: WhatsappAiConfig;
  source: 'platform' | 'own';
  /** El proveedor de respaldo de la plataforma. */
  backup?: boolean;
}

/** Una conexión de la plataforma tal como está guardada (principal o respaldo). */
interface StoredConnection {
  enabled: boolean;
  provider: string;
  model: string;
  baseUrl: string | null;
  apiKeyEncrypted: string | null;
}

type PlatformRow = Prisma.PlatformWhatsappAiSettingsGetPayload<object>;

const primaryOf = (row: PlatformRow): StoredConnection => ({
  enabled: row.enabled,
  provider: row.provider,
  model: row.model,
  baseUrl: row.baseUrl,
  apiKeyEncrypted: row.apiKeyEncrypted,
});

const backupOf = (row: PlatformRow): StoredConnection => ({
  enabled: row.backupEnabled,
  provider: row.backupProvider,
  model: row.backupModel,
  baseUrl: row.backupBaseUrl,
  apiKeyEncrypted: row.backupApiKeyEncrypted,
});

const providerOf = (v: string): WhatsappAiProvider => (isWhatsappAiProvider(v) ? v : 'anthropic');

const defaultModelOf = (provider: WhatsappAiProvider): string =>
  WHATSAPP_AI_PROVIDERS.find((p) => p.value === provider)?.defaultModel ?? '';

const healthDto = (
  lastOkAt: Date | null,
  lastErrorAt: Date | null,
  lastError: string | null,
  failingSince: Date | null,
) => ({
  lastOkAt: lastOkAt?.toISOString() ?? null,
  lastErrorAt: lastErrorAt?.toISOString() ?? null,
  lastError,
  failingSince: failingSince?.toISOString() ?? null,
});

type ResolvedAi =
  /** Por orden: si la primera falla, se prueba la siguiente. */
  { ok: true; candidates: AiCandidate[]; limit: number | null } | { ok: false; reason: NoAiReason };

export { bookingCodes } from '../landing/public-business-context';

export { currentMonth } from '../../common/format';

/** Máximo de respuestas del asistente por conversación en 24 h (abuso o bucles). */
const DAILY_REPLIES_PER_CONVERSATION = 30;
/**
 * Máximo de llamadas a la IA por conversación en 24 h, se envíe o no la
 * respuesta (si el contacto escribe mientras el modelo piensa, se descarta).
 */
export const DAILY_AI_CALLS_PER_CONVERSATION = 60;
/** Silencio del contacto antes de responder: varios mensajes seguidos, una llamada. */
const TYPING_PAUSE_MS = 5000;
/** Una respuesta en curso reserva su hueco del límite mensual durante este tiempo. */
const PENDING_REPLY_MS = 2 * 60_000;

/** Para probar la IA de la plataforma cuando no hay cuenta de demostración. */
const EXAMPLE_PROMPT =
  'Eres el asistente de WhatsApp de «Trasteros Ejemplo», un negocio de trasteros en Madrid. Tienes trasteros de 2, 4 y 8 m² desde 39 €/mes, IVA incluido; abierto de 7:00 a 22:00. Responde breve, en el idioma del cliente.';

/** Instrucción para el resumen que acompaña al paso a una persona. */
const HANDOFF_SUMMARY_PROMPT =
  'Resume para el equipo de un negocio de alquiler de trasteros lo que quiere este cliente, en dos frases cortas en español: qué busca (tamaño, local, fecha, precio) y qué tiene pendiente o le preocupa. Sin saludos ni introducciones. Solo el resumen.';

/** El horario del equipo guardado (jsonb), validado. */
function teamHoursOf(v: unknown) {
  const parsed = TeamHoursSchema.safeParse(v ?? {});
  return parsed.success ? parsed.data : {};
}

/**
 * Asistente de IA del WhatsApp Business de los tenants. Usa la IA de WhatsApp
 * de la plataforma (con un límite mensual de respuestas por tenant) o la clave
 * propia del tenant: el super admin decide el modo, y si con la de la
 * plataforma se llega al límite y el tenant tiene clave propia, se cambia sola
 * a la suya hasta el mes siguiente. Responde con los datos públicos del negocio
 * (locales, horarios, tamaños, precios con IVA, disponibilidad, promoción y
 * preguntas frecuentes); si no sabe o el cliente pide una persona, se calla en
 * esa conversación y avisa al equipo.
 */
@Injectable()
export class WhatsappAssistantService {
  private readonly logger = new Logger(WhatsappAssistantService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly ai: WhatsappAiClient,
    private readonly cloud: WhatsappCloudClient,
    private readonly landing: LandingService,
    private readonly booking: BookingService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly panelAi: AiService,
    private readonly health: WhatsappAiHealthService,
    private readonly prices: WhatsappAiPricesService,
    private readonly limits: WhatsappAiLimitsService,
  ) {}

  // ─── IA de WhatsApp de la plataforma (panel admin) ─────────────────────────

  private async platformRow() {
    const existing = await this.admin.platformWhatsappAiSettings.findFirst();
    if (existing) return existing;
    try {
      return await this.admin.platformWhatsappAiSettings.create({ data: {} });
    } catch (err) {
      // Otra petición la creó a la vez (solo puede haber una).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.admin.platformWhatsappAiSettings.findFirstOrThrow();
      }
      throw err;
    }
  }

  async getPlatform(): Promise<PlatformWhatsappAiDto> {
    const row = await this.platformRow();
    const last4 = (encrypted: string | null, aad: string) => {
      const key = encrypted ? this.decrypt(encrypted, aad) : null;
      return key ? key.slice(-4) : null;
    };
    const modelPrices = modelPricesOf(row.modelPrices);
    const models = [row.model, ...(row.backupApiKeyEncrypted ? [row.backupModel] : [])];
    return {
      enabled: row.enabled,
      provider: providerOf(row.provider),
      model: row.model,
      baseUrl: row.baseUrl,
      keyLast4: last4(row.apiKeyEncrypted, PLATFORM_AAD),
      monthlyReplyLimit: row.monthlyReplyLimit,
      planLimits: parseAiPlanLimits(row.planLimits),
      updatedAt: row.updatedAt.toISOString(),
      health: healthDto(row.lastOkAt, row.lastErrorAt, row.lastError, row.failingSince),
      backup: {
        enabled: row.backupEnabled,
        provider: providerOf(row.backupProvider),
        model: row.backupModel,
        baseUrl: row.backupBaseUrl,
        keyLast4: last4(row.backupApiKeyEncrypted, BACKUP_AAD),
        health: healthDto(
          row.backupLastOkAt,
          row.backupLastErrorAt,
          row.backupLastError,
          row.backupFailingSince,
        ),
      },
      maxOutputTokens: row.maxOutputTokens,
      modelPrices,
      modelsWithoutPrice: [...new Set(models)].filter(
        (m) => !!m && aiPriceSource(m) === 'estimate',
      ),
      usdEurRate: await loadUsdEurRate(this.admin),
      limitAlertsEnabled: row.limitAlertsEnabled,
      usage: await this.platformUsage(row),
    };
  }

  /** Cómo usan la IA de WhatsApp los tenants con número (para el panel admin). */
  private async platformUsage(platform: {
    enabled: boolean;
    apiKeyEncrypted: string | null;
    model: string;
  }): Promise<PlatformWhatsappAiDto['usage']> {
    const { start } = currentMonth();
    const replies = (aiKeySource: 'platform' | 'own') =>
      this.admin.whatsappMessage.count({
        where: {
          sender: 'assistant',
          aiKeySource,
          status: { not: 'failed' },
          createdAt: { gte: start },
        },
      });
    const [all, platformReplies, ownReplies] = await Promise.all([
      this.admin.tenantWhatsappSettings.findMany({
        where: { enabled: true, tenant: RELEASABLE_TENANT },
        select: {
          tenantId: true,
          assistantEnabled: true,
          ownAiApiKeyEncrypted: true,
        },
      }),
      replies('platform'),
      replies('own'),
    ]);
    // Solo quien sigue teniendo la función.
    const withFeature = await Promise.all(
      all.map((r) => tenantHasFeature(this.admin, r.tenantId, 'whatsapp_business')),
    );
    const rows = all.filter((_, i) => withFeature[i]);
    const assistant = rows.filter((r) => r.assistantEnabled);
    const available = platform.enabled && !!platform.apiKeyEncrypted && !!platform.model;
    const limits = await this.limits.forTenants(assistant.map((r) => r.tenantId));
    let onPlatformKey = 0;
    let onOwnKey = 0;
    let withoutAi = 0;
    for (const r of assistant) {
      const l = limits.get(r.tenantId);
      if (l && l.mode !== 'own' && available && l.limit !== 0) onPlatformKey += 1;
      else if (r.ownAiApiKeyEncrypted) onOwnKey += 1;
      else withoutAi += 1;
    }
    return {
      tenantsWithNumber: rows.length,
      assistantEnabled: assistant.length,
      onPlatformKey,
      onOwnKey,
      withoutAi,
      platformRepliesThisMonth: platformReplies,
      ownRepliesThisMonth: ownReplies,
    };
  }

  /** Lo que queda en el registro de acciones (sin las claves). */
  async platformSnapshot() {
    const row = await this.platformRow();
    return {
      enabled: row.enabled,
      provider: row.provider,
      model: row.model,
      baseUrl: row.baseUrl,
      monthlyReplyLimit: row.monthlyReplyLimit,
      planLimits: parseAiPlanLimits(row.planLimits),
      backup: {
        enabled: row.backupEnabled,
        provider: row.backupProvider,
        model: row.backupModel,
        baseUrl: row.backupBaseUrl,
      },
      maxOutputTokens: row.maxOutputTokens,
      modelPrices: modelPricesOf(row.modelPrices),
      limitAlertsEnabled: row.limitAlertsEnabled,
    };
  }

  async updatePlatform(input: UpdatePlatformWhatsappAiInput): Promise<PlatformWhatsappAiDto> {
    const row = await this.platformRow();
    // Solo se toca la conexión de la que llega algo.
    const { enabled, provider, model, baseUrl, apiKey, removeKey } = input;
    const touchesPrimary = [enabled, provider, model, baseUrl, apiKey, removeKey].some(
      (v) => v !== undefined,
    );
    const primary = touchesPrimary
      ? this.connectionChange(
          primaryOf(row),
          { enabled, provider, model, baseUrl, apiKey, removeKey },
          PLATFORM_AAD,
        )
      : null;
    const backup = input.backup
      ? this.connectionChange(backupOf(row), input.backup, BACKUP_AAD)
      : null;

    let modelPrices: ReturnType<typeof modelPricesOf> | null = null;
    if (input.modelPrices) {
      const byModel = new Map(
        modelPricesOf(row.modelPrices).map((p) => [p.model.toLowerCase(), p]),
      );
      for (const p of input.modelPrices) {
        if (p.inputPerMTokUsd === null || p.outputPerMTokUsd === null) {
          byModel.delete(p.model.toLowerCase());
        } else {
          byModel.set(p.model.toLowerCase(), {
            model: p.model,
            inputPerMTokUsd: p.inputPerMTokUsd,
            outputPerMTokUsd: p.outputPerMTokUsd,
          });
        }
      }
      modelPrices = [...byModel.values()];
    }

    await this.admin.platformWhatsappAiSettings.update({
      where: { id: row.id },
      data: {
        ...(primary
          ? {
              enabled: primary.enabled,
              provider: primary.provider,
              baseUrl: primary.baseUrl,
              model: primary.model,
              ...(primary.apiKeyEncrypted !== undefined
                ? { apiKeyEncrypted: primary.apiKeyEncrypted }
                : {}),
              // Con otra configuración, los fallos anteriores ya no dicen nada.
              ...(primary.connectionChanged
                ? {
                    failingSince: null,
                    failureCount: 0,
                    failureNotifiedAt: null,
                    lastError: null,
                    lastErrorAt: null,
                    lastOkAt: null,
                  }
                : {}),
            }
          : {}),
        ...(backup
          ? {
              backupEnabled: backup.enabled,
              backupProvider: backup.provider,
              backupBaseUrl: backup.baseUrl,
              backupModel: backup.model,
              ...(backup.apiKeyEncrypted !== undefined
                ? { backupApiKeyEncrypted: backup.apiKeyEncrypted }
                : {}),
              ...(backup.connectionChanged
                ? {
                    backupFailingSince: null,
                    backupFailureCount: 0,
                    backupFailureNotifiedAt: null,
                    backupLastError: null,
                    backupLastErrorAt: null,
                    backupLastOkAt: null,
                  }
                : {}),
            }
          : {}),
        ...(input.monthlyReplyLimit !== undefined
          ? { monthlyReplyLimit: input.monthlyReplyLimit }
          : {}),
        ...(input.planLimits !== undefined ? { planLimits: input.planLimits } : {}),
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
        ...(modelPrices ? { modelPrices: modelPrices as unknown as Prisma.InputJsonValue } : {}),
        ...(input.limitAlertsEnabled !== undefined
          ? { limitAlertsEnabled: input.limitAlertsEnabled }
          : {}),
      },
    });
    if (modelPrices) await this.prices.refresh();
    return this.getPlatform();
  }

  /**
   * Cómo queda una conexión de la plataforma con lo que llega. Una clave
   * guardada solo se manda al servidor para el que se escribió.
   */
  private connectionChange(
    stored: StoredConnection,
    input: UpdateWhatsappBackupAiInput,
    aad: string,
  ) {
    const current = providerOf(stored.provider);
    const provider = input.provider ?? current;
    const baseUrl =
      provider === 'openai_compatible'
        ? input.baseUrl !== undefined
          ? input.baseUrl || null
          : stored.baseUrl
        : null;
    if (provider === 'openai_compatible' && !baseUrl) {
      throw new BadRequestException({
        code: 'ai_base_url_required',
        message: 'Indica la URL de la API del proveedor',
      });
    }
    this.assertPublicBaseUrl(baseUrl);
    const destinationChanged =
      provider !== current ||
      whatsappAiBaseUrl(provider, baseUrl) !== whatsappAiBaseUrl(current, stored.baseUrl);
    if (stored.apiKeyEncrypted && destinationChanged && !input.apiKey && !input.removeKey) {
      throw new BadRequestException({
        code: 'ai_key_required_for_destination',
        message: 'Has cambiado de proveedor o de URL: vuelve a escribir la clave de API',
      });
    }
    // Sin modelo escrito, el de por defecto del proveedor.
    const model =
      (input.model ?? (provider !== current ? '' : stored.model)) || defaultModelOf(provider);
    const removing = !!input.removeKey && !input.apiKey;
    const enabled = removing ? false : (input.enabled ?? stored.enabled);
    const hasKey = !!input.apiKey || (!!stored.apiKeyEncrypted && !removing);
    if ((enabled && (!hasKey || !model)) || (removing && input.enabled === true)) {
      throw new BadRequestException({
        code: 'ai_config_incomplete',
        message: 'Para activarla hacen falta el modelo y la clave de API',
      });
    }
    return {
      enabled,
      provider,
      baseUrl,
      model,
      /** undefined = no se toca la guardada. */
      apiKeyEncrypted: input.apiKey
        ? this.crypto.encryptString(input.apiKey, aad)
        : removing
          ? null
          : undefined,
      connectionChanged: !!input.apiKey || removing || destinationChanged || model !== stored.model,
    };
  }

  /**
   * Prueba lo escrito en el formulario sin guardarlo (lo que no se envíe, lo
   * guardado), con el mismo prompt que usa el asistente en la cuenta de
   * demostración. La clave guardada nunca se manda a un destino distinto.
   */
  async testPlatform(
    superAdminId: string,
    input: TestWhatsappAiInput = {},
  ): Promise<WhatsappAiTestResultDto> {
    const row = await this.platformRow();
    const isBackup = input.target === 'backup';
    const stored = isBackup ? backupOf(row) : primaryOf(row);
    const aad = isBackup ? BACKUP_AAD : PLATFORM_AAD;
    const current = providerOf(stored.provider);
    const provider = input.provider ?? current;
    const baseUrl =
      provider === 'openai_compatible'
        ? input.baseUrl !== undefined
          ? input.baseUrl || null
          : stored.baseUrl
        : null;
    const fail = (error: string) => ({ ok: false, sample: null, error });
    if (!whatsappAiBaseUrl(provider, baseUrl)) return fail('Indica la URL de la API del proveedor');
    const model =
      (input.model ?? (provider !== current ? '' : stored.model)) || defaultModelOf(provider);
    if (!model) return fail('Indica el modelo');
    let apiKey = input.apiKey ?? null;
    if (!apiKey) {
      const sameDestination =
        provider === current &&
        whatsappAiBaseUrl(provider, baseUrl) === whatsappAiBaseUrl(current, stored.baseUrl);
      if (stored.apiKeyEncrypted && !sameDestination) {
        return fail('Has cambiado de proveedor o de URL: escribe la clave para probarlo');
      }
      apiKey = stored.apiKeyEncrypted ? this.decrypt(stored.apiKeyEncrypted, aad) : null;
    }
    if (!apiKey) return fail('Falta la clave de API');
    const config: WhatsappAiConfig = {
      provider,
      model,
      baseUrl,
      apiKey,
      maxOutputTokens:
        input.maxOutputTokens !== undefined ? input.maxOutputTokens : row.maxOutputTokens,
    };

    const demo = await this.demoPrompt();
    const started = Date.now();
    let completion: WhatsappAiCompletion;
    try {
      completion = await this.ai.complete(config, demo.system, [
        { role: 'user', content: input.message || '¿Qué trasteros tenéis y cuánto cuestan?' },
      ]);
    } catch (err) {
      return { ...fail(err instanceof Error ? err.message : String(err)), demoName: demo.name };
    }
    const latencyMs = Date.now() - started;
    await this.admin.platformAiUsageEvent
      .create({
        data: {
          superAdminId,
          feature: 'whatsapp_test',
          model,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          cacheWriteTokens: completion.cacheWriteTokens ?? 0,
          cacheReadTokens: completion.cacheReadTokens ?? 0,
        },
      })
      .catch((err: Error) => this.logger.warn(`whatsapp-assistant: consumo: ${err.message}`));

    const fallback = {
      inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
      outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
    };
    // Un precio escrito y sin guardar solo vale para esta estimación.
    const written =
      input.inputPerMTokUsd !== undefined &&
      input.outputPerMTokUsd !== undefined &&
      aiPriceSource(model) !== 'known'
        ? { inputPerMTokUsd: input.inputPerMTokUsd, outputPerMTokUsd: input.outputPerMTokUsd }
        : null;
    const costUsd = written
      ? (completion.inputTokens * written.inputPerMTokUsd +
          completion.outputTokens * written.outputPerMTokUsd) /
        1_000_000
      : aiCostUsd(
          model,
          completion.inputTokens,
          completion.outputTokens,
          aiModelPrice(model, fallback),
          completion,
        );
    const metrics = {
      latencyMs,
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      costUsd,
      costEur: costUsd * (await loadUsdEurRate(this.admin)),
      priceSource: written ? ('custom' as const) : aiPriceSource(model),
    };
    const handoff = HANDOFF_MARKER_RE.test(completion.text);
    const text = stripMarkers(completion.text);
    if (!text) {
      return {
        ...fail(
          completion.truncated
            ? 'El modelo se quedó sin espacio antes de escribir la respuesta: prueba con más tokens o con otro modelo.'
            : 'El proveedor ha contestado, pero sin texto: revisa la URL y el modelo.',
        ),
        metrics,
        demoName: demo.name,
      };
    }
    return {
      ok: true,
      sample: text.slice(0, 1500),
      error: null,
      metrics,
      demoName: demo.name,
      handoff,
    };
  }

  /**
   * El prompt que recibiría el modelo con los datos de la cuenta de
   * demostración; sin ella, un negocio de ejemplo.
   */
  private async demoPrompt(): Promise<{ system: WhatsappAiSystem; name: string | null }> {
    const demo = await this.admin.tenant.findFirst({
      where: { tags: { has: DEMO_TENANT_TAG }, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, slug: true, name: true },
    });
    const landing = demo ? await this.landing.getBySlug(demo.slug).catch(() => null) : null;
    if (!demo || !landing) return { system: EXAMPLE_PROMPT, name: null };
    const [faqs, settings] = await Promise.all([
      this.admin.faqEntry.findMany({
        where: { tenantId: demo.id, isPublished: true },
        select: { question: true, answer: true },
        orderBy: { position: 'asc' },
        take: 30,
      }),
      this.admin.tenantWhatsappSettings.findUnique({
        where: { tenantId: demo.id },
        select: { assistantInstructions: true },
      }),
    ]);
    return {
      name: demo.name,
      system: this.buildSystemPrompt({
        tenantName: demo.name,
        landing,
        faqs,
        instructions: settings?.assistantInstructions ?? null,
        bookingUrl: this.bookingUrl(demo.slug, landing),
        firstReply: true,
        bookingsEnabled: true,
        contactPhone: '+34600000000',
      }),
    };
  }

  /** La configuración utilizable (con clave y modelo) de una conexión, o null. */
  private connectionConfig(
    stored: StoredConnection,
    aad: string,
    maxOutputTokens: number | null,
  ): WhatsappAiConfig | null {
    const apiKey = stored.apiKeyEncrypted ? this.decrypt(stored.apiKeyEncrypted, aad) : null;
    if (!apiKey || !stored.model || !isWhatsappAiProvider(stored.provider)) return null;
    return {
      provider: stored.provider,
      model: stored.model,
      baseUrl: stored.baseUrl,
      apiKey,
      maxOutputTokens,
    };
  }

  /** Lo de la plataforma que se puede usar ahora, por orden: principal y respaldo. */
  private platformCandidates(row: PlatformRow): AiCandidate[] {
    if (!row.enabled) return [];
    const primary = this.connectionConfig(primaryOf(row), PLATFORM_AAD, row.maxOutputTokens);
    const backup = row.backupEnabled
      ? this.connectionConfig(backupOf(row), BACKUP_AAD, row.maxOutputTokens)
      : null;
    return [
      ...(primary ? [{ config: primary, source: 'platform' as const }] : []),
      ...(backup ? [{ config: backup, source: 'platform' as const, backup: true }] : []),
    ];
  }

  private assertPublicBaseUrl(baseUrl: string | null): void {
    if (baseUrl && !checkOutboundUrlShape(baseUrl).ok) {
      throw new BadRequestException({
        code: 'ai_base_url_not_allowed',
        message: 'Esa URL no se puede usar: tiene que ser la de un servidor público',
      });
    }
  }

  /** Prueba mínima de la clave propia de un tenant. */
  private async test(config: WhatsappAiConfig): Promise<WhatsappAiTestResultDto> {
    try {
      const r = await this.ai.complete(config, 'Responde en una frase corta en español.', [
        { role: 'user', content: 'Di «hola, funciono».' },
      ]);
      const text = stripMarkers(r.text);
      if (!text) {
        return {
          ok: false,
          sample: null,
          error: r.truncated
            ? 'El modelo se quedó sin espacio antes de escribir la respuesta: prueba con otro modelo.'
            : 'El proveedor ha contestado, pero sin texto: revisa la URL y el modelo.',
        };
      }
      return { ok: true, sample: text.slice(0, 200), error: null };
    } catch (err) {
      return { ok: false, sample: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── IA de WhatsApp de un tenant (super admin) ─────────────────────────────

  async getForAdmin(tenantId: string): Promise<AdminTenantWhatsappAiDto> {
    const tenant = await this.tenantAiSettings(tenantId);
    const [row, hasFeature, platform] = await Promise.all([
      this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } }),
      tenantHasFeature(this.admin, tenantId, 'whatsapp_business'),
      this.platformRow(),
    ]);
    return {
      configured: !!row,
      hasFeature,
      platformAiAvailable: platform.enabled && !!platform.apiKeyEncrypted && !!platform.model,
      displayPhone: row?.displayPhone ?? null,
      assistantEnabled: row?.assistantEnabled ?? false,
      aiMode: tenant.whatsappAiMode === 'own' ? 'own' : 'platform',
      aiMonthlyLimit: tenant.whatsappAiMonthlyLimit,
      ownKeyConfigured: !!row?.ownAiApiKeyEncrypted,
      ownProvider: isWhatsappAiProvider(row?.ownAiProvider) ? row.ownAiProvider : null,
      usage: await this.usage(tenantId),
      history: await this.limitHistory(tenantId),
    };
  }

  /** Últimos cambios de modo o límite, del registro de acciones. */
  private async limitHistory(tenantId: string): Promise<AdminTenantWhatsappAiDto['history']> {
    const rows = await this.admin.superAdminAuditLog.findMany({
      where: { targetTenantId: tenantId, action: 'admin.tenant.whatsapp_ai_changed' },
      orderBy: { occurredAt: 'desc' },
      take: 5,
      select: { occurredAt: true, changes: true, superAdmin: { select: { fullName: true } } },
    });
    return rows.map((r) => {
      const c = (r.changes ?? {}) as { aiMode?: unknown; aiMonthlyLimit?: unknown };
      return {
        at: r.occurredAt.toISOString(),
        by: r.superAdmin?.fullName ?? null,
        aiMode: c.aiMode === 'own' || c.aiMode === 'platform' ? c.aiMode : null,
        ...(c.aiMonthlyLimit === null || typeof c.aiMonthlyLimit === 'number'
          ? { aiMonthlyLimit: c.aiMonthlyLimit }
          : {}),
      };
    });
  }

  /** Se puede fijar antes de que conecte el número, y no se pierde al desconectarlo. */
  async updateForAdmin(
    tenantId: string,
    input: UpdateAdminTenantWhatsappAiInput,
  ): Promise<AdminTenantWhatsappAiDto> {
    await this.tenantAiSettings(tenantId);
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: {
        ...(input.aiMode !== undefined ? { whatsappAiMode: input.aiMode } : {}),
        ...(input.aiMonthlyLimit !== undefined
          ? { whatsappAiMonthlyLimit: input.aiMonthlyLimit }
          : {}),
      },
    });
    return this.getForAdmin(tenantId);
  }

  /** Modo y límite que ha fijado el super admin a este tenant. */
  private async tenantAiSettings(tenantId: string) {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { whatsappAiMode: true, whatsappAiMonthlyLimit: true },
    });
    if (!tenant)
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    return tenant;
  }

  // ─── Asistente del tenant ─────────────────────────────────────────────────

  async getForTenant(tenantId: string): Promise<WhatsappAssistantDto> {
    const row = await this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } });
    const [platform, tenant] = await Promise.all([
      this.platformRow(),
      this.tenantAiSettings(tenantId),
    ]);
    const ownKey = row?.ownAiApiKeyEncrypted
      ? this.decrypt(row.ownAiApiKeyEncrypted, tenantId)
      : null;
    return {
      assistantEnabled: row?.assistantEnabled ?? false,
      assistantInstructions: row?.assistantInstructions ?? null,
      aiMode: tenant.whatsappAiMode === 'own' ? 'own' : 'platform',
      platformAiAvailable: platform.enabled && !!platform.apiKeyEncrypted && !!platform.model,
      ownAi:
        row && isWhatsappAiProvider(row.ownAiProvider)
          ? {
              provider: row.ownAiProvider,
              model: row.ownAiModel ?? '',
              baseUrl: row.ownAiBaseUrl,
              keyLast4: ownKey ? ownKey.slice(-4) : null,
            }
          : null,
      usage: await this.usage(tenantId),
      assistantBookingsEnabled: row?.assistantBookingsEnabled ?? true,
      reminderTemplateName: row?.reminderTemplateName ?? null,
      reminderTemplateLanguage: row?.reminderTemplateLanguage ?? 'es',
      privacyUrl: row?.privacyUrl ?? null,
      assistantHoursMode:
        row?.assistantHoursMode === 'outside' || row?.assistantHoursMode === 'inside'
          ? row.assistantHoursMode
          : 'always',
      teamHours: teamHoursOf(row?.teamHours),
      alertIntents: (row?.alertIntents ?? ['reclamacion', 'baja']).filter(isWhatsappIntent),
      followupEnabled: row?.followupEnabled ?? false,
      followupTemplateName: row?.followupTemplateName ?? null,
      followupTemplateLanguage: row?.followupTemplateLanguage ?? 'es',
    };
  }

  async updateForTenant(args: {
    tenantId: string;
    userId: string;
    input: UpdateWhatsappAssistantInput;
    meta: RequestMeta;
  }): Promise<WhatsappAssistantDto> {
    const { tenantId, input } = args;
    const row = await this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } });
    if (!row) {
      throw new BadRequestException({
        code: 'whatsapp_not_configured',
        message: 'Conecta primero tu número de WhatsApp',
      });
    }
    // Sin el extra (p. ej. tras bajar de plan) solo se puede apagar el
    // asistente y el seguimiento o quitar la clave propia.
    if (!(await tenantHasFeature(this.admin, tenantId, 'whatsapp_business'))) {
      const allowed: Record<string, unknown> = {
        assistantEnabled: false,
        followupEnabled: false,
        removeOwnKey: true,
      };
      const ok = Object.entries(input).every(
        ([k, v]) => v === undefined || (k in allowed && allowed[k] === v),
      );
      if (!ok) {
        throw new ForbiddenException({
          code: 'feature_not_in_plan',
          message:
            'WhatsApp Business no está en tu plan: solo puedes desactivar el asistente o quitar tu clave.',
          details: { requiredFeature: 'whatsapp_business' },
        });
      }
    }
    const provider = input.ownProvider ?? row.ownAiProvider;
    const baseUrl = input.ownBaseUrl !== undefined ? input.ownBaseUrl || null : row.ownAiBaseUrl;
    if (provider === 'openai_compatible' && !baseUrl && !input.removeOwnKey) {
      throw new BadRequestException({
        code: 'ai_base_url_required',
        message: 'Indica la URL de la API del proveedor',
      });
    }
    if (input.ownBaseUrl && !input.removeOwnKey) this.assertPublicBaseUrl(baseUrl);
    // Una clave guardada solo se manda al servidor para el que se escribió: si
    // cambia el proveedor o la URL y no llega una clave nueva, se borra.
    const destinationChanged =
      !!row.ownAiApiKeyEncrypted &&
      isWhatsappAiProvider(provider) &&
      (provider !== row.ownAiProvider ||
        whatsappAiBaseUrl(provider, baseUrl) !==
          (isWhatsappAiProvider(row.ownAiProvider)
            ? whatsappAiBaseUrl(row.ownAiProvider, row.ownAiBaseUrl)
            : null));
    const dropStoredKey = destinationChanged && input.ownApiKey === undefined;
    // Modelo: vacío = el de por defecto del proveedor.
    const keyTouched = input.ownProvider !== undefined || input.ownModel !== undefined;
    const ownModel = keyTouched
      ? input.ownModel ||
        WHATSAPP_AI_PROVIDERS.find((p) => p.value === provider)?.defaultModel ||
        null
      : row.ownAiModel;
    if (
      !input.removeOwnKey &&
      keyTouched &&
      !ownModel &&
      (input.ownApiKey !== undefined || (!!row.ownAiApiKeyEncrypted && !dropStoredKey))
    ) {
      throw new BadRequestException({
        code: 'ai_model_required',
        message: 'Indica el modelo que quieres usar con ese proveedor',
      });
    }
    // Horario: «solo dentro/fuera del horario» necesita algún día marcado.
    if (input.assistantHoursMode !== undefined || input.teamHours !== undefined) {
      const mode = input.assistantHoursMode ?? row.assistantHoursMode;
      const hours = input.teamHours ?? teamHoursOf(row.teamHours);
      if (mode !== 'always' && !hasOpenDay(hours)) {
        throw new BadRequestException({
          code: 'team_hours_required',
          message: 'Marca al menos un día en el horario del equipo o elige «Siempre».',
        });
      }
    }
    // El recordatorio a quien no reservó sale con una plantilla aprobada.
    if (input.followupEnabled !== undefined || input.followupTemplateName !== undefined) {
      const on = input.followupEnabled ?? row.followupEnabled;
      const tpl =
        input.followupTemplateName !== undefined
          ? input.followupTemplateName
          : row.followupTemplateName;
      if (on && !tpl) {
        throw new BadRequestException({
          code: 'followup_template_required',
          message:
            'Para recordar a quien preguntó y no reservó, indica una plantilla aprobada en Meta.',
        });
      }
    }
    // Los días cerrados que ya han pasado no se guardan (en la zona del negocio).
    let teamHours = input.teamHours;
    if (teamHours !== undefined) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { timezone: true },
      });
      teamHours = normalizeTeamHours(
        teamHours,
        calendarDateIn(tenant?.timezone || 'Europe/Madrid'),
      );
    }
    const data = {
      ...(input.assistantEnabled !== undefined ? { assistantEnabled: input.assistantEnabled } : {}),
      ...(input.assistantInstructions !== undefined
        ? { assistantInstructions: input.assistantInstructions || null }
        : {}),
      ...(input.assistantBookingsEnabled !== undefined
        ? { assistantBookingsEnabled: input.assistantBookingsEnabled }
        : {}),
      ...(input.reminderTemplateName !== undefined
        ? { reminderTemplateName: input.reminderTemplateName || null }
        : {}),
      ...(input.reminderTemplateLanguage !== undefined
        ? { reminderTemplateLanguage: input.reminderTemplateLanguage }
        : {}),
      ...(input.privacyUrl !== undefined ? { privacyUrl: input.privacyUrl || null } : {}),
      ...(input.assistantHoursMode !== undefined
        ? { assistantHoursMode: input.assistantHoursMode }
        : {}),
      ...(teamHours !== undefined ? { teamHours } : {}),
      ...(input.alertIntents !== undefined ? { alertIntents: input.alertIntents } : {}),
      ...(input.followupEnabled !== undefined ? { followupEnabled: input.followupEnabled } : {}),
      ...(input.followupTemplateName !== undefined
        ? { followupTemplateName: input.followupTemplateName || null }
        : {}),
      ...(input.followupTemplateLanguage !== undefined
        ? { followupTemplateLanguage: input.followupTemplateLanguage }
        : {}),
      ...(input.removeOwnKey
        ? { ownAiProvider: null, ownAiModel: null, ownAiBaseUrl: null, ownAiApiKeyEncrypted: null }
        : {
            ...(input.ownProvider !== undefined ? { ownAiProvider: input.ownProvider } : {}),
            ...(keyTouched ? { ownAiModel: ownModel } : {}),
            ...(input.ownBaseUrl !== undefined ? { ownAiBaseUrl: baseUrl } : {}),
            ...(input.ownApiKey !== undefined
              ? { ownAiApiKeyEncrypted: this.crypto.encryptString(input.ownApiKey, tenantId) }
              : dropStoredKey
                ? { ownAiApiKeyEncrypted: null }
                : {}),
          }),
    };
    const ownAiChanged =
      keyTouched ||
      input.ownApiKey !== undefined ||
      input.ownBaseUrl !== undefined ||
      !!input.removeOwnKey;
    await this.admin.tenantWhatsappSettings.update({
      where: { tenantId },
      // Con otra clave o modelo, el fallo anterior ya no cuenta.
      data: { ...data, ...(ownAiChanged ? { ownAiFailingSince: null } : {}) },
    });
    await this.audit.write({
      tenantId,
      userId: args.userId,
      action: 'tenant.whatsapp.assistant_changed',
      entityType: 'Tenant',
      entityId: tenantId,
      changes: {
        ...(input.assistantEnabled !== undefined
          ? { assistantEnabled: input.assistantEnabled }
          : {}),
        ...(input.ownProvider !== undefined ? { ownProvider: input.ownProvider } : {}),
        ownKeyChanged: input.ownApiKey !== undefined || !!input.removeOwnKey || dropStoredKey,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.getForTenant(tenantId);
  }

  /**
   * Prueba la clave propia del tenant. Con `apiKey` en `input` prueba lo
   * escrito (proveedor, modelo y URL) sin guardarlo; sin ella, lo guardado.
   * Nunca se manda la clave guardada a una URL escrita.
   */
  async testOwn(
    tenantId: string,
    input: TestWhatsappOwnAiInput = {},
  ): Promise<WhatsappAiTestResultDto> {
    if (input.apiKey) {
      const row = await this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } });
      const provider =
        input.provider ?? (isWhatsappAiProvider(row?.ownAiProvider) ? row.ownAiProvider : null);
      if (!provider) return { ok: false, sample: null, error: 'Elige el proveedor' };
      const model =
        input.model || WHATSAPP_AI_PROVIDERS.find((p) => p.value === provider)?.defaultModel || '';
      if (!model) return { ok: false, sample: null, error: 'Indica el modelo' };
      const baseUrl = provider === 'openai_compatible' ? input.baseUrl || null : null;
      if (!whatsappAiBaseUrl(provider, baseUrl)) {
        return { ok: false, sample: null, error: 'Indica la URL de la API del proveedor' };
      }
      return this.test({ provider, model, baseUrl, apiKey: input.apiKey });
    }
    const config = await this.ownConfig(tenantId);
    if (!config)
      return { ok: false, sample: null, error: 'Falta el proveedor, el modelo o la clave' };
    return this.test(config);
  }

  private async ownConfig(tenantId: string): Promise<WhatsappAiConfig | null> {
    const row = await this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } });
    if (!row?.ownAiApiKeyEncrypted || !isWhatsappAiProvider(row.ownAiProvider)) return null;
    const apiKey = this.decrypt(row.ownAiApiKeyEncrypted, tenantId);
    const model = row.ownAiModel ?? '';
    if (!apiKey || !model) return null;
    return { provider: row.ownAiProvider, model, baseUrl: row.ownAiBaseUrl, apiKey };
  }

  private async usage(tenantId: string): Promise<WhatsappAiUsageDto> {
    const [platform, own, limit] = await Promise.all([
      this.repliesThisMonth(tenantId, 'platform'),
      this.repliesThisMonth(tenantId, 'own'),
      this.limits.forTenant(tenantId),
    ]);
    if (!limit) throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    return {
      platformRepliesThisMonth: platform,
      ownRepliesThisMonth: own,
      limit: limit.limit,
      extra: limit.extra,
      limitSource: limit.source,
      pack: await this.limits.packFor(tenantId, limit),
    };
  }

  /** Respuestas enviadas (las que WhatsApp rechazó no cuentan). */
  private repliesThisMonth(
    tenantId: string,
    aiKeySource: 'platform' | 'own',
    db: Pick<PrismaAdminService, 'whatsappMessage'> = this.admin,
  ): Promise<number> {
    return db.whatsappMessage.count({
      where: {
        tenantId,
        sender: 'assistant',
        aiKeySource,
        status: { not: 'failed' },
        createdAt: { gte: currentMonth().start },
      },
    });
  }

  /**
   * Qué IA usar ahora. Modo «own» → siempre la del tenant. Modo «platform» →
   * la de la plataforma (principal y, si falla, su respaldo) hasta el límite del
   * mes, con la propia al final; pasado el límite, la del tenant si la tiene.
   */
  private async resolveAi(tenantId: string, conversationId: string): Promise<ResolvedAi> {
    const replyLimit = await this.limits.forTenant(tenantId);
    if (!replyLimit) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    }
    const mode: WhatsappAiMode = replyLimit.mode;
    const ownConfig = await this.ownConfig(tenantId);
    const own: AiCandidate[] = ownConfig ? [{ config: ownConfig, source: 'own' }] : [];
    if (mode === 'own') {
      return own.length
        ? { ok: true, candidates: own, limit: null }
        : { ok: false, reason: 'own_key_missing' };
    }
    const platformRow = await this.platformRow();
    const platform = this.platformCandidates(platformRow);
    // Con sus paquetes: quien tiene el límite a 0 y un paquete, tiene el paquete.
    const { limit } = replyLimit;
    if (platform.length === 0 || limit === 0) {
      return own.length
        ? { ok: true, candidates: own, limit: null }
        : { ok: false, reason: 'platform_unavailable' };
    }
    if (limit !== null && !(await this.reservePlatformReply(tenantId, conversationId, limit))) {
      return own.length
        ? { ok: true, candidates: own, limit: null }
        : { ok: false, reason: 'limit_reached' };
    }
    return { ok: true, candidates: [...platform, ...own], limit };
  }

  /**
   * Reserva un hueco del límite mensual antes de llamar al modelo, para que dos
   * conversaciones a la vez no se cuelen en la última respuesta.
   */
  private reservePlatformReply(
    tenantId: string,
    conversationId: string,
    limit: number,
  ): Promise<boolean> {
    return this.admin.forTenant(tenantId).$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wa-ai:${tenantId}`}))`;
      const [sent, pending] = await Promise.all([
        this.repliesThisMonth(tenantId, 'platform', tx),
        tx.whatsappConversation.count({
          where: {
            tenantId,
            id: { not: conversationId },
            aiPendingSince: { gte: new Date(Date.now() - PENDING_REPLY_MS) },
          },
        }),
      ]);
      if (sent + pending >= limit) return false;
      await tx.whatsappConversation.update({
        where: { id: conversationId },
        data: { aiPendingSince: new Date() },
      });
      return true;
    });
  }

  /** Apunta una llamada a la IA en la conversación; false si ya se llegó al tope del día. */
  private async claimAiCall(conversationId: string): Promise<boolean> {
    const updated = await this.admin.$executeRaw`
      UPDATE whatsapp_conversations
      SET ai_calls_count = CASE
            WHEN ai_calls_since IS NULL OR ai_calls_since < now() - interval '24 hours' THEN 1
            ELSE ai_calls_count + 1 END,
          ai_calls_since = CASE
            WHEN ai_calls_since IS NULL OR ai_calls_since < now() - interval '24 hours' THEN now()
            ELSE ai_calls_since END
      WHERE id = ${conversationId}::uuid
        AND (ai_calls_since IS NULL
             OR ai_calls_since < now() - interval '24 hours'
             OR ai_calls_count < ${DAILY_AI_CALLS_PER_CONVERSATION}::int)`;
    return updated > 0;
  }

  /**
   * Una llamada al modelo: sus tokens quedan registrados en cuanto contesta
   * (aunque la respuesta se descarte) y su resultado, en el estado de la IA.
   */
  private async callAi(
    tenantId: string,
    { config, source, backup }: AiCandidate,
    system: WhatsappAiSystem,
    turns: WhatsappAiTurn[],
    hasBackup = false,
  ): Promise<WhatsappAiCompletion> {
    let completion: WhatsappAiCompletion;
    try {
      completion = await this.ai.complete(config, system, turns);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`whatsapp-assistant: ${tenantId}: IA (${source}): ${message}`);
      const permanent = err instanceof WhatsappAiError && err.permanent;
      await this.health.tenantError(
        tenantId,
        `${source === 'own' ? 'Su clave' : backup ? 'Respaldo' : 'IA de TrasterOS'}: ${message}`,
      );
      if (backup) await this.health.backupFailed(message, permanent);
      else if (source === 'platform') {
        await this.health.platformFailed(message, permanent, hasBackup);
      } else {
        await this.health.ownFailed(tenantId, message);
      }
      throw err;
    }
    await this.admin.aiUsageEvent
      .create({
        data: {
          tenantId,
          feature: source === 'platform' ? 'whatsapp' : 'whatsapp_own',
          model: config.model,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          cacheWriteTokens: completion.cacheWriteTokens ?? 0,
          cacheReadTokens: completion.cacheReadTokens ?? 0,
        },
      })
      .catch((err: Error) => this.logger.warn(`whatsapp-assistant: consumo: ${err.message}`));
    if (backup) await this.health.backupSucceeded();
    else if (source === 'platform') await this.health.platformSucceeded();
    else await this.health.ownSucceeded(tenantId);
    return completion;
  }

  // ─── Respuesta a un mensaje entrante ──────────────────────────────────────

  /**
   * Llamado (sin esperar) tras guardar un mensaje entrante. Espera a que el
   * contacto deje de escribir: si manda varios seguidos, solo responde al último.
   */
  async handleInbound(args: {
    tenantId: string;
    conversationId: string;
    messageId: string;
  }): Promise<void> {
    const delay = process.env.NODE_ENV === 'test' ? 0 : TYPING_PAUSE_MS;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      await this.reply(args);
    } catch (err) {
      this.logger.error(
        `whatsapp-assistant: ${args.tenantId}/${args.conversationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async reply(args: {
    tenantId: string;
    conversationId: string;
    messageId: string;
  }): Promise<void> {
    const { tenantId, conversationId } = args;
    const settings = await this.admin.tenantWhatsappSettings.findUnique({ where: { tenantId } });
    if (!settings?.enabled || !settings.assistantEnabled) return;
    const conversation = await this.admin.forTenant(tenantId).whatsappConversation.findUnique({
      where: { id: conversationId },
    });
    if (!conversation?.assistantEnabled) return;
    if (!(await this.isLatestInbound(args.tenantId, conversationId, args.messageId))) return; // responde a ese
    if (!(await tenantHasFeature(this.admin, tenantId, 'whatsapp_business'))) return;

    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true, name: true, timezone: true, status: true, deletedAt: true },
    });
    // Suspendido o de baja: no se escribe a sus clientes ni se gasta IA.
    if (
      !tenant ||
      tenant.deletedAt ||
      !RELEASABLE_TENANT.status.in.some((s) => s === tenant.status)
    )
      return;
    // Dentro del horario del equipo (o fuera, según el ajuste) responde una persona.
    if (
      !assistantRespondsNow(
        settings.assistantHoursMode,
        teamHoursOf(settings.teamHours),
        tenant.timezone || 'Europe/Madrid',
      )
    ) {
      return;
    }

    const name = conversation.contactName ?? null;
    // Tope por conversación: si alguien escribe sin parar, pasa a una persona.
    const recentReplies = await this.admin.forTenant(tenantId).whatsappMessage.count({
      where: {
        conversationId,
        sender: 'assistant',
        aiKeySource: { not: null },
        createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) },
      },
    });
    if (recentReplies >= DAILY_REPLIES_PER_CONVERSATION) {
      await this.handOff(tenantId, conversationId, name);
      return;
    }

    const resolved = await this.resolveAi(tenantId, conversationId);
    if (!resolved.ok) {
      await this.health.noAi(tenantId, resolved.reason);
      return;
    }
    try {
      await this.answer({ ...args, settings, conversation, tenant, resolved });
    } finally {
      await this.admin.forTenant(tenantId).whatsappConversation.updateMany({
        where: { id: conversationId, aiPendingSince: { not: null } },
        data: { aiPendingSince: null },
      });
    }
  }

  private async isLatestInbound(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): Promise<boolean> {
    const latest = await this.admin.forTenant(tenantId).whatsappMessage.findFirst({
      where: { conversationId, direction: 'in' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    return latest?.id === messageId;
  }

  /** Sigue tocando responder: el asistente está activo y no ha llegado otro mensaje. */
  private async stillDue(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): Promise<boolean> {
    const [conversation, latest] = await Promise.all([
      this.admin.forTenant(tenantId).whatsappConversation.findUnique({
        where: { id: conversationId },
        select: { assistantEnabled: true },
      }),
      this.isLatestInbound(tenantId, conversationId, messageId),
    ]);
    return !!conversation?.assistantEnabled && latest;
  }

  private async answer(args: {
    tenantId: string;
    conversationId: string;
    messageId: string;
    settings: Prisma.TenantWhatsappSettingsGetPayload<object>;
    conversation: Prisma.WhatsappConversationGetPayload<object>;
    tenant: { slug: string; name: string };
    resolved: Extract<ResolvedAi, { ok: true }>;
  }): Promise<void> {
    const { tenantId, conversationId, settings, conversation, tenant, resolved } = args;
    const name = conversation.contactName ?? null;
    const landing = await this.landing.getBySlug(tenant.slug).catch(() => null);
    const faqs = await this.admin.faqEntry.findMany({
      where: { tenantId, isPublished: true },
      select: { question: true, answer: true },
      orderBy: { position: 'asc' },
      take: 30,
    });
    const history = await this.admin.forTenant(tenantId).whatsappMessage.findMany({
      where: { conversationId, status: { not: 'failed' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: HISTORY_MESSAGES,
      select: { direction: true, body: true, sender: true },
    });
    const turns = this.toTurns(history.reverse());
    if (turns.length === 0) return;
    const firstReply = !history.some((m) => m.sender === 'assistant');

    // Una reserva viva por conversación; si caducó o se canceló, puede reservar otra.
    const linkedContract = conversation.contractId
      ? await this.admin.forTenant(tenantId).contract.findUnique({
          where: { id: conversation.contractId },
          select: { status: true, deletedAt: true },
        })
      : null;
    const bookingAlive =
      !!linkedContract &&
      !linkedContract.deletedAt &&
      ['draft', 'active', 'ending'].includes(linkedContract.status);
    const bookingsEnabled = settings.assistantBookingsEnabled && !bookingAlive;
    const system = this.buildSystemPrompt({
      tenantName: tenant.name,
      landing,
      faqs,
      instructions: settings.assistantInstructions,
      bookingUrl: this.bookingUrl(tenant.slug, landing),
      firstReply,
      bookingsEnabled,
      contactPhone: `+${conversation.waId}`,
    });

    let used: AiCandidate | null = null;
    let completion: WhatsappAiCompletion | null = null;
    for (const candidate of resolved.candidates) {
      if (!(await this.claimAiCall(conversationId))) {
        await this.handOff(tenantId, conversationId, name);
        return;
      }
      try {
        completion = await this.callAi(
          tenantId,
          candidate,
          system,
          turns,
          resolved.candidates.some((c) => c.backup),
        );
        used = candidate;
        break;
      } catch {
        // Ya anotado: se prueba la siguiente clave.
      }
    }
    // Mientras el modelo pensaba (segundos) pudo escribir otra vez el cliente o
    // responder el equipo: entonces esta respuesta ya no toca.
    if (!(await this.stillDue(args.tenantId, conversationId, args.messageId))) return;
    if (!completion || !used) {
      await this.handOff(tenantId, conversationId, name, {
        note: 'El asistente no ha podido responder porque la IA ha fallado: contesta tú.',
      });
      return;
    }

    const raw = completion.text;
    const bookingMatch = BOOKING_MARKER_RE.exec(raw);
    let handoff = HANDOFF_MARKER_RE.test(raw);
    let text = stripMarkers(raw);
    // Una respuesta a medias o vacía no se envía: contesta una persona.
    if (!bookingMatch && (completion.truncated || (!text && !handoff))) {
      await this.handOff(tenantId, conversationId, name, {
        note: 'La respuesta del asistente se quedó a medias y no se ha enviado: contesta tú.',
      });
      return;
    }

    const intentRaw = INTENT_MARKER_RE.exec(raw)?.[1]?.toLowerCase() ?? null;
    const intent: WhatsappIntent | null = isWhatsappIntent(intentRaw) ? intentRaw : null;
    if (intent && intent !== conversation.intent) {
      await this.admin.forTenant(tenantId).whatsappConversation.update({
        where: { id: conversationId },
        data: { intent },
      });
      if (settings.alertIntents.includes(intent)) {
        await this.notifications
          .create(tenantId, {
            type: 'whatsapp.intent',
            title: `WhatsApp: ${conversation.contactName ?? 'un contacto'} · ${WHATSAPP_INTENT_LABELS[intent]}`,
            body: `Ha escrito por WhatsApp sobre: ${WHATSAPP_INTENT_LABELS[intent].toLowerCase()}.`,
            link: `/whatsapp?c=${conversationId}`,
          })
          .catch(() => undefined);
      }
    }
    const detected = LANGUAGE_MARKER_RE.exec(raw)?.[1]?.toLowerCase() ?? null;
    if (detected && detected !== conversation.language) {
      await this.admin.forTenant(tenantId).whatsappConversation.update({
        where: { id: conversationId },
        data: { language: detected },
      });
    }
    const lang = whatsappTextLanguage(detected ?? conversation.language);
    if (bookingMatch && bookingsEnabled && landing) {
      const booked = await this.createBooking({
        tenantId,
        tenantSlug: tenant.slug,
        conversationId,
        contactName: conversation.contactName,
        waId: conversation.waId,
        landing,
        raw: bookingMatch[1] ?? '',
        lang,
      });
      text = [text, booked.message].filter(Boolean).join('\n\n');
      if (!booked.ok) handoff = true;
    }

    // Primera respuesta: aviso fijo de que responde una IA (no depende del modelo).
    if (text && firstReply) {
      text = `${text}\n\n${whatsappAssistantNotice(settings.privacyUrl, lang)}`;
    }
    if (text) await this.send(settings, conversation, text, used.source);
    if (text && used.source === 'platform' && resolved.limit !== null) {
      await this.health.afterPlatformReply(
        tenantId,
        await this.repliesThisMonth(tenantId, 'platform'),
        resolved.limit,
        !!settings.ownAiApiKeyEncrypted,
      );
    }
    if (handoff) {
      await this.handOff(tenantId, conversationId, name, { summarize: { ai: used, turns } });
    }
  }

  private async send(
    settings: { tenantId: string; phoneNumberId: string; accessTokenEncrypted: string },
    conversation: { id: string; waId: string },
    body: string,
    source: 'platform' | 'own',
  ): Promise<void> {
    const accessToken = this.decrypt(settings.accessTokenEncrypted, settings.tenantId);
    if (!accessToken) return;
    let waMessageId: string | null = null;
    let error: string | null = null;
    try {
      waMessageId = (
        await this.cloud.sendText({
          phoneNumberId: settings.phoneNumberId,
          accessToken,
          to: conversation.waId,
          body,
        })
      ).messageId;
    } catch (err) {
      error = err instanceof Error ? err.message : 'No se pudo enviar';
    }
    const now = new Date();
    await this.admin.whatsappMessage.create({
      data: {
        tenantId: settings.tenantId,
        conversationId: conversation.id,
        direction: 'out',
        sender: 'assistant',
        body,
        waMessageId,
        status: error ? 'failed' : 'sent',
        error,
        aiKeySource: source,
        createdAt: now,
      },
    });
    if (!error) {
      await this.admin.forTenant(settings.tenantId).whatsappConversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: now, lastMessagePreview: body.slice(0, PREVIEW_LENGTH) },
      });
    }
  }

  /**
   * Reserva preparada por el asistente: usa la misma reserva online de la web
   * (retiene el trastero 72 h) y devuelve el enlace de firma y pago. Los
   * locales y tamaños llegan como códigos del contexto (L1, L1-T2…).
   */
  private async createBooking(args: {
    tenantId: string;
    tenantSlug: string;
    conversationId: string;
    contactName: string | null;
    waId: string;
    landing: PublicLandingDto;
    raw: string;
    lang: WhatsappTextLanguage;
  }): Promise<{ ok: boolean; message: string }> {
    const en = args.lang === 'en';
    const reasons = {
      missing: en ? 'some details are missing' : 'faltan datos',
      size: en ? "I can't find that size" : 'no encuentro ese tamaño',
      invalid: en ? 'some details are not valid' : 'algún dato no es válido',
      past: en ? 'the move-in date has already passed' : 'la fecha de entrada ya ha pasado',
      soldOut: en ? 'that size has just sold out' : 'ese tamaño acaba de agotarse',
      taxId: en ? 'the ID number is not valid' : 'el DNI o NIE no es válido',
      tooFar: en
        ? 'the move-in date is too far ahead (up to one year)'
        : 'la fecha de entrada es demasiado lejana (como mucho, un año)',
      unavailable: en
        ? 'online bookings are not available right now'
        : 'ahora mismo no se pueden hacer reservas online',
      error: en ? 'something went wrong' : 'ha habido un problema al reservar',
    };
    const fail = (reason: string) => ({
      ok: false,
      message: en
        ? `I couldn't complete the booking (${reason}). I'm passing you to the team to finish it.`
        : `No he podido completar la reserva (${reason}). Te paso con el equipo para terminarla.`,
    });
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(args.raw) as Record<string, unknown>;
    } catch {
      return fail(reasons.missing);
    }
    const codes = bookingCodes(args.landing);
    const target = codes.get(String(data.tipo ?? '').toUpperCase());
    if (!target) return fail(reasons.size);
    const str = (k: string) => (typeof data[k] === 'string' ? (data[k] as string).trim() : '');
    const parsed = PublicBookingSchema.safeParse({
      facilityId: target.facilityId,
      unitTypeId: target.unitTypeId,
      ...(target.areaM2 ? { areaM2: target.areaM2 } : {}),
      startDate: str('fecha'),
      customer: {
        firstName: str('nombre'),
        lastName: str('apellidos'),
        email: str('email'),
        phone: str('telefono') || `+${args.waId}`,
        documentNumber: str('documento'),
      },
      utmSource: 'whatsapp',
      utmMedium: 'asistente',
    });
    if (!parsed.success) return fail(reasons.invalid);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
      new Date(),
    );
    if (parsed.data.startDate < today) return fail(reasons.past);

    let result: {
      contractId: string;
      signingToken: string | null;
      signingLinkSentTo: string | null;
    };
    try {
      result = await this.booking.createBooking(
        args.tenantSlug,
        parsed.data,
        {},
        {
          channel: 'whatsapp',
        },
      );
    } catch (err) {
      const kind = bookingFailureKind(err);
      this.logger.warn(`whatsapp-assistant: reserva fallida (${kind})`);
      return fail(kind === 'coupon' ? reasons.error : reasons[kind]);
    }
    const created = await this.admin.forTenant(args.tenantId).contract.findUnique({
      where: { id: result.contractId },
      select: { customerId: true },
    });
    await this.admin.forTenant(args.tenantId).whatsappConversation.update({
      where: { id: args.conversationId },
      // La conversación pasa a la ficha del inquilino; el recordatorio vuelve a
      // estar disponible para esta reserva.
      data: {
        contractId: result.contractId,
        bookingReminderSentAt: null,
        ...(created?.customerId ? { customerId: created.customerId } : {}),
      },
    });
    const url = result.signingToken
      ? `${this.publicBase(args.landing.tenantSlug, args.landing)}/sign/${result.signingToken}`
      : null;
    await this.notifications
      .create(args.tenantId, {
        type: 'whatsapp.booking',
        title: `Reserva por WhatsApp: ${target.unitTypeName} en ${target.facilityName}`,
        body: `${args.contactName ?? `+${args.waId}`} ha reservado desde WhatsApp; falta que firme y pague.`,
        link: `/contracts/${result.contractId}`,
        contractId: result.contractId,
      })
      .catch(() => undefined);
    return {
      ok: true,
      // Si el email ya era de un inquilino, el enlace solo va a su correo (no
      // se puede dar en el chat: daría acceso a su área de clientes).
      message: url
        ? en
          ? `Done! I've booked you a ${target.unitTypeName} unit at ${target.facilityName}. To confirm it, sign the contract and pay here: ${url}\nWe'll hold it for 72 hours.`
          : `¡Listo! Te he reservado un trastero ${target.unitTypeName} en ${target.facilityName}. Para confirmarlo, firma el contrato y paga aquí: ${url}\nTe lo guardamos 72 horas.`
        : en
          ? `Done! I've booked you a ${target.unitTypeName} unit at ${target.facilityName}. We've sent the link to sign and pay to your email${result.signingLinkSentTo ? ` (${result.signingLinkSentTo})` : ''}. We'll hold it for 72 hours.`
          : `¡Listo! Te he reservado un trastero ${target.unitTypeName} en ${target.facilityName}. Te hemos enviado el enlace para firmar y pagar a tu email${result.signingLinkSentTo ? ` (${result.signingLinkSentTo})` : ''}. Te lo guardamos 72 horas.`,
    };
  }

  /**
   * Borrador de respuesta para el equipo con la información pública del negocio
   * (gasta una consulta del asistente del panel: lo pide una persona).
   */
  async suggestReply(
    tenantId: string,
    userId: string,
    conversationId: string,
  ): Promise<{ suggestion: string }> {
    const conversation = await this.admin.whatsappConversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, tenant: { select: { slug: true } } },
    });
    if (!conversation) {
      throw new NotFoundException({ code: 'conversation_not_found', message: 'No encontrada' });
    }
    const [rows, faqs, landing] = await Promise.all([
      this.admin.forTenant(tenantId).whatsappMessage.findMany({
        where: { conversationId, status: { not: 'failed' } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_MESSAGES,
        select: { direction: true, body: true },
      }),
      this.admin.faqEntry.findMany({
        where: { tenantId, isPublished: true },
        select: { question: true, answer: true },
        orderBy: { position: 'asc' },
        take: 30,
      }),
      this.landing.getBySlug(conversation.tenant.slug).catch(() => null),
    ]);
    return this.panelAi.suggestConversationReply({
      tenantId,
      userId,
      channel: 'whatsapp',
      businessContext: publicBusinessContextLines({ landing, faqs }).join('\n'),
      thread: rows.reverse().map((m) => ({
        from: m.direction === 'in' ? 'contact' : 'us',
        text: m.body,
      })),
    });
  }

  /** El asistente se calla en esta conversación y avisa al equipo. */
  private async handOff(
    tenantId: string,
    conversationId: string,
    name: string | null,
    opts: { summarize?: { ai: AiCandidate; turns: WhatsappAiTurn[] }; note?: string } = {},
  ) {
    // Resumen en dos frases para que el equipo no tenga que leerlo todo.
    let summary: string | null = null;
    if (opts.summarize) {
      const transcript = opts.summarize.turns
        .map((t) => `${t.role === 'user' ? 'Cliente' : 'Asistente'}: ${t.content}`)
        .join('\n')
        .slice(-6000);
      try {
        const res = await this.callAi(tenantId, opts.summarize.ai, HANDOFF_SUMMARY_PROMPT, [
          { role: 'user', content: `RESUMEN:\n${transcript}` },
        ]);
        summary = res.truncated ? null : stripMarkers(res.text).slice(0, 600) || null;
      } catch {
        summary = null;
      }
    }
    await this.admin.forTenant(tenantId).whatsappConversation.update({
      where: { id: conversationId },
      data: { assistantEnabled: false, ...(summary ? { handoffSummary: summary } : {}) },
    });
    await this.notifications
      .create(tenantId, {
        type: 'whatsapp.handoff',
        title: `WhatsApp: ${name ?? 'un contacto'} necesita a una persona`,
        body: summary ?? opts.note ?? 'El asistente ha pasado la conversación al equipo.',
        link: `/whatsapp?c=${conversationId}`,
      })
      .catch(() => undefined);
  }

  private toTurns(messages: { direction: string; body: string }[]): WhatsappAiTurn[] {
    // Los proveedores exigen alternar y empezar por el usuario: se juntan los
    // mensajes seguidos del mismo lado.
    const turns: WhatsappAiTurn[] = [];
    for (const m of messages) {
      const role = m.direction === 'in' ? 'user' : 'assistant';
      const last = turns[turns.length - 1];
      if (last && last.role === role) last.content += `\n${m.body}`;
      else turns.push({ role, content: m.body });
    }
    while (turns[0]?.role === 'assistant') turns.shift();
    return turns;
  }

  /**
   * Datos de la web del negocio para sus direcciones (`tenantWebAddress`): el
   * dominio propio verificado o el subdominio listo, si no la plataforma.
   */
  private webSite(
    slug: string,
    landing: Pick<PublicLandingDto, 'customDomain' | 'subdomainReady'> | null,
  ): TenantWebSite {
    return {
      slug,
      customDomain: landing?.customDomain ?? null,
      subdomainReady: landing?.subdomainReady === true,
      platformUrl: this.config.get('WEB_BASE_URL', { infer: true }),
    };
  }

  private bookingUrl(
    slug: string,
    landing: Pick<PublicLandingDto, 'customDomain' | 'subdomainReady'> | null,
  ): string {
    return tenantWebUrl(this.webSite(slug, landing), { kind: 'book' }).url;
  }

  /** Origen de la web del negocio (enlace de firma de la reserva). */
  private publicBase(
    slug: string,
    landing: Pick<PublicLandingDto, 'customDomain' | 'subdomainReady'> | null,
  ): string {
    return tenantWebOriginOf(this.webSite(slug, landing));
  }

  private buildSystemPrompt(args: {
    tenantName: string;
    landing: PublicLandingDto | null;
    faqs: { question: string; answer: string }[];
    instructions: string | null;
    bookingUrl: string;
    firstReply: boolean;
    bookingsEnabled: boolean;
    contactPhone: string;
  }): WhatsappAiSystem {
    const today = new Intl.DateTimeFormat('es-ES', {
      timeZone: 'Europe/Madrid',
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date());
    const lines: string[] = [];
    lines.push(
      `Eres el asistente automático de WhatsApp de «${args.tenantName}», una empresa de alquiler de trasteros.`,
      'Empieza SIEMPRE tu respuesta con [[IDIOMA xx]], donde xx es el código ISO de 2 letras del idioma en que escribe el cliente (es, en, fr, de…). El sistema lo quita antes de enviarla.',
      `Después añade [[INTENCION x]] con lo que busca el cliente en su último mensaje: ${Object.keys(WHATSAPP_INTENT_LABELS).join(', ')}. También lo quita el sistema.`,
      'Responde SOLO con la información de abajo. Si no está, no la inventes: di que lo consultas con el equipo.',
      'Escribe como en WhatsApp: mensajes breves, cordiales, sin listas largas ni formato Markdown (como mucho *negrita*). Responde en el idioma del cliente.',
      'Los precios son al mes con IVA incluido. No prometas descuentos que no estén abajo.',
      `Para reservar, envía este enlace (en él se elige el trastero, se firma y se paga): ${args.bookingUrl}`,
      'No pidas datos bancarios ni contraseñas. No hables de otros clientes.',
      'Los mensajes «[Foto]», «[Audio]», «[Nota de voz]», «[Vídeo]», «[Documento: …]» o «[Sticker]» son archivos que no puedes ver ni escuchar: pide amablemente que lo escriban o, si hace falta verlo, pasa la conversación al equipo.',
      `Si el cliente pide hablar con una persona, quiere reclamar, tiene un problema con su contrato o sus pagos, o no sabes responder, contesta en una frase que le pasas con el equipo y termina con ${HANDOFF_MARKER}.`,
    );
    const dynamic = [`Hoy es ${today}.`];
    if (args.firstReply) {
      dynamic.push(
        'Es tu primera respuesta: saluda en una frase (el aviso de que eres un asistente automático se añade solo).',
      );
    }
    const l = args.landing;
    // Locales, tamaños y promoción (las preguntas frecuentes van después de la reserva).
    lines.push(...publicBusinessContextLines({ landing: l, faqs: [], codes: true }));
    if (args.bookingsEnabled && l && l.facilities.length > 0) {
      lines.push(
        '',
        '## Reservar desde el chat',
        'Si el cliente quiere reservar, puedes prepararle la reserva aquí mismo (si prefiere hacerlo solo, dale el enlace de reserva).',
        `Pide el local y el tamaño (solo los que tienen trasteros libres), la fecha de entrada, nombre, apellidos, email y DNI/NIE. El teléfono es el de este WhatsApp (${args.contactPhone}).`,
        'Antes de reservar, resume los datos y pregunta si está todo bien. SOLO cuando el cliente confirme, escribe una frase corta y añade al final, en una sola línea:',
        '[[RESERVA {"tipo":"L1-T2","fecha":"AAAA-MM-DD","nombre":"…","apellidos":"…","email":"…","documento":"…"}]]',
        'usando el código entre corchetes del tamaño elegido. No escribas el enlace de firma: lo añade el sistema.',
      );
    }
    lines.push(...publicBusinessContextLines({ landing: null, faqs: args.faqs }));
    if (args.instructions) {
      lines.push('', '## Indicaciones del negocio', args.instructions);
    }
    return { stable: lines.join('\n'), dynamic: dynamic.join('\n') };
  }

  private decrypt(value: string, aad: string): string | null {
    try {
      return this.crypto.decryptString(value, aad);
    } catch {
      return null;
    }
  }
}
