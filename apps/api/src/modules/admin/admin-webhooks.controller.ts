import { Controller, Get, UseGuards } from '@nestjs/common';

import { Public } from '../../common/decorators/public.decorator';

import { AdminWebhooksService } from './admin-webhooks.service';
import { AdminGuard } from './admin.guard';

import type { AdminWebhooksHealthDto } from '@storageos/shared';

/** Salud de los webhooks salientes de todos los negocios (superadmin y soporte). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/webhooks')
export class AdminWebhooksController {
  constructor(private readonly webhooks: AdminWebhooksService) {}

  @Get('health')
  health(): Promise<AdminWebhooksHealthDto> {
    return this.webhooks.health();
  }
}
