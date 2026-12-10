import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AiConnectionTestDto,
  type AiKeySource,
  DEFAULT_AI_DAILY_USER_LIMIT,
  DEFAULT_AI_PORTAL_DAILY_LIMIT,
  DEFAULT_AI_MONTHLY_QUERY_LIMIT,
  DEFAULT_WEB_CHAT_MODEL,
  DEFAULT_WEB_CHAT_MONTHLY_LIMIT,
  DEFAULT_WEB_CHAT_VISITOR_DAILY_LIMIT,
  type PlatformAiSettingsDto,
  type TestAiPromptInput,
  type UpdatePlatformAiSettingsInput,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { type Env } from '../../config/env.schema';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { aiTestFailureMessage, type AiUsage } from './ai-provider';
import { AnthropicAiProvider, DEFAULT_AI_MODEL } from './anthropic-ai-provider';

const AAD = 'platform-ai-settings';
/** Cada cuánto se vuelven a leer los ajustes (otros procesos, otras réplicas). */
const REFRESH_MS = 60_000;
/** `feature` de las pruebas del panel admin en el uso de la plataforma. */
const TEST_AI_FEATURE = 'ai_test';

/** Límites: 0 = bloqueado y null = sin tope. */
interface Snapshot {
  apiKey: string | null;
  keyUnreadable: boolean;
  model: string | null;
  monthlyQueryLimit: number | null;
  dailyUserLimit: number | null;
  portalDailyLimit: number | null;
  webModel: string | null;
  webMonthlyLimit: number | null;
  webVisitorDailyLimit: number | null;
  monthlyCostAlertUsd: number | null;
  planLimits: Record<string, number>;
  updatedAt: Date | null;
}

function parsePlanLimits(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
  }
  return out;
}

export interface ResolvedAiConfig {
  source: AiKeySource;
  apiKey: string | null;
  model: string;
}

/**
 * Clave y modelo del asistente IA del panel. Lo guardado en el panel admin
 * manda; si no hay clave, se usan `ANTHROPIC_API_KEY` (con `AI_PROVIDER=
 * anthropic`) y `AI_MODEL`; si tampoco, la IA no responde (el simulador solo en
 * las pruebas y en desarrollo con `AI_PROVIDER=stub`). Se guarda en memoria y
 * se relee cada minuto, para que la lectura sea síncrona en cada llamada.
 */
