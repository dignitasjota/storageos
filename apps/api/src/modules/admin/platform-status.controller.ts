import { Controller, Get } from '@nestjs/common';

import { Public } from '../../common/decorators/public.decorator';

import { SupportServiceStatusService } from './support-service-status.service';

import type { PublicServiceStatusDto } from '@storageos/shared';

/** Estado del servicio para la página pública. Sin datos de ningún negocio. */
@Public()
@Controller('platform-status')
export class PlatformStatusController {
  constructor(private readonly status: SupportServiceStatusService) {}

  @Get()
  get(): Promise<PublicServiceStatusDto> {
    return this.status.getPublic();
  }
}
