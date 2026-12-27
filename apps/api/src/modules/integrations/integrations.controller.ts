import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import {
  type ApiKeyDto,
  type ApiKeyWithPlaintextDto,
  CreateApiKeySchema,
  CreateWebhookSchema,
  TestWebhookSchema,
  UpdateWebhookSchema,
  type WebhookDeliveryDto,
  type WebhookDto,
  type WebhookRetryAllResultDto,
  type WebhookTestResultDto,
  type WebhookWithSecretDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';

import { ApiKeysService } from './api-keys.service';
import { WebhooksService } from './webhooks.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

class CreateApiKeyDto extends createZodDto(CreateApiKeySchema) {}
class CreateWebhookDto extends createZodDto(CreateWebhookSchema) {}
class UpdateWebhookDto extends createZodDto(UpdateWebhookSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

/**
 * Endpoints de panel para gestionar API keys y webhooks salientes del
 * tenant. Todo el módulo exige `integrations:manage` (owner-only en el
 * catálogo): listar, crear, revocar, rotar secreto y consultar deliveries.
 */
@Controller('settings')
export class IntegrationsController {
  constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly webhooks: WebhooksService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // ---------------------- API keys ----------------------

  @Get('api-keys')
  @RequirePermission('integrations:manage')
  listApiKeys(@CurrentUser() user: AuthenticatedUser): Promise<ApiKeyDto[]> {
    return this.apiKeys.list(user.tenantId);
  }

  @Post('api-keys')
  @RequirePermission('integrations:manage')
  createApiKey(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateApiKeyDto,
    @Req() req: Request,
  ): Promise<ApiKeyWithPlaintextDto> {
    return this.apiKeys.create({
      tenantId: user.tenantId,
      userId: user.sub,
      input: body,
      meta: extractMeta(req),
    });
  }

  @Delete('api-keys/:id')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  revokeApiKey(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ApiKeyDto> {
    return this.apiKeys.revoke({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      meta: extractMeta(req),
    });
  }

  @Post('api-keys/:id/rotate')
  @RequirePermission('integrations:manage')
  rotateApiKey(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ApiKeyWithPlaintextDto> {
    return this.apiKeys.rotate({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      meta: extractMeta(req),
    });
  }

  // ---------------------- Webhooks ----------------------

  @Get('webhooks')
  @RequirePermission('integrations:manage')
  listWebhooks(@CurrentUser() user: AuthenticatedUser): Promise<WebhookDto[]> {
    return this.webhooks.list(user.tenantId);
  }

  @Post('webhooks')
  @RequirePermission('integrations:manage')
  createWebhook(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateWebhookDto,
    @Req() req: Request,
  ): Promise<WebhookWithSecretDto> {
    return this.webhooks.create({
      tenantId: user.tenantId,
      userId: user.sub,
      input: body,
      meta: extractMeta(req),
    });
  }

  @Patch('webhooks/:id')
  @RequirePermission('integrations:manage')
  updateWebhook(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateWebhookDto,
    @Req() req: Request,
  ): Promise<WebhookDto> {
    return this.webhooks.update({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      input: body,
      meta: extractMeta(req),
    });
  }

  @Delete('webhooks/:id')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  revokeWebhook(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<WebhookDto> {
    return this.webhooks.revoke({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      meta: extractMeta(req),
    });
  }

  @Post('webhooks/:id/rotate-secret')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  rotateWebhookSecret(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<WebhookWithSecretDto> {
    return this.webhooks.rotateSecret({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      meta: extractMeta(req),
    });
  }

  /** Envío de prueba con datos de ejemplo (`ping` si no se elige evento). */
  @Post('webhooks/:id/test')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  testWebhook(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<WebhookTestResultDto> {
    // Cuerpo opcional: sin él (o vacío) se manda un `ping`.
    const parsed = TestWebhookSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_event',
        message: 'Evento de prueba no reconocido.',
      });
    }
    return this.webhooks.sendTest({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      event: parsed.data.event ?? 'ping',
      meta: extractMeta(req),
    });
  }

  @Get('webhooks/:id/deliveries')
  @RequirePermission('integrations:manage')
  async listWebhookDeliveries(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ): Promise<{ items: WebhookDeliveryDto[]; nextCursor: string | null; retentionDays: number }> {
    const limit = limitRaw ? Math.max(1, Math.min(200, Number(limitRaw) || 50)) : 50;
    const normalizedStatus =
      status === 'pending' || status === 'success' || status === 'failed' ? status : undefined;
    // `YYYY-MM-DD` = día del negocio (el servidor aplica su zona horaria y
    // «hasta» incluye el día entero); se siguen admitiendo instantes ISO.
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const parsedFrom = fromDate && !day.test(fromDate) ? new Date(fromDate) : undefined;
    const parsedTo = toDate && !day.test(toDate) ? new Date(toDate) : undefined;
    const page = await this.webhooks.listDeliveries(user.tenantId, id, {
      limit,
      ...(cursor ? { cursor } : {}),
      ...(normalizedStatus ? { status: normalizedStatus } : {}),
      ...(fromDate && day.test(fromDate) ? { fromDay: fromDate } : {}),
      ...(toDate && day.test(toDate) ? { toDay: toDate } : {}),
      ...(parsedFrom && !Number.isNaN(parsedFrom.getTime()) ? { fromDate: parsedFrom } : {}),
      ...(parsedTo && !Number.isNaN(parsedTo.getTime()) ? { toDate: parsedTo } : {}),
    });
    // Cuánto se guardan: lo enseña la pantalla del negocio.
    const { retentionDays } = await this.webhooks.retention(
      this.config.get('WEBHOOK_DELIVERIES_RETENTION_DAYS', { infer: true }),
    );
    return { ...page, retentionDays };
  }

  @Post('webhooks/:id/deliveries/retry-failed')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  retryFailedWebhookDeliveries(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<WebhookRetryAllResultDto> {
    return this.webhooks.retryAllFailed({
      tenantId: user.tenantId,
      userId: user.sub,
      id,
      meta: extractMeta(req),
    });
  }

  @Post('webhooks/:webhookId/deliveries/:deliveryId/retry')
  @RequirePermission('integrations:manage')
  @HttpCode(HttpStatus.OK)
  retryWebhookDelivery(
    @CurrentUser() user: AuthenticatedUser,
    @Param('webhookId', new ParseUUIDPipe()) webhookId: string,
    @Param('deliveryId', new ParseUUIDPipe()) deliveryId: string,
  ): Promise<{ queued: true }> {
    return this.webhooks.retryDelivery({
      tenantId: user.tenantId,
      webhookId,
      deliveryId,
    });
  }
}