@Injectable()
export class PlatformAiSettingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformAiSettingsService.name);
  /** Clave ilegible de la que ya se ha avisado en el log (una vez, no cada minuto). */
  private loggedUnreadable: string | null = null;
  private snapshot: Snapshot = {
    apiKey: null,
    keyUnreadable: false,
    model: null,
    monthlyQueryLimit: DEFAULT_AI_MONTHLY_QUERY_LIMIT,
    dailyUserLimit: DEFAULT_AI_DAILY_USER_LIMIT,
    portalDailyLimit: DEFAULT_AI_PORTAL_DAILY_LIMIT,
    webModel: null,
    webMonthlyLimit: DEFAULT_WEB_CHAT_MONTHLY_LIMIT,
    webVisitorDailyLimit: DEFAULT_WEB_CHAT_VISITOR_DAILY_LIMIT,
    monthlyCostAlertUsd: null,
    planLimits: {},
    updatedAt: null,
  };
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Relee los ajustes de la base de datos (un fallo deja los anteriores). */
  async refresh(): Promise<void> {
    try {
      const row = await this.admin.platformAiSettings.findFirst();
      let apiKey: string | null = null;
      let keyUnreadable = false;
      if (row?.apiKeyEncrypted) {
        try {
          apiKey = this.crypto.decryptString(row.apiKeyEncrypted, AAD);
        } catch {
          keyUnreadable = true;
          if (this.loggedUnreadable !== row.apiKeyEncrypted) {
            this.loggedUnreadable = row.apiKeyEncrypted;
            this.logger.error('No se pudo descifrar la clave de IA guardada en el panel');
          }
        }
      }
      // Sin fila, los de por defecto; con fila, null es «sin tope».
      this.snapshot = {
        apiKey,
        keyUnreadable,
        model: row?.model || null,
        monthlyQueryLimit: row ? row.monthlyQueryLimit : DEFAULT_AI_MONTHLY_QUERY_LIMIT,
        dailyUserLimit: row ? row.dailyUserLimit : DEFAULT_AI_DAILY_USER_LIMIT,
        portalDailyLimit: row ? row.portalDailyLimit : DEFAULT_AI_PORTAL_DAILY_LIMIT,
        webModel: row?.webModel || null,
        webMonthlyLimit: row ? row.webMonthlyLimit : DEFAULT_WEB_CHAT_MONTHLY_LIMIT,
        webVisitorDailyLimit: row ? row.webVisitorDailyLimit : DEFAULT_WEB_CHAT_VISITOR_DAILY_LIMIT,
        monthlyCostAlertUsd:
          row?.monthlyCostAlertUsd != null ? Number(row.monthlyCostAlertUsd) : null,
        planLimits: parsePlanLimits(row?.planLimits),
        updatedAt: row?.updatedAt ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `No se pudieron leer los ajustes de IA: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  get limits(): {
    monthlyQueryLimit: number | null;
    dailyUserLimit: number | null;
    portalDailyLimit: number | null;
  } {
    return {
      monthlyQueryLimit: this.snapshot.monthlyQueryLimit,
      dailyUserLimit: this.snapshot.dailyUserLimit,
      portalDailyLimit: this.snapshot.portalDailyLimit,
    };
  }

  /** Consultas al mes por plan (slug → n); el plan que no esté usa el general. */
  get planLimits(): Record<string, number> {
    return this.snapshot.planLimits;
  }

  get monthlyCostAlertUsd(): number | null {
    return this.snapshot.monthlyCostAlertUsd;
  }

  /** Chat de la web pública: modelo (uno barato por defecto) y límites. */
  get web(): { model: string; monthlyLimit: number | null; visitorDailyLimit: number | null } {
    return {
      model: this.snapshot.webModel || DEFAULT_WEB_CHAT_MODEL,
      monthlyLimit: this.snapshot.webMonthlyLimit,
      visitorDailyLimit: this.snapshot.webVisitorDailyLimit,
    };
  }

  private envKey(): string | null {
    if (this.config.get('AI_PROVIDER', { infer: true }) !== 'anthropic') return null;
    return this.config.get('ANTHROPIC_API_KEY', { infer: true }) || null;
  }

  /** El modelo de las variables, si está puesto. */
  private envModel(): string | null {
    return this.config.get('AI_MODEL', { infer: true })?.trim() || null;
  }

  /**
   * ¿Responde el simulador cuando no hay clave? Solo en las pruebas, o en
   * desarrollo si se pide con `AI_PROVIDER=stub`. En producción, nunca.
   */
  get simulated(): boolean {
    const env = this.config.get('NODE_ENV', { infer: true });
    if (env === 'test') return true;
    return env === 'development' && this.config.get('AI_PROVIDER', { infer: true }) === 'stub';
  }

  /** ¿Puede responder la IA de la plataforma? */
  get platformReady(): boolean {
    return this.simulated || !!this.resolved().apiKey;
  }

  /** Qué clave y modelo se usan ahora mismo. */
  resolved(): ResolvedAiConfig {
    const model = this.snapshot.model || this.envModel() || DEFAULT_AI_MODEL;
    if (this.snapshot.apiKey) return { source: 'panel', apiKey: this.snapshot.apiKey, model };
    const env = this.envKey();
    if (env) return { source: 'env', apiKey: env, model };
    return { source: this.simulated ? 'demo' : 'none', apiKey: null, model };
  }

  get(): PlatformAiSettingsDto {
    const r = this.resolved();
    return {
      source: r.source,
      model: r.model,
      panelKeyConfigured: !!this.snapshot.apiKey,
      panelKeyLast4: this.snapshot.apiKey ? this.snapshot.apiKey.slice(-4) : null,
      panelModel: this.snapshot.model,
      panelKeyUnreadable: this.snapshot.keyUnreadable,
      envKeyConfigured: !!this.envKey(),
      envModel: this.envModel(),
      defaultModel: DEFAULT_AI_MODEL,
      monthlyQueryLimit: this.snapshot.monthlyQueryLimit,
      dailyUserLimit: this.snapshot.dailyUserLimit,
      portalDailyLimit: this.snapshot.portalDailyLimit,
      webModel: this.web.model,
      panelWebModel: this.snapshot.webModel,
      webMonthlyLimit: this.snapshot.webMonthlyLimit,
      webVisitorDailyLimit: this.snapshot.webVisitorDailyLimit,
      monthlyCostAlertUsd: this.snapshot.monthlyCostAlertUsd,
      planLimits: this.snapshot.planLimits,
      updatedAt: this.snapshot.updatedAt?.toISOString() ?? null,
    };
  }

  async update(input: UpdatePlatformAiSettingsInput): Promise<PlatformAiSettingsDto> {
    const data = {
      ...(input.apiKey !== undefined
        ? { apiKeyEncrypted: input.apiKey ? this.crypto.encryptString(input.apiKey, AAD) : null }
        : {}),
      ...(input.model !== undefined ? { model: input.model || null } : {}),
      ...(input.monthlyQueryLimit !== undefined
        ? { monthlyQueryLimit: input.monthlyQueryLimit }
        : {}),
      ...(input.dailyUserLimit !== undefined ? { dailyUserLimit: input.dailyUserLimit } : {}),
      ...(input.portalDailyLimit !== undefined ? { portalDailyLimit: input.portalDailyLimit } : {}),
      ...(input.webModel !== undefined ? { webModel: input.webModel || null } : {}),
      ...(input.webMonthlyLimit !== undefined ? { webMonthlyLimit: input.webMonthlyLimit } : {}),
      ...(input.webVisitorDailyLimit !== undefined
        ? { webVisitorDailyLimit: input.webVisitorDailyLimit }
        : {}),
      ...(input.monthlyCostAlertUsd !== undefined
        ? { monthlyCostAlertUsd: input.monthlyCostAlertUsd }
        : {}),
      ...(input.planLimits !== undefined ? { planLimits: input.planLimits } : {}),
    };
    const row = await this.admin.platformAiSettings.findFirst({ select: { id: true } });
    if (row) await this.admin.platformAiSettings.update({ where: { id: row.id }, data });
    else await this.admin.platformAiSettings.create({ data });
    await this.refresh();
    return this.get();
  }

  /**
   * Una llamada al modelo con la clave y el modelo escritos (sin guardarlos) o,
   * si no llegan, con los que se usan ahora. Con `prompt`, la respuesta del
   * modelo a esa pregunta (sin datos de ningún tenant).
   */
  async test(
    input: TestAiPromptInput = {},
    superAdminId: string | null = null,
  ): Promise<AiConnectionTestDto> {
    const current = this.resolved();
    const apiKey = input.apiKey || current.apiKey;
    const model =
      input.model === undefined
        ? current.model
        : input.model || this.envModel() || DEFAULT_AI_MODEL;
    const source = current.source;
    const prompt = input.prompt || undefined;
    if (!apiKey) {
      return {
        ok: false,
        model,
        source,
        message: 'No hay clave: ni escrita, ni en el panel, ni en las variables de entorno.',
      };
    }
    if (this.config.get('NODE_ENV', { infer: true }) === 'test') {
      const ok = !apiKey.startsWith('invalid');
      if (ok) await this.recordTest(model, superAdminId, { inputTokens: 12, outputTokens: 3 });
      return {
        ok,
        model,
        source,
        message: ok ? 'Conexión correcta (simulada).' : 'La clave no es válida (simulado).',
        answer: ok && prompt ? `Respuesta simulada a: ${prompt.slice(0, 80)}` : null,
      };
    }
    try {
      const res = await new AnthropicAiProvider(apiKey, model).createMessage({
        system: prompt
          ? 'Eres el asistente de TrasterOS, un programa de gestión de trasteros. Responde en español, breve.'
          : 'Responde solo «ok».',
        messages: [{ role: 'user', content: prompt || 'ok' }],
        tools: [],
      });
      if (res.usage) await this.recordTest(model, superAdminId, res.usage);
      const answer = res.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim()
        .slice(0, 2000);
      return {
        ok: true,
        model,
        source,
        message: 'Conexión correcta.',
        answer: prompt ? answer : null,
      };
    } catch (err) {
      return { ok: false, model, source, message: aiTestFailureMessage(err, model) };
    }
  }

  /** Las pruebas también cuestan: se apuntan como uso de la plataforma. */
  private async recordTest(
    model: string,
    superAdminId: string | null,
    usage: AiUsage,
  ): Promise<void> {
    await this.admin.platformAiUsageEvent
      .create({ data: { superAdminId, feature: TEST_AI_FEATURE, model, ...usage } })
      .catch((err: unknown) =>
        this.logger.warn(
          `[ai-usage] no se pudo registrar la prueba: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }
}
