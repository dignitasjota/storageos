import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import {
  UpdateAdminTelegramSchema,
  UpdateNoticePrefsSchema,
  UpdateTenantTelegramSchema,
  type AdminTelegramSettingsDto,
  type MyTelegramDto,
  type TelegramLinkDto,
  type TenantTelegramDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ThrottleWebhook } from '../../common/decorators/throttle-presets';
import { ThrottleLogin } from '../../common/decorators/throttle-presets';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { DailySummaryService } from '../dashboard/daily-summary.service';

import { TelegramBotService } from './telegram-bot.service';
import { TelegramLinksService } from './telegram-links.service';
import { TelegramClient } from './telegram.client';

import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

function extractMeta(req: Request): RequestMeta {
  const ua = req.headers['user-agent'];
  return {
    ...(req.ip ? { ipAddress: req.ip } : {}),
    ...(typeof ua === 'string' ? { userAgent: ua } : {}),
  };
}

class UpdateTenantTelegramDto extends createZodDto(UpdateTenantTelegramSchema) {}
class UpdateAdminTelegramDto extends createZodDto(UpdateAdminTelegramSchema) {}
class UpdateNoticePrefsDto extends createZodDto(UpdateNoticePrefsSchema) {}

/** Ajustes del negocio. Solo el propietario: el grupo no entiende de permisos. */
@Controller('settings/telegram')
@RequirePermission('settings:manage')
export class TelegramSettingsController {
  constructor(private readonly links: TelegramLinksService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<TenantTelegramDto> {
    this.assertOwner(user);
    return this.links.tenantSettings(user.tenantId);
  }

  @Put()
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateTenantTelegramDto,
    @Req() req: Request,
  ): Promise<TenantTelegramDto> {
    this.assertOwner(user);
    return this.links.updateTenant(user.tenantId, user.sub, body, extractMeta(req));
  }

  @Post('group-link')
  @HttpCode(HttpStatus.OK)
  groupLink(@CurrentUser() user: AuthenticatedUser): Promise<TelegramLinkDto> {
    this.assertOwner(user);
    return this.links.createLink(user.tenantId, null, user.sub);
  }

  @Patch('group')
  groupPrefs(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateNoticePrefsDto,
  ): Promise<TenantTelegramDto> {
    this.assertOwner(user);
    return this.links.updateGroupPrefs(user.tenantId, body.telegram ?? {});
  }

  @Delete('group')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unlinkGroup(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    this.assertOwner(user);
    await this.links.unlinkGroup(user.tenantId, user.sub);
  }

  private assertOwner(user: AuthenticatedUser): void {
    if (user.role === 'owner') return;
    throw new ForbiddenException({
      code: 'owner_only',
      message: 'Solo el propietario gestiona los avisos por Telegram del negocio.',
    });
  }
}

