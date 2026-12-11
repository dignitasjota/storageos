import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateSecurityBlockSchema,
  type SecurityBlockDto,
  type SecurityBlockHistoryDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { SecurityBlocksService } from '../security-events/security-blocks.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Request } from 'express';

class CreateSecurityBlockDto extends createZodDto(CreateSecurityBlockSchema) {}

@Public()
@UseGuards(AdminGuard)
@Controller('admin/security-blocks')
export class SecurityBlocksController {
  constructor(private readonly blocks: SecurityBlocksService) {}

  @Get()
  list(): Promise<SecurityBlockDto[]> {
    return this.blocks.list();
  }

  @Get('history')
  history(@Query('value') value?: string): Promise<SecurityBlockHistoryDto[]> {
    return this.blocks.history(typeof value === 'string' ? value.slice(0, 320) : undefined);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.security_block.created', undefined, { values: true })
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  async create(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Body() input: CreateSecurityBlockDto,
    @Req() req: Request,
  ): Promise<void> {
    await this.blocks.create(input, { id: actor.sub, ipAddress: req.ip });
  }

  @RequireSuperadmin()
  // Se devuelve lo quitado para que el registro diga qué era (la respuesta 204
  // sale vacía igualmente).
  @AdminAudit('admin.security_block.removed', undefined, { result: true })
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentSuperAdmin() actor: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<SecurityBlockDto> {
    return this.blocks.remove(id, actor.sub);
  }
}
