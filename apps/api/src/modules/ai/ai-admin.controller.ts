import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AiConnectionTestDto,
  type AiCostReportDto,
  type AiModelListDto,
  type AiSettingsChangeDto,
  AI_SETTING_LABELS,
  type AiUsageDto,
  type PlatformAiSettingsDto,
  type PlatformAiUsageDto,
  TestAiPromptSchema,
  UpdatePlatformAiSettingsSchema,
  UpdateTenantAiLimitSchema,
  WEB_CHAT_AI_FEATURE,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { daysInMonth, loadAiSpend } from '../../common/ai-spend';
import { Public } from '../../common/decorators/public.decorator';
import { currentMonth } from '../../common/format';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AiQuotaService } from './ai-quota.service';
import { AiReportService } from './ai-report.service';
import { PlatformAiSettingsService } from './platform-ai-settings.service';

import type { Env } from '../../config/env.schema';
import type { Request } from 'express';

class UpdatePlatformAiSettingsBody extends createZodDto(UpdatePlatformAiSettingsSchema) {}
class UpdateTenantAiLimitBody extends createZodDto(UpdateTenantAiLimitSchema) {}

const AUDITED_SETTINGS = [
  'panelModel',
  'monthlyQueryLimit',
  'dailyUserLimit',
  'portalDailyLimit',
  'panelWebModel',
  'webMonthlyLimit',
  'webVisitorDailyLimit',
  'monthlyCostAlertUsd',
  'monthlyCostCapUsd',
  'panelPortalModel',
  'panelDraftModel',
  'planLimits',
] as const;

/** Ajustes que han cambiado: `{ campo: 'antes → después' }`. */
function changedAiSettings(before: PlatformAiSettingsDto, after: PlatformAiSettingsDto) {
  const show = (v: unknown) =>
    v === null ? 'vacío' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return Object.fromEntries(
    AUDITED_SETTINGS.filter((k) => show(before[k]) !== show(after[k])).map((k) => [
      k,
      `${show(before[k])} → ${show(after[k])}`,
    ]),
  );
}

/** Las entradas del registro, en palabras. Nunca llevan la clave. */
function describeAiChanges(changes: unknown): { label: string; detail: string }[] {
  const c = (changes && typeof changes === 'object' ? changes : {}) as Record<string, unknown>;
  const out: { label: string; detail: string }[] = [];
  if (c.keyChanged) {
    out.push({
      label: 'Clave de Anthropic',
      detail: c.keyRemoved ? 'quitada' : 'cambiada',
    });
  }
  for (const [key, value] of Object.entries(c)) {
    const label = AI_SETTING_LABELS[key];
    if (!label) continue;
    out.push({
      label,
      detail: typeof value === 'object' ? JSON.stringify(value) : String(value),
    });
  }
  return out;
}

