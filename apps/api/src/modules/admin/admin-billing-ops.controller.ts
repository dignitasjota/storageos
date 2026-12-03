import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RecordInstallmentPaymentSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { InstallmentPaymentService } from '../billing-saas/installment-payment.service';
import { PlatformDunningService } from '../billing-saas/platform-dunning.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminBillingOpsService } from './admin-billing-ops.service';
import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type {
  AdminInstallmentPaymentResultDto,
  AdminBillingCalendarDto,
  AdminReceivablesDto,
  AdminTenantAccountDto,
} from '@storageos/shared';

class RecordInstallmentPaymentDto extends createZodDto(RecordInstallmentPaymentSchema) {}

const clamp = (v: string | undefined, def: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : def;
};

/** Pagos de los tenants a TrasterOS: cuenta, cobros pendientes y calendario. */
@Public()
@Controller('admin')
@UseGuards(AdminGuard)
export class AdminBillingOpsController {
  constructor(
    private readonly service: AdminBillingOpsService,
    private readonly dunning: PlatformDunningService,
    private readonly installments: InstallmentPaymentService,
  ) {}

  @Get('tenants/:id/account')
  account(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantAccountDto> {
    return this.service.account(id);
  }

  @Get('billing/receivables')
  receivables(): Promise<AdminReceivablesDto> {
    return this.service.receivables();
  }

  /** «Enviar recordatorio ahora»: el aviso de impago, sin contar como paso. */
  @RequireSuperadmin()
  @AdminAudit('admin.billing.reminder_sent')
  @Post('billing/receivables/:tenantId/remind')
  @HttpCode(HttpStatus.OK)
  remind(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
  ): Promise<{ recipients: number }> {
    return this.dunning.remindNow(tenantId);
  }

  /**
   * «Registrar pago» marcando las cuotas que paga (la cuota y los meses de cada
   * extra): las salda exactamente y reparte lo cobrado entre los pagos.
   */
  @RequireSuperadmin()
  @AdminAudit('admin.tenant.saas_payment_installments', 'tenant', { values: true })
  @Post('tenants/:tenantId/saas-payments/installments')
  @HttpCode(HttpStatus.CREATED)
  recordInstallments(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() input: RecordInstallmentPaymentDto,
  ): Promise<AdminInstallmentPaymentResultDto> {
    return this.installments.record(tenantId, input);
  }

  @Get('billing/calendar')
  calendar(
    @Query('days') days?: string,
    @Query('pastDays') pastDays?: string,
  ): Promise<AdminBillingCalendarDto> {
    return this.service.calendar(clamp(days, 60, 366), clamp(pastDays, 14, 90));
  }
}
