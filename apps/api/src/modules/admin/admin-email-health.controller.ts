import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  EmailAddressSchema,
  UpdateEmailHealthSettingsSchema,
  type EmailHealthThresholds,
  type PlatformEmailAddressDto,
  type PlatformEmailHealthDto,
  type UnblockEmailAddressResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminEmailHealthService } from './admin-email-health.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

class UpdateEmailHealthSettingsDto extends createZodDto(UpdateEmailHealthSettingsSchema) {}
class EmailAddressDto extends createZodDto(EmailAddressSchema) {}

/**
 * Salud de la entrega y ficha de una dirección en «Correos enviados».
 * Leer: también soporte; cambiar umbrales y desbloquear: rol superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-log')
export class AdminEmailHealthController {
  constructor(private readonly health: AdminEmailHealthService) {}

  /** Rebotes, quejas y fallos de 30 días: en total, por proveedor y por tipo. */
  @Get('health')
  get(): Promise<PlatformEmailHealthDto> {
    return this.health.health();
  }

  /** Umbrales a partir de los que sale el aviso en «Hoy». */
  @Put('health/settings')
  @RequireSuperadmin()
  @AdminAudit('admin.email_health.settings_updated', 'platform_email_settings', { values: true })
  updateSettings(@Body() body: UpdateEmailHealthSettingsDto): Promise<EmailHealthThresholds> {
    return this.health.updateThresholds(body);
  }

  /** Ficha de una dirección (sus correos se piden con `GET /admin/email-log?recipient=`). */
  @Get('address')
  address(
    @CurrentSuperAdmin() viewer: AuthenticatedSuperAdmin,
    @Query('email') email?: string,
  ): Promise<PlatformEmailAddressDto> {
    const parsed = EmailAddressSchema.safeParse({ email: email ?? '' });
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_email', message: 'Email no válido' });
    }
    return this.health.address(parsed.data.email, {
      hideAdminAlerts: viewer.role !== 'superadmin',
    });
  }

  /**
   * Quita el bloqueo total de la dirección (el buzón vuelve a funcionar),
   * también en Brevo. Queda en el registro con la dirección y el resultado.
   */
  @Post('address/unblock')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  @AdminAudit('admin.email_address.unblocked', 'email_address', { values: true, result: true })
  unblock(@Body() body: EmailAddressDto): Promise<UnblockEmailAddressResultDto> {
    return this.health.unblock(body.email);
  }
}
