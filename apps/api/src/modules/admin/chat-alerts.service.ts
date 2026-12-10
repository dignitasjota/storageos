import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { adminTodayUrgentBreakdown, adminTodayVisitItems, pluralEs } from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { formatEurGrouped, todayInTimezone } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  PLATFORM_CONTACT_RECEIVED,
  type PlatformContactReceivedEvent,
} from '../platform-contact/platform-contact.service';
import {
  SEO_PLATFORM_ALERT_EVENT,
  type SeoPlatformAlertEvent,
} from '../seo-advanced/reports/seo-alert-events';

import { AdminActivityService } from './admin-activity.service';
import { AdminTodayService } from './admin-today.service';
import { decideDelivery, holdAlert, loadDeliveryPrefs } from './alert-delivery';
import { alertSettingsRow } from './alert-settings-row';
import { previousSnapshot, saveSnapshot } from './alert-snapshots';
import { PlatformAlertLogService } from './platform-alert-log.service';

import type { Env } from '../../config/env.schema';
import type {
  AdminTodayDto,
  ChatAlertSaveResultDto,
  ChatAlertSendResultDto,
  ChatAlertSettingsDto,
  ChatChannelResult,
  UpdateChatAlertSettingsInput,
} from '@storageos/shared';

const AAD_TELEGRAM = 'platform-chat-telegram';
const AAD_SLACK = 'platform-chat-slack';
const SLACK_PREFIX = 'https://hooks.slack.com/services/';
const TIMEOUT_MS = 8_000;
/** Telegram rechaza el mensaje entero a partir de 4.096 caracteres. */
const TELEGRAM_MAX_CHARS = 4_000;
/**
 * Avisos de una sola vez: si el chat falla, se guardan y se reintentan (el
 * asunto ya quedó reservado y nadie lo volvería a mandar).
 */
const RETRY_KINDS = new Set([
  'today',
  'security',
  'system',
  'email_watch',
  'contact',
  'lead_unattended',
  'seo_alert',
  'ai_spend',
  'ai_down',
  'business',
]);
/** Los programados se repiten enteros si no llega a ningún canal. */
const SCHEDULED_KINDS = new Set(['daily', 'weekly', 'commercial']);
const MAX_RETRIES = 6;
const RETRY_EVERY_MS = 10 * 60_000;

type Channel = 'telegram' | 'slack';

interface ChannelOutcome {
  result: ChatChannelResult;
  error?: string;
}

/** Lo que cambia en el aviso diario respecto al anterior. */
export interface DailyChanges {
  /** Cuántas cosas nuevas hay en cada apartado de «Hoy». */
  fresh: Record<string, number>;
  /** Deuda total y su variación, en euros. */
  debt: number;
  debtChange: number;
}

interface ChatDailySnapshot {
  keys: string[];
  debt: number;
}

const OFF: ChannelOutcome = { result: 'off' };

/** Un texto que viene de fuera, en una sola línea: no puede fingir líneas propias. */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Slack interpreta `<…>` (menciones y enlaces con otro texto). */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function truncateForTelegram(text: string): string {
  if (text.length <= TELEGRAM_MAX_CHARS) return text;
  return `${text.slice(0, TELEGRAM_MAX_CHARS)}\n… (mensaje recortado)`;
}

/**
 * Avisos del panel admin por chat: cada mañana lo urgente del «Hoy» y los
 * lunes el resumen semanal, por Telegram (bot) y/o Slack (webhook entrante).
 *
 * Solo se llama a `api.telegram.org` y a `hooks.slack.com` (validado al
 * guardar y al enviar). Con `NODE_ENV=test` no sale nada: los mensajes se
 * guardan en `sentForTests`.
 */