/** El Telegram de cada usuario. */
@Controller('me/telegram')
export class TelegramMeController {
  constructor(private readonly links: TelegramLinksService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<MyTelegramDto> {
    return this.links.mine(user.tenantId, user.sub);
  }

  @Post('link')
  @HttpCode(HttpStatus.OK)
  link(@CurrentUser() user: AuthenticatedUser): Promise<TelegramLinkDto> {
    return this.links.createLink(user.tenantId, user.sub, user.sub);
  }

  @Post('test')
  @ThrottleLogin()
  @HttpCode(HttpStatus.NO_CONTENT)
  async test(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.links.testMine(user.tenantId, user.sub);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async unlink(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.links.unlinkMine(user.tenantId, user.sub);
  }
}

/** El bot de la plataforma. */
@Controller('admin/telegram')
@Public()
@UseGuards(AdminGuard)
export class AdminTelegramController {
  constructor(private readonly bot: TelegramBotService) {}

  @Get()
  get(): Promise<AdminTelegramSettingsDto> {
    return this.bot.settings();
  }

  @Put()
  @RequireSuperadmin()
  @AdminAudit('admin.telegram.bot_changed')
  update(@Body() body: UpdateAdminTelegramDto): Promise<AdminTelegramSettingsDto> {
    return this.bot.save(body.botToken);
  }
}

interface TelegramChatRef {
  id: number | string;
  type: string;
  title?: string;
  first_name?: string;
  username?: string;
}

interface TelegramUpdate {
  update_id?: number;
  message?: {
    text?: string;
    chat: TelegramChatRef;
    from?: { id: number | string };
    sender_chat?: { id: number | string };
    migrate_to_chat_id?: number;
  };
  my_chat_member?: { chat: TelegramChatRef; new_chat_member: { status: string } };
}

/** Lo que Telegram nos manda: vincular, `/stop` y expulsiones del bot. */
@Controller({ path: 'webhooks/telegram', version: VERSION_NEUTRAL })
export class TelegramWebhookController {
  private readonly logger = new Logger(TelegramWebhookController.name);

  constructor(
    private readonly bot: TelegramBotService,
    private readonly client: TelegramClient,
    private readonly links: TelegramLinksService,
    private readonly summary: DailySummaryService,
  ) {}

  @Post()
  @Public()
  @ThrottleWebhook()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Headers('x-telegram-bot-api-secret-token') secret: string | undefined,
    @Body() update: TelegramUpdate,
  ): Promise<{ ok: true }> {
    if (!(await this.bot.isWebhookSecret(secret))) throw new ForbiddenException();
    try {
      if (typeof update?.update_id === 'number') {
        if (!(await this.links.firstTimeSeen(update.update_id))) return { ok: true };
      }
      await this.handle(update);
    } catch (err) {
      // Se responde 200 igualmente: si no, Telegram repite el mensaje sin fin.
      this.logger.warn(`[telegram] webhook: ${(err as Error).message}`);
    }
    return { ok: true };
  }

  private async handle(update: TelegramUpdate): Promise<void> {
    const member = update?.my_chat_member;
    if (member) {
      if (['left', 'kicked'].includes(member.new_chat_member.status)) {
        await this.links.forgetChat(String(member.chat.id), 'blocked');
      }
      return;
    }
    const message = update?.message;
    if (!message?.chat) return;
    const chatId = String(message.chat.id);
    if (message.migrate_to_chat_id) {
      await this.links.moveChat(chatId, String(message.migrate_to_chat_id));
      return;
    }
    const [command = '', argument] = (message.text ?? '').trim().split(/\s+/);
    // En un grupo el comando llega como `/start@nombre_del_bot`.
    const name = command.split('@')[0];
    if (name === '/start' && argument) {
      const isGroup = message.chat.type !== 'private';
      const reply = await this.links.redeem(argument, {
        id: chatId,
        isGroup,
        title: message.chat.title ?? message.chat.username ?? message.chat.first_name ?? 'Chat',
      });
      await this.reply(chatId, reply);
    } else if (name === '/stop') {
      // En un grupo solo lo apaga un administrador del grupo (`sender_chat` es
      // un administrador que escribe en nombre del grupo).
      if (
        message.chat.type !== 'private' &&
        String(message.sender_chat?.id) !== chatId &&
        !(await this.isGroupAdmin(chatId, message.from?.id))
      ) {
        await this.reply(chatId, 'Solo un administrador del grupo puede apagar los avisos.');
        return;
      }
      const removed = await this.links.forgetChat(chatId, 'stopped');
      await this.reply(
        chatId,
        removed ? 'Hecho: aquí ya no llegarán avisos.' : 'Este chat no tenía avisos activados.',
      );
    } else if (name === '/hoy') {
      if (await this.links.claimToday(chatId)) {
        await this.reply(chatId, await this.summary.todayForChat(chatId));
      }
    } else if (name === '/start') {
      await this.reply(
        chatId,
        'Para recibir avisos, conéctame desde TrasterOS: Perfil → Avisos → Telegram.',
      );
    }
  }

  private async isGroupAdmin(chatId: string, userId?: number | string): Promise<boolean> {
    const bot = await this.bot.active();
    if (!bot || userId === undefined) return false;
    return this.client.isChatAdmin(bot.token, chatId, String(userId)).catch(() => false);
  }

  private async reply(chatId: string, text: string): Promise<void> {
    const bot = await this.bot.active();
    if (bot) await this.client.send(bot.token, { chatId, text });
  }
}
