import { Injectable, type CanActivate } from '@nestjs/common';

import { assertNotRecovering } from './recovery-mode';

/**
 * Para las rutas por las que un equipo recoge órdenes: con los datos de una
 * copia, el gateway se queda con lo que ya tiene (más reciente) y lo reintenta.
 */
@Injectable()
export class RecoveryModeGuard implements CanActivate {
  canActivate(): boolean {
    assertNotRecovering();
    return true;
  }
}