@Injectable()
export class ChatAlertsService {
  private readonly logger = new Logger(ChatAlertsService.name);
  /** Mensajes «enviados» en tests (no hay red). */
  readonly sentForTests: { channel: Channel; text: string }[] = [];
  /** En tests, el canal que se quiere hacer fallar (y con qué motivo). */
  readonly failForTests: Partial<Record<Channel, string>> = {};
  private readonly stub: boolean;
  private readonly webBase: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly today: AdminTodayService,
    private readonly activity: AdminActivityService,
    private readonly log: PlatformAlertLogService,
    config: ConfigService<Env, true>,
  ) {
    this.stub = config.get('NODE_ENV', { infer: true }) === 'test';
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  /** Enlace a una página del panel admin. */
  panelUrl(path: string): string {
    return `${this.webBase}${path}`;
  }

  private row() {
    return alertSettingsRow(this.admin);
  }

  async getSettings(): Promise<ChatAlertSettingsDto> {
    const r = await this.row();
    return {
      telegramConfigured: Boolean(r.telegramBotTokenEncrypted && r.telegramChatId),
      telegramTokenSaved: Boolean(r.telegramBotTokenEncrypted),
      telegramChatId: r.telegramChatId,
      slackConfigured: Boolean(r.slackWebhookUrlEncrypted),
      dailyEnabled: r.chatDailyEnabled,
      weeklyEnabled: r.chatWeeklyEnabled,
      commercialEnabled: r.chatCommercialEnabled,
    };
  }

  async updateSettings(input: UpdateChatAlertSettingsInput): Promise<ChatAlertSettingsDto> {
    const r = await this.row();
    const data: Record<string, unknown> = {};
    if (input.telegramBotToken !== undefined) {
      data.telegramBotTokenEncrypted = input.telegramBotToken
        ? this.crypto.encryptString(input.telegramBotToken, AAD_TELEGRAM)
        : null;
    }
    if (input.telegramChatId !== undefined) data.telegramChatId = input.telegramChatId || null;
    if (input.slackWebhookUrl !== undefined) {
      data.slackWebhookUrlEncrypted = input.slackWebhookUrl
        ? this.crypto.encryptString(input.slackWebhookUrl, AAD_SLACK)
        : null;
    }
    if (input.dailyEnabled !== undefined) data.chatDailyEnabled = input.dailyEnabled;
    if (input.weeklyEnabled !== undefined) data.chatWeeklyEnabled = input.weeklyEnabled;
    if (input.commercialEnabled !== undefined) {
      data.chatCommercialEnabled = input.commercialEnabled;
      // Al activarlo empieza desde ahora (no manda lo de días atrás).
      if (input.commercialEnabled && !r.chatCommercialEnabled)
        data.chatCommercialLastAt = new Date();
    }
    await this.admin.platformAlertSettings.update({ where: { id: r.id }, data });
    // Con otro token, chat o webhook, lo que fallaba ya no cuenta.
    const changed: Channel[] = [
      ...(input.telegramBotToken !== undefined ||
      (input.telegramChatId !== undefined && (input.telegramChatId || null) !== r.telegramChatId)
        ? (['telegram'] as const)
        : []),
      ...(input.slackWebhookUrl !== undefined ? (['slack'] as const) : []),
    ];
    for (const channel of changed) await this.log.forgetChannel(channel);
    return this.getSettings();
  }

  /**
   * Guarda los canales y, si algo ha cambiado, manda un mensaje por cada uno de
   * los cambiados: así un token o un webhook mal copiado se ve al momento.
   */
  async saveAndCheck(input: UpdateChatAlertSettingsInput): Promise<ChatAlertSaveResultDto> {
    const before = await this.row();
    const saved = await this.updateSettings(input);
    const changed: Channel[] = [
      ...(saved.telegramConfigured &&
      (input.telegramBotToken ||
        (input.telegramChatId && input.telegramChatId !== before.telegramChatId))
        ? (['telegram'] as const)
        : []),
      ...(input.slackWebhookUrl ? (['slack'] as const) : []),
    ];
    if (changed.length === 0) return { ...saved, check: null };
    return {
      ...saved,
      check: await this.send(
        '✅ TrasterOS: los avisos del panel admin llegan a este chat.',
        'test',
        changed,
      ),
    };
  }

  /** Envía un texto a los canales configurados y lo anota en el historial. */
  async send(
    text: string,
    kind = 'other',
    only: Channel[] = ['telegram', 'slack'],
  ): Promise<ChatAlertSendResultDto> {
    const channels = await this.channels();
    if (!channels.telegram && !channels.slack) {
      return { sent: false, telegram: 'off', slack: 'off', reason: 'no_channel' };
    }
    const prefs = await loadDeliveryPrefs(this.admin);
    let unchecked = 0;
    const attempt = async (channel: Channel): Promise<ChannelOutcome> => {
      if (!channels[channel] || !only.includes(channel)) return OFF;
      const decision = decideDelivery(prefs, kind, channel);
      if (decision.action === 'off') {
        unchecked += 1;
        return OFF;
      }
      if (decision.action === 'hold') {
        await holdAlert(this.admin, channel, kind, { text }, decision.releaseAt);
        return { result: 'held' };
      }
      return this.deliver(channel, channels, text);
    };
    const [telegram, slack] = await Promise.all([attempt('telegram'), attempt('slack')]);
    // Lo que espera a que acabe el silencio ya está en camino.
    const sent = [telegram, slack].some((o) => o.result === 'sent' || o.result === 'held');
    const summary = text.split('\n')[0] ?? '';
    for (const [channel, out] of [
      ['telegram', telegram],
      ['slack', slack],
    ] as const) {
      if (out.result === 'off' || out.result === 'held') continue;
      await this.record(channel, kind, summary, out);
      if (
        out.result === 'failed' &&
        (RETRY_KINDS.has(kind) || (sent && SCHEDULED_KINDS.has(kind)))
      ) {
        await this.queueRetry(channel, kind, text);
      }
    }
    return {
      sent,
      telegram: telegram.result,
      slack: slack.result,
      reason: unchecked > 0 && !sent && !telegram.error && !slack.error ? 'disabled' : null,
      ...(telegram.error ? { telegramError: telegram.error } : {}),
      ...(slack.error ? { slackError: slack.error } : {}),
    };
  }

  /** Manda lo que esperaba a que terminasen las horas de silencio. */
  async sendHeld(channel: Channel, kind: string, text: string): Promise<boolean> {
    const out = await this.deliver(channel, await this.channels(), text);
    if (out.result === 'off') return true;
    await this.record(channel, kind, text.split('\n')[0] ?? '', out);
    if (out.result === 'failed') await this.queueRetry(channel, kind, text);
    return out.result === 'sent';
  }

  /** Vuelve a intentar los avisos que no salieron (cada 10 minutos, 6 veces). */
  async retryPending(now = new Date()): Promise<{ sent: number }> {
    const rows = await this.admin.platformChatRetry.findMany({
      where: { nextAttemptAt: { lte: now } },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    if (rows.length === 0) return { sent: 0 };
    const channels = await this.channels();
    let sent = 0;
    for (const row of rows) {
      // Con varias réplicas, solo una reintenta cada aviso.
      const claimed = await this.admin.platformChatRetry.updateMany({
        where: { id: row.id, attempts: row.attempts },
        data: {
          attempts: { increment: 1 },
          nextAttemptAt: new Date(now.getTime() + RETRY_EVERY_MS),
        },
      });
      if (claimed.count === 0) continue;
      const channel = row.channel as Channel;
      const out = await this.deliver(channel, channels, row.body);
      if (out.result !== 'off') {
        await this.record(channel, row.kind, row.body.split('\n')[0] ?? '', out);
      }
      if (out.result === 'sent') sent += 1;
      if (out.result !== 'failed' || row.attempts + 1 >= MAX_RETRIES) {
        await this.admin.platformChatRetry.deleteMany({ where: { id: row.id } });
      }
    }
    return { sent };
  }

  private async queueRetry(channel: Channel, kind: string, body: string): Promise<void> {
    try {
      await this.admin.platformChatRetry.create({
        data: { channel, kind, body, nextAttemptAt: new Date(Date.now() + RETRY_EVERY_MS) },
      });
    } catch (err) {
      this.logger.warn(`No se pudo guardar el reintento: ${(err as Error).message}`);
    }
  }

  private async channels(): Promise<{
    telegram: { token: string; chatId: string } | null;
    slack: string | null;
  }> {
    const r = await this.row();
    const token = r.telegramBotTokenEncrypted
      ? this.crypto.decryptString(r.telegramBotTokenEncrypted, AAD_TELEGRAM)
      : null;
    return {
      telegram: token && r.telegramChatId ? { token, chatId: r.telegramChatId } : null,
      slack: r.slackWebhookUrlEncrypted
        ? this.crypto.decryptString(r.slackWebhookUrlEncrypted, AAD_SLACK)
        : null,
    };
  }

  private deliver(
    channel: Channel,
    channels: Awaited<ReturnType<ChatAlertsService['channels']>>,
    text: string,
  ): Promise<ChannelOutcome> {
    if (channel === 'telegram') {
      return channels.telegram
        ? this.sendTelegram(channels.telegram.token, channels.telegram.chatId, text)
        : Promise.resolve(OFF);
    }
    return channels.slack ? this.sendSlack(channels.slack, text) : Promise.resolve(OFF);
  }

  private record(
    channel: Channel,
    kind: string,
    summary: string,
    out: ChannelOutcome,
  ): Promise<void> {
    return this.log.record({
      channel,
      kind,
      ok: out.result === 'sent',
      summary,
      error: out.error ?? null,
    });
  }

  /** Cada mensaje del formulario de contacto de la web, al momento. */
  @OnEvent(PLATFORM_CONTACT_RECEIVED, { async: true })
  async onContact(e: PlatformContactReceivedEvent): Promise<void> {
    try {
      const r = await this.row();
      if (!r.chatContactEnabled) return;
      const who = oneLine(e.company ? `${e.name} (${e.company})` : e.name);
      await this.send(
        [
          `TrasterOS · Contacto desde la web: ${who}`,
          e.email,
          oneLine(e.message).slice(0, 300),
          `${this.webBase}/admin/leads`,
        ].join('\n'),
        'contact',
      );
    } catch (err) {
      this.logger.warn(`Aviso de contacto: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Alerta nueva de un proyecto SEO de la plataforma (SEO Avanzado, PR 8). */
  @OnEvent(SEO_PLATFORM_ALERT_EVENT, { async: true })
  async onSeoAlert(e: SeoPlatformAlertEvent): Promise<void> {
    try {
      await this.send(
        [
          `TrasterOS · SEO (${e.projectName}): ${e.title}`,
          e.message.slice(0, 900),
          `${this.webBase}${e.link}`,
        ].join('\n'),
        'seo_alert',
      );
    } catch (err) {
      this.logger.warn(`Aviso de SEO: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Un lead nuevo lleva horas sin atender (con el aviso de contactos activado). */
  async leadUnattended(name: string, hours: number, leadId: string): Promise<void> {
    try {
      const r = await this.row();
      if (!r.chatContactEnabled) return;
      await this.send(
        [
          `TrasterOS · ${oneLine(name)} lleva ${hours} h sin atender`,
          `${this.webBase}/admin/leads?lead=${leadId}`,
        ].join('\n'),
        'lead_unattended',
      );
    } catch (err) {
      this.logger.warn(`Aviso de lead sin atender: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Mensaje de prueba. */
  sendTest(): Promise<ChatAlertSendResultDto> {
    return this.send('✅ TrasterOS: los avisos del panel admin llegan a este chat.', 'test');
  }

  /**
   * Lo urgente del «Hoy». `force` lo manda aunque esté apagado (botón «Enviar
   * ahora»); si no hay nada urgente no manda nada.
   */
  async sendDaily(force = false): Promise<ChatAlertSendResultDto> {
    const r = await this.row();
    if (!force && !r.chatDailyEnabled) {
      return { sent: false, telegram: 'off', slack: 'off', reason: 'disabled' };
    }
    const today = await this.today.getToday();
    const day = todayInTimezone('Europe/Madrid');
    const previous = await previousSnapshot<ChatDailySnapshot>(this.admin, 'daily_chat', day);
    const items = adminTodayVisitItems(today);
    const debt = Math.round(today.pastDue.reduce((n, t) => n + (t.owedAmount ?? 0), 0) * 100) / 100;
    const remember = () =>
      saveSnapshot(this.admin, 'daily_chat', day, { keys: items.map((i) => i.key), debt });
    if (today.urgentCount === 0) {
      await remember();
      return { sent: false, telegram: 'off', slack: 'off', reason: 'nothing_urgent' };
    }
    let changes: DailyChanges | undefined;
    if (previous) {
      const known = new Set(previous.data.keys);
      const fresh: Record<string, number> = {};
      for (const i of items) {
        if (!known.has(i.key)) fresh[i.section] = (fresh[i.section] ?? 0) + 1;
      }
      changes = { fresh, debt, debtChange: debt - previous.data.debt };
    }
    const result = await this.send(this.dailyText(today, changes), 'daily');
    if (result.sent) await remember();
    return result;
  }

  /**
   * Texto del aviso diario (se exporta para tests). Las líneas salen de la misma
   * cuenta que el titular: lo que se anuncia es lo que se lista.
   */
  dailyText(t: AdminTodayDto, changes?: DailyChanges): string {
    const body = adminTodayUrgentBreakdown(t).map((l) => {
      const fresh = Math.min(changes?.fresh[l.key] ?? 0, l.count);
      return `• ${pluralEs(l.count, l.singular, l.plural)}${
        fresh > 0 ? ` (${pluralEs(fresh, 'nueva', 'nuevas')} desde ayer)` : ''
      }`;
    });
    const debt = t.pastDue?.reduce((n, p) => n + (p.owedAmount ?? 0), 0) ?? 0;
    const change = changes?.debtChange ?? 0;
    return [
      `TrasterOS · Hoy: ${pluralEs(t.urgentCount, 'cosa urgente', 'cosas urgentes')}`,
      ...body,
      ...(debt > 0
        ? [
            `Deuda pendiente: ${formatEurGrouped(debt)}${
              Math.abs(change) >= 0.01
                ? ` (${change > 0 ? '+' : '−'}${formatEurGrouped(Math.abs(change))} desde ayer)`
                : ''
            }`,
          ]
        : []),
      `${this.webBase}/admin/today`,
    ].join('\n');
  }

  /**
   * Avisos comerciales: lo nuevo desde el último aviso (altas, extras
   * contratados o cancelados, cambios de plan, primer contrato en prueba,
   * interés). El hueco se reclama antes de enviar para no duplicar entre
   * réplicas y se devuelve si no sale por ningún canal, para mandarlo en la
   * siguiente pasada; como mucho, las últimas 24 horas.
   */
  async sendCommercial(now = new Date()): Promise<ChatAlertSendResultDto> {
    const r = await this.row();
    if (!r.chatCommercialEnabled) {
      return { sent: false, telegram: 'off', slack: 'off', reason: 'disabled' };
    }
    const floor = new Date(now.getTime() - 24 * 3_600_000);
    const from =
      r.chatCommercialLastAt && r.chatCommercialLastAt > floor ? r.chatCommercialLastAt : floor;
    const claimed = await this.admin.platformAlertSettings.updateMany({
      where: { id: r.id, chatCommercialLastAt: r.chatCommercialLastAt },
      data: { chatCommercialLastAt: now },
    });
    if (claimed.count === 0) {
      return { sent: false, telegram: 'off', slack: 'off', reason: 'nothing_urgent' };
    }
    const giveBack = () =>
      this.admin.platformAlertSettings.updateMany({
        where: { id: r.id, chatCommercialLastAt: now },
        data: { chatCommercialLastAt: r.chatCommercialLastAt },
      });
    try {
      const text = this.activity.commercialText(
        await this.activity.activity(from, now),
        this.webBase,
      );
      if (!text) return { sent: false, telegram: 'off', slack: 'off', reason: 'nothing_urgent' };
      const result = await this.send(text, 'commercial');
      // Desmarcado en la tabla de canales: no se guarda para más tarde.
      if (!result.sent && result.reason !== 'disabled') await giveBack();
      return result;
    } catch (err) {
      await giveBack();
      throw err;
    }
  }

  /** ¿Va el resumen semanal por chat? (lo usa el resumen semanal). */
  async weeklyEnabled(): Promise<boolean> {
    return (await this.row()).chatWeeklyEnabled;
  }

  private async sendTelegram(token: string, chatId: string, text: string): Promise<ChannelOutcome> {
    const body = truncateForTelegram(text);
    if (this.stub) return this.stubSend('telegram', body);
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: body, disable_web_page_preview: true }),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        // Telegram explica el motivo en `description` («chat not found»…).
        const reason = await res
          .json()
          .then((j) => (j as { description?: unknown }).description)
          .catch(() => null);
        return this.failed(
          `Telegram respondió ${res.status}${typeof reason === 'string' ? `: ${reason}` : ''}`,
        );
      }
      return { result: 'sent' };
    } catch (err) {
      return this.failed(`No se pudo conectar con Telegram: ${(err as Error).message}`);
    }
  }

  private async sendSlack(url: string, text: string): Promise<ChannelOutcome> {
    if (!url.startsWith(SLACK_PREFIX)) return this.failed('El webhook de Slack no es válido');
    const body = escapeSlack(text);
    if (this.stub) return this.stubSend('slack', body);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: body }),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        const reason = await res.text().catch(() => '');
        return this.failed(
          `Slack respondió ${res.status}${reason ? `: ${oneLine(reason).slice(0, 200)}` : ''}`,
        );
      }
      return { result: 'sent' };
    } catch (err) {
      return this.failed(`No se pudo conectar con Slack: ${(err as Error).message}`);
    }
  }

  private stubSend(channel: Channel, text: string): ChannelOutcome {
    const error = this.failForTests[channel];
    if (error) return this.failed(error);
    this.sentForTests.push({ channel, text });
    return { result: 'sent' };
  }

  private failed(error: string): ChannelOutcome {
    this.logger.warn(error);
    return { result: 'failed', error };
  }
}
