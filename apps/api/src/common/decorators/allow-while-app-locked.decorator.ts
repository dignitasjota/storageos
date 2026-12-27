import { SetMetadata } from '@nestjs/common';

export const ALLOW_WHILE_APP_LOCKED_KEY = 'allowWhileAppLocked';

/**
 * Rutas que siguen abiertas con la app bloqueada: las que hacen falta para
 * desbloquearla, pintar la pantalla de bloqueo o salir.
 */
export const AllowWhileAppLocked = () => SetMetadata(ALLOW_WHILE_APP_LOCKED_KEY, true);
