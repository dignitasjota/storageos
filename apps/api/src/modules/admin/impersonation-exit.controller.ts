import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';

import { AdminImpersonationAuditService } from './admin-impersonation-audit.service';

import type { Request } from 'express';

/**
 * La única acción que hace una sesión de soporte sobre sí misma: terminarse.
 * La llama el botón «Salir» del panel del negocio con su propio token.
 */
@Controller('impersonation')
export class ImpersonationExitController {
  constructor(private readonly audit: AdminImpersonationAuditService) {}

  @Post('end')
  @HttpCode(HttpStatus.NO_CONTENT)
  async end(@CurrentUser() user: AuthenticatedUser, @Req() req: Request): Promise<void> {
    // Con una sesión normal no hay nada que terminar.
    if (!user.impersonation) return;
    await this.audit.endOwn(user.impersonation.id, {
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }
}
