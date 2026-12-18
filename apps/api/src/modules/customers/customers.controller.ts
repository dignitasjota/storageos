import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Put,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateCustomerSchema,
  type CustomerDto,
  type CustomerEmailStatusDto,
  SetCustomerBillToSchema,
  SetKycVerifiedSchema,
  SetMarketingPreferenceSchema,
  UpdateCustomerSchema,
  type ClearEmailBlockResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { CustomerScopeGuard } from '../../common/customer-scope';
import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { parsePageRequest, toPage } from '../../common/pagination';

import { CustomersService } from './customers.service';

import type { RequestMeta } from '../auth/auth.service';
import type { CustomerDuplicateDto, PageDto } from '@storageos/shared';
import type { Request } from 'express';

class CreateCustomerDto extends createZodDto(CreateCustomerSchema) {}
class UpdateCustomerDto extends createZodDto(UpdateCustomerSchema) {}
class SetCustomerBillToDto extends createZodDto(SetCustomerBillToSchema) {}
class SetKycVerifiedDto extends createZodDto(SetKycVerifiedSchema) {}
class SetMarketingPreferenceDto extends createZodDto(SetMarketingPreferenceSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

@Controller('customers')
@UseGuards(CustomerScopeGuard)
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  /** Página de la lista (cursor + búsqueda) para el panel. Antes de `:id`. */
  @RequirePermission('customers:read')
  @Get('page')
  async page(
    @CurrentUser() user: AuthenticatedUser,
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<PageDto<CustomerDto>> {
    const page = parsePageRequest(cursor, limit);
    const rows = await this.customers.list(user.tenantId, {
      page,
      ...(search ? { search } : {}),
      facilityScope: user.facilityScope ?? null,
    });
    return toPage(rows, page);
  }

  /** Posibles duplicados al dar de alta o editar. Antes de `:id`. */
  @RequirePermission('customers:read')
  @Get('duplicates')
  duplicates(
    @CurrentUser() user: AuthenticatedUser,
    @Query('email') email?: string,
    @Query('phone') phone?: string,
    @Query('documentNumber') documentNumber?: string,
    @Query('excludeId') excludeId?: string,
  ): Promise<CustomerDuplicateDto[]> {
    return this.customers.duplicates(
      user.tenantId,
      {
        ...(email ? { email } : {}),
        ...(phone ? { phone } : {}),
        ...(documentNumber ? { documentNumber } : {}),
        ...(excludeId ? { excludeId } : {}),
      },
      user.facilityScope ?? null,
    );
  }

  @RequirePermission('customers:read')
  @Get()
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('search') search?: string,
  ): Promise<CustomerDto[]> {
    return this.customers.list(user.tenantId, {
      ...(search ? { search } : {}),
      facilityScope: user.facilityScope ?? null,
    });
  }

  @RequirePermission('customers:read')
  @Get(':id')
  async detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CustomerDto> {
    return this.customers.detail(user.tenantId, id);
  }

  @RequirePermission('customers:write')
  @Post()
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: CreateCustomerDto,
    @Req() req: Request,
  ): Promise<CustomerDto> {
    return this.customers.create({
      tenantId: user.tenantId,
      userId: user.sub,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('customers:write')
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateCustomerDto,
    @Req() req: Request,
  ): Promise<CustomerDto> {
    return this.customers.update({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('customers:write')
  @Put(':id/bill-to')
  async setBillTo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetCustomerBillToDto,
    @Req() req: Request,
  ): Promise<CustomerDto> {
    return this.customers.setBillTo({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('customers:delete')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
    @Query('confirmDebt') confirmDebt?: string,
  ): Promise<void> {
    await this.customers.softDelete({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      confirmDebt: confirmDebt === '1',
      meta: extractMeta(req),
    });
  }

  /** Estado del email del inquilino: bloqueos, último correo sin entregar y errata. */
  @RequirePermission('customers:read')
  @Get(':id/email-status')
  emailStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CustomerEmailStatusDto> {
    return this.customers.emailStatus(user.tenantId, id);
  }

  @RequirePermission('customers:write')
  @Post(':id/email-status/clear')
  @HttpCode(HttpStatus.OK)
  clearEmailBlock(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ClearEmailBlockResultDto> {
    return this.customers.clearEmailBlock({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      meta: extractMeta(req),
    });
  }

  /** Comunicaciones comerciales del cliente (false = se da de baja). */
  @RequirePermission('customers:write')
  @Post(':id/marketing')
  @HttpCode(HttpStatus.OK)
  setMarketing(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetMarketingPreferenceDto,
    @Req() req: Request,
  ): Promise<CustomerDto> {
    return this.customers.setMarketing({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      subscribed: input.subscribed,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('customers:write')
  @Post(':id/kyc')
  async setKyc(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetKycVerifiedDto,
    @Req() req: Request,
  ): Promise<CustomerDto> {
    return this.customers.setKycVerified({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId: id,
      input,
      meta: extractMeta(req),
    });
  }
}
