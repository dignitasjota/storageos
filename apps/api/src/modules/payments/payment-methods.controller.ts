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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateSetupIntentSchema,
  type PaymentMethodDto,
  RegisterPaymentMethodSchema,
  type SetupIntentResponseDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { CustomerScopeGuard } from '../../common/customer-scope';
import { assertCustomerVisible } from '../../common/customer-scope';
import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PrismaService } from '../database/prisma.service';

import { PaymentMethodsService } from './payment-methods.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

class CreateSetupIntentDto extends createZodDto(CreateSetupIntentSchema) {}
class RegisterPaymentMethodDto extends createZodDto(RegisterPaymentMethodSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

@Controller()
export class PaymentMethodsController {
  constructor(
    private readonly pms: PaymentMethodsService,
    private readonly prisma: PrismaService,
  ) {}

  /** ¿Se puede registrar tarjeta/IBAN por Stripe? (si no, la UI oculta el formulario). */
  @RequirePermission('payments:read')
  @Get('payment-methods/options')
  async options(@CurrentUser() user: AuthenticatedUser): Promise<{ cardPayments: boolean }> {
    return { cardPayments: await this.pms.cardPaymentsAvailable(user.tenantId) };
  }

  @RequirePermission('payments:read')
  @UseGuards(CustomerScopeGuard)
  @Get('customers/:customerId/payment-methods')
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
  ): Promise<PaymentMethodDto[]> {
    return this.pms.list(user.tenantId, customerId);
  }

  @RequirePermission('payments:charge')
  @Post('payment-methods/setup-intent')
  @HttpCode(HttpStatus.OK)
  async setupIntent(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: CreateSetupIntentDto,
  ): Promise<SetupIntentResponseDto> {
    await assertCustomerVisible(this.prisma, user.tenantId, user.facilityScope, input.customerId);
    return this.pms.createSetupIntent(user.tenantId, input);
  }

  @RequirePermission('payments:charge')
  @Post('payment-methods')
  async register(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: RegisterPaymentMethodDto,
    @Req() req: Request,
  ): Promise<PaymentMethodDto> {
    await assertCustomerVisible(this.prisma, user.tenantId, user.facilityScope, input.customerId);
    return this.pms.register({
      tenantId: user.tenantId,
      userId: user.sub,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('payments:charge')
  @Delete('payment-methods/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    if (user.facilityScope) {
      const method = await this.prisma.withTenant(
        (tx) => tx.paymentMethod.findUnique({ where: { id }, select: { customerId: true } }),
        user.tenantId,
      );
      if (method) {
        await assertCustomerVisible(
          this.prisma,
          user.tenantId,
          user.facilityScope,
          method.customerId,
        );
      }
    }
    await this.pms.remove({
      tenantId: user.tenantId,
      userId: user.sub,
      paymentMethodId: id,
      meta: extractMeta(req),
    });
  }
}
