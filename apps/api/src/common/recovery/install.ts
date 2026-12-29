/**
 * Primer import del API y del worker (lo hace `instrument.ts`): con
 * `RECOVERY_MODE` activo, nada sale fuera desde el arranque.
 */
import { installEgressGuard } from './egress-guard';
import { isRecoveryMode } from './recovery-mode';

if (isRecoveryMode()) {
  installEgressGuard();
  process.stderr.write(
    'MODO RECUPERACIÓN ACTIVO: sin cobros, envíos, escalado de impagos ni órdenes a equipos\n',
  );
}
