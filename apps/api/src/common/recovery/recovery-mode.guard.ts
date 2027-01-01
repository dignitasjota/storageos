import { Injectable, ServiceUnavailableException, type CanActivate } from '@nestjs/common';

import { isStaging } from '../staging/staging';

import { assertNotRecovering } from './recovery-mode';

/**
 * Para las rutas por las que un equipo recoge órdenes: con los datos de una
 * copia, el gateway se queda con lo que ya tiene (más reciente) y lo reintenta.
 * En staging tampoco: un equipo real abriría una puerta real.
 */
@Injectable()
export class RecoveryModeGuard implements CanActivate {
  canActivate(): boolean {
    assertNotRecovering();
    if (isStaging()) {
      throw new ServiceUnavailableException({
        code: 'staging_no_devices',
        message: 'En staging no se atienden equipos reales',
      });
    }
    return true;
  }
}
