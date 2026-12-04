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
} from '@nestjs/common';
import {
  CreateInsurancePlanSchema,
  type InsurancePlanDto,
  type InsuredUnitsDto,
  UpdateInsurancePlanSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { resolveAnalyticsScope } from '../analytics/analytics-scope';
import { tenantTimezone } from '../analytics/business-metrics';
import { PrismaService } from '../database/prisma.service';

import { InsuranceReportsService } from './insurance-reports.service';
import { InsuranceService } from './insurance.service';

class CreateInsurancePlanDto extends createZodDto(CreateInsurancePlanSchema) {}
class UpdateInsurancePlanDto extends createZodDto(UpdateInsurancePlanSchema) {}

@Controller('insurance-plans')
@RequireFeature('insurance')
export class InsuranceController {
  constructor(
    private readonly insurance: InsuranceService,
    private readonly reports: InsuranceReportsService,
    private readonly prisma: PrismaService,
  ) {}

  /** Unidades con seguro en un día (por defecto hoy), con el local elegido. */
  @RequirePermission('insurance:read', 'contracts:read')
  @Get('insured')
  async insured(
    @CurrentUser() user: AuthenticatedUser,
    @Query('atDate') atDate?: string,
    @Query('facilityId') facilityId?: string,
  ): Promise<InsuredUnitsDto> {
    if (atDate && !/^\d{4}-\d{2}-\d{2}$/.test(atDate)) {
      throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
    }
    const scope = resolveAnalyticsScope(user.facilityScope ?? null, facilityId);
    const timezone = await this.prisma.withTenant(
      (tx) => tenantTimezone(tx, user.tenantId),
      user.tenantId,
    );
    return this.reports.insuredAt(user.tenantId, scope, timezone, atDate);
  }

  @RequirePermission('insurance:read')
  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('onlyActive') onlyActive?: string,
  ): Promise<InsurancePlanDto[]> {
    return this.insurance.list(user.tenantId, onlyActive === 'true');
  }

  @RequirePermission('insurance:manage')
  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateInsurancePlanDto,
  ): Promise<InsurancePlanDto> {
    return this.insurance.create(user.tenantId, body);
  }

  @RequirePermission('insurance:manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateInsurancePlanDto,
  ): Promise<InsurancePlanDto> {
    return this.insurance.update(user.tenantId, id, body);
  }

  @RequirePermission('insurance:manage')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.insurance.remove(user.tenantId, id);
  }
}
