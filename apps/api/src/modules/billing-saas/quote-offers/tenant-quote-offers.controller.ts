import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';

import { QuoteOfferAcceptanceService } from './quote-offer-acceptance.service';

import type { TenantQuoteOfferDto, TenantSubscriptionDto } from '@storageos/shared';
import type { Request } from 'express';

/**
 * Propuestas de cuota que TrasterOS le ha enviado al tenant (también las que
 * recibió siendo lead): verlas y aceptarlas desde Suscripción.
 */
@Controller('settings/saas-billing/offers')
@RequirePermission('billing:configure')
export class TenantQuoteOffersController {
  constructor(private readonly offers: QuoteOfferAcceptanceService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<TenantQuoteOfferDto[]> {
    return this.offers.listOpen(user.tenantId);
  }

  /** Acepta la propuesta: le asigna el plan, el ciclo, los extras y el cupón. */
  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  accept(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    const ua = req.header('user-agent');
    return this.offers.accept(user.tenantId, id, {
      userId: user.sub,
      meta: { ...(ua ? { userAgent: ua } : {}), ...(req.ip ? { ipAddress: req.ip } : {}) },
    });
  }
}
