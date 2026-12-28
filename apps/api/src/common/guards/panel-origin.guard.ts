import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { assertPanelOrigin, resolveOriginPolicy } from '../security/origin-policy';

import type { Env } from '../../config/env.schema';
import type { Request } from 'express';

/**
 * Para las rutas que leen o escriben la cookie de sesión del panel. Se puede
 * apagar con `ORIGIN_PROTECTION=off`.
 */
@Injectable()
export class PanelOriginGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(context: ExecutionContext): boolean {
    if (resolveOriginPolicy(this.config).protect) {
      assertPanelOrigin(context.switchToHttp().getRequest<Request>(), this.config);
    }
    return true;
  }
}
