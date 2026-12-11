import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { isSupportSession } from '../../common/impersonation/support-session';

import { NotificationsService } from './notifications.service';

import type { NotificationListDto } from '@storageos/shared';

// Ningún método tenía `@RequirePermission` (ni de clase): cualquier usuario
// autenticado del tenant podía leer/marcar la bandeja sin que el guard
// exigiera nada más que la sesión. `notifications:read` va en TODOS los
// roles base (no cambia el acceso de nadie hoy), pero hace el permiso
// exigible para un rol personalizado que no lo incluya — mismo criterio ya
// aplicado a `AnalyticsController`.
const viewer = (u: AuthenticatedUser) => ({
  userId: u.sub,
  facilityScope: u.facilityScope ?? null,
});

@RequirePermission('notifications:read')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('limit') limit?: string,
  ): Promise<NotificationListDto> {
    const take = Math.min(Math.max(Number.parseInt(limit ?? '', 10) || 20, 1), 200);
    return this.notifications.list(user.tenantId, viewer(user), take);
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    // El soporte no marca como leídos los avisos de la persona.
    if (isSupportSession(user)) return;
    await this.notifications.markRead(user.tenantId, viewer(user), id);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markAllRead(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    if (isSupportSession(user)) return;
    await this.notifications.markAllRead(user.tenantId, viewer(user));
  }
}
