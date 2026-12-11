import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { type AccountNoticePrefsDto, UpdateAccountNoticePrefsSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AccountNoticesService } from './account-notices.service';
import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

class UpdateAccountNoticePrefsDto extends createZodDto(UpdateAccountNoticePrefsSchema) {}

/**
 * Qué avisos opcionales quiere cada superadmin. Los de la seguridad de su propia
 * cuenta no están aquí: van siempre.
 */
@Public()
@UseGuards(AdminGuard)
@RequireSuperadmin()
@Controller('admin/auth/account-notices')
export class AccountNoticesController {
  constructor(private readonly notices: AccountNoticesService) {}

  @Get()
  get(@CurrentSuperAdmin() me: AuthenticatedSuperAdmin): Promise<AccountNoticePrefsDto> {
    return this.notices.getPrefs(me.sub);
  }

  @AdminAudit('admin.super_admin.notice_prefs_updated', undefined, { values: true })
  @Put()
  update(
    @CurrentSuperAdmin() me: AuthenticatedSuperAdmin,
    @Body() input: UpdateAccountNoticePrefsDto,
  ): Promise<AccountNoticePrefsDto> {
    return this.notices.updatePrefs(me.sub, input);
  }
}
