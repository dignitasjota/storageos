import { Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { type AdminWeeklyDigestResultDto } from '@storageos/shared';

import { Public } from '../../common/decorators/public.decorator';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { runManualAlert } from './alert-delivery';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { WeeklyDigestService } from './weekly-digest.service';

/** Disparo manual del resumen semanal de KPIs («enviar ahora»). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/weekly-digest')
export class WeeklyDigestController {
  constructor(
    private readonly digest: WeeklyDigestService,
    private readonly admin: PrismaAdminService,
  ) {}

  @RequireSuperadmin()
  @AdminAudit('admin.weekly_digest.sent_manually', undefined, { result: true })
  @Post('run')
  @HttpCode(HttpStatus.OK)
  async run(@CurrentSuperAdmin('sub') superAdminId: string): Promise<AdminWeeklyDigestResultDto> {
    return runManualAlert(this.admin, superAdminId, () => this.digest.sendWeeklyDigest());
  }
}
