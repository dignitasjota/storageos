/**
 * Primer import del API y del worker (lo hace `instrument.ts`): con
 * `RECOVERY_MODE` o en staging, nada sale fuera desde el arranque.
 */
import { isStaging, prepareStaging } from '../staging/staging';

import { installEgressGuard } from './egress-guard';
import { isRecoveryMode } from './recovery-mode';

if (isStaging()) {
  prepareStaging();
  installEgressGuard();
  process.stderr.write('STAGING: proveedores simulados y sin salidas al exterior\n');
}

if (isRecoveryMode()) {
  installEgressGuard();
  process.stderr.write(
    'MODO RECUPERACIÓN ACTIVO: sin cobros, envíos, escalado de impagos ni órdenes a equipos\n',
  );
}
