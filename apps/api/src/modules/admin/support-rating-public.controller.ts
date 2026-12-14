import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { RateByLinkSchema, type RateByLinkContextDto } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { SupportTicketsService } from './support-tickets.service';

class RateByLinkDto extends createZodDto(RateByLinkSchema) {}

/** Valorar un ticket desde el enlace del correo (firmado, sin sesión). */
@Public()
@Controller('public/support-rating')
export class PublicSupportRatingController {
  constructor(private readonly tickets: SupportTicketsService) {}

  @Get(':token')
  context(@Param('token') token: string): Promise<RateByLinkContextDto> {
    return this.tickets.ratingContext(token);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token')
  @HttpCode(HttpStatus.OK)
  rate(@Param('token') token: string, @Body() body: RateByLinkDto): Promise<RateByLinkContextDto> {
    return this.tickets.rateByLink(token, body);
  }
}
