import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  AddTicketMessageSchema,
  MessageAttachmentUploadSchema,
  type MessageAttachmentUploadDto,
  type AdminSupportTicketsPageDto,
  AssignTicketSchema,
  type SupportTicketDto,
  type SupportTicketMessageDto,
  SupportTicketPriorityEnum,
  type SupportTicketPriorityValue,
  SupportTicketStatusEnum,
  type SupportTicketStatusValue,
  TransitionTicketSchema,
  UpdateAdminTicketSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { realtimeChannels, RealtimeService } from '../realtime/realtime.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { ADMIN_TICKETS_CURSOR, SupportTicketsService } from './support-tickets.service';

import type { Request, Response } from 'express';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class AddTicketMessageDto extends createZodDto(AddTicketMessageSchema) {}
class AttachmentUploadDto extends createZodDto(MessageAttachmentUploadSchema) {}
class TransitionTicketDto extends createZodDto(TransitionTicketSchema) {}
class AssignTicketDto extends createZodDto(AssignTicketSchema) {}
class UpdateTicketDto extends createZodDto(UpdateAdminTicketSchema) {}

interface ReqMetaInfo {
  ipAddress: string | null;
  userAgent: string | null;
}

function extractMeta(req: Request): ReqMetaInfo {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent') ?? null,
  };
}

/**
 * Cara super admin del modulo de soporte. Ve todos los tickets y los
 * mensajes internos.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/support/tickets')
export class SupportTicketsAdminController {
  constructor(
    private readonly tickets: SupportTicketsService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Avisos en vivo del panel admin: un ticket ha cambiado. */
  @Get('stream')
  async stream(@Res() res: Response): Promise<void> {
    await this.realtime.stream(res, [realtimeChannels.admin]);
  }

  @Get()
  async list(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('tenantId') tenantId?: string,
    @Query('assignedAdminId') assignedAdminId?: string,
    @Query('priority') priority?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<AdminSupportTicketsPageDto> {
    const parsedStatus =
      status && SupportTicketStatusEnum.safeParse(status).success
        ? (status as SupportTicketStatusValue)
        : undefined;
    const parsedPriority =
      priority && SupportTicketPriorityEnum.safeParse(priority).success
        ? (priority as SupportTicketPriorityValue)
        : undefined;
    // `assignedAdminId=none` son los que no tiene nadie.
    for (const id of [tenantId, assignedAdminId === 'none' ? undefined : assignedAdminId]) {
      if (id && !UUID_RE.test(id)) throw new BadRequestException({ code: 'invalid_id' });
    }
    if (cursor && !ADMIN_TICKETS_CURSOR.test(cursor)) {
      throw new BadRequestException({ code: 'invalid_cursor' });
    }
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    return this.tickets.listForAdmin(
      {
        ...(search ? { search } : {}),
        ...(parsedStatus ? { status: parsedStatus } : {}),
        ...(parsedPriority ? { priority: parsedPriority } : {}),
        ...(tenantId ? { tenantId } : {}),
        ...(assignedAdminId
          ? { assignedAdminId: assignedAdminId === 'none' ? null : assignedAdminId }
          : {}),
      },
      {
        ...(cursor ? { cursor } : {}),
        ...(parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      },
    );
  }

  /** Nº de tickets abiertos esperando respuesta del admin — badge del menú. */
  @Get('open-count')
  async openCount(): Promise<{ count: number }> {
    return { count: await this.tickets.countOpenForAdmin() };
  }

  @Get(':id')
  async detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<SupportTicketDto> {
    return this.tickets.detailForAdmin(id);
  }

  @AdminAudit('admin.support.ticket_updated', 'support_ticket', { values: true })
  @Patch(':id')
  update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateTicketDto,
    @Req() req: Request,
  ): Promise<SupportTicketDto> {
    return this.tickets.updateAsAdmin({
      superAdminId: admin.sub,
      ticketId: id,
      input,
      meta: extractMeta(req),
    });
  }

  /** URL firmada para adjuntar una imagen o PDF a la respuesta. */
  @Post(':id/attachments/upload-url')
  @HttpCode(HttpStatus.OK)
  uploadUrl(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AttachmentUploadDto,
  ): Promise<MessageAttachmentUploadDto> {
    return this.tickets.requestAttachmentUploadAsAdmin(id, body.mimeType);
  }

  @AdminAudit('admin.support.message_sent', 'support_ticket')
  @Post(':id/messages')
  @HttpCode(HttpStatus.CREATED)
  async addMessage(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AddTicketMessageDto,
    @Req() req: Request,
  ): Promise<SupportTicketMessageDto> {
    return this.tickets.addMessageAsAdmin({
      superAdminId: admin.sub,
      ticketId: id,
      input,
      meta: extractMeta(req),
    });
  }

  @AdminAudit('admin.support.ticket_transitioned', 'support_ticket', { values: true })
  @Post(':id/transition')
  @HttpCode(HttpStatus.OK)
  async transition(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: TransitionTicketDto,
    @Req() req: Request,
  ): Promise<SupportTicketDto> {
    return this.tickets.transition({
      superAdminId: admin.sub,
      ticketId: id,
      input,
      meta: extractMeta(req),
    });
  }

  @AdminAudit('admin.support.ticket_assigned', 'support_ticket', { values: true })
  @Post(':id/assign')
  @HttpCode(HttpStatus.OK)
  async assign(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AssignTicketDto,
    @Req() req: Request,
  ): Promise<SupportTicketDto> {
    return this.tickets.assign({
      superAdminId: admin.sub,
      ticketId: id,
      input,
      meta: extractMeta(req),
    });
  }
}