/**
 * Asistente IA del panel (panel admin): clave, modelo y límites de la
 * plataforma, y el consumo y límite de cada tenant. Leer: super admin y
 * soporte; cambiar: rol superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class AiAdminController {
  constructor(
    private readonly settings: PlatformAiSettingsService,
    private readonly quota: AiQuotaService,
    private readonly audit: SuperAdminAuditService,
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
    private readonly reports: AiReportService,
  ) {}

  /** Coste y margen de un mes (AAAA-MM; por defecto, el actual). */
  @Get('ai-settings/report')
  report(@Query('month') month?: string): Promise<AiCostReportDto> {
    return this.reports.report(month);
  }

  /** Modelos que se pueden elegir, leídos de Anthropic (o la lista de respaldo). */
  @Get('ai-settings/models')
  async models(): Promise<AiModelListDto> {
    await this.settings.refresh();
    return this.settings.models();
  }

  /** Últimos cambios de los ajustes: qué, de qué a qué, quién y cuándo. */
  @Get('ai-settings/history')
  async history(): Promise<AiSettingsChangeDto[]> {
    const rows = await this.admin.superAdminAuditLog.findMany({
      where: { action: 'admin.ai_settings.updated' },
      orderBy: { occurredAt: 'desc' },
      take: 20,
      select: {
        id: true,
        occurredAt: true,
        changes: true,
        superAdmin: { select: { fullName: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      occurredAt: r.occurredAt.toISOString(),
      author: r.superAdmin?.fullName ?? null,
      changes: describeAiChanges(r.changes),
    }));
  }

  /**
   * Uso y coste estimado del mes (hora de España) con la clave de la
   * plataforma, previsión a fin de mes y los tenants que más gastan. La IA de
   * WhatsApp va aparte.
   */
  @Get('ai-settings/usage')
  async platformUsage(): Promise<PlatformAiUsageDto> {
    const month = currentMonth();
    const thisMonth = { countsAsQuery: true, createdAt: { gte: month.start } };
    const [spend, queries, webReplies, ownKeyQueries] = await Promise.all([
      loadAiSpend(
        this.admin,
        {
          inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
          outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
        },
        month.start,
      ),
      this.admin.aiUsageEvent.count({
        where: { ...thisMonth, ownKey: false, feature: { not: WEB_CHAT_AI_FEATURE } },
      }),
      this.admin.aiUsageEvent.count({
        where: { ...thisMonth, ownKey: false, feature: WEB_CHAT_AI_FEATURE },
      }),
      this.admin.aiUsageEvent.count({
        where: { ...thisMonth, ownKey: true, feature: { not: WEB_CHAT_AI_FEATURE } },
      }),
    ]);
    const elapsedDays = Math.max((Date.now() - month.start.getTime()) / 86_400_000, 1);
    const top = [...spend.assistant.byTenant]
      .map(([tenantId, t]) => ({ tenantId, queries: t.calls, costUsd: t.costUsd }))
      .sort((a, b) => b.costUsd - a.costUsd)
      .slice(0, 5);
    const names = await this.admin.tenant.findMany({
      where: { id: { in: top.map((t) => t.tenantId) } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const alertUsd = this.settings.monthlyCostAlertUsd;
    const capUsd = this.settings.monthlyCostCapUsd;
    return {
      month: month.key,
      queries,
      webReplies,
      ownKeyQueries,
      inputTokens: spend.assistant.inputTokens,
      outputTokens: spend.assistant.outputTokens,
      costUsd: round2(spend.totalUsd),
      projectedCostUsd: round2((spend.totalUsd / elapsedDays) * daysInMonth(month.key)),
      alertUsd,
      // Con 0 o vacío no hay aviso (igual que `AiSpendWatchService`).
      overAlert: alertUsd != null && alertUsd > 0 && spend.totalUsd >= alertUsd,
      capUsd,
      capReached: capUsd !== null && spend.totalUsd >= capUsd,
      platformOwn: {
        calls: spend.platformOwn.calls,
        costUsd: round2(spend.platformOwn.costUsd),
      },
      whatsapp: { calls: spend.whatsapp.calls, costUsd: round2(spend.whatsapp.costUsd) },
      topTenants: top.map((t) => ({
        ...t,
        name: nameOf.get(t.tenantId) ?? '—',
        costUsd: round2(t.costUsd),
      })),
    };
  }

  @Get('ai-settings')
  async get(): Promise<PlatformAiSettingsDto> {
    await this.settings.refresh();
    return this.settings.get();
  }

  @RequireSuperadmin()
  @Put('ai-settings')
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdatePlatformAiSettingsBody,
    @Req() req: Request,
  ): Promise<PlatformAiSettingsDto> {
    await this.settings.refresh();
    const before = this.settings.get();
    const result = await this.settings.update(body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.ai_settings.updated',
      targetType: 'PlatformAiSettings',
      // Solo lo que cambia, con el valor anterior. Nunca la clave.
      changes: {
        ...(body.apiKey !== undefined ? { keyChanged: true, keyRemoved: body.apiKey === '' } : {}),
        ...changedAiSettings(before, result),
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  @RequireSuperadmin()
  @Post('ai-settings/test')
  @HttpCode(HttpStatus.OK)
  async test(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<AiConnectionTestDto> {
    // Cuerpo opcional: sin él, comprueba lo que se usa ahora.
    const parsed = TestAiPromptSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'validation_failed',
        message: parsed.error.issues[0]?.message ?? 'Datos no válidos',
      });
    }
    const result = await this.settings.test(parsed.data, admin.sub);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.ai_settings.tested',
      targetType: 'PlatformAiSettings',
      // Ni la clave ni la pregunta: solo qué se probó y cómo fue.
      changes: {
        ok: result.ok,
        model: result.model,
        typedKey: !!parsed.data.apiKey,
        withPrompt: !!parsed.data.prompt,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  @Get('tenants/:id/ai-usage')
  usage(@Param('id', ParseUUIDPipe) id: string): Promise<AiUsageDto> {
    return this.quota.usage(id);
  }

  @RequireSuperadmin()
  @Put('tenants/:id/ai-usage')
  async setLimit(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateTenantAiLimitBody,
    @Req() req: Request,
  ): Promise<AiUsageDto> {
    const before = await this.quota.tenantLimits(id);
    const result = await this.quota.setTenantLimit(id, body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.ai_limit_changed',
      targetType: 'Tenant',
      targetId: id,
      targetTenantId: id,
      changes: {
        monthlyLimit: body.monthlyLimit,
        webMonthlyLimit: body.webMonthlyLimit,
        mode: body.mode,
        previous: before,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }
}
