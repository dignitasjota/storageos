import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Modo recuperación (`RECOVERY_MODE`): para arrancar una copia restaurada sin que
 * actúe por su cuenta. Ni cobros, ni envíos, ni escalado de impagos, ni órdenes
 * a dispositivos. Apagado por defecto. Ver `docs/RUNBOOK.md`.
 *
 * Se lee de `process.env` directamente: hace falta antes de que exista el
 * contenedor de Nest.
 */
const ON = new Set(['true', '1', 'on', 'yes']);
const OFF = new Set(['', 'false', '0', 'off', 'no']);

export function parseRecoveryMode(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  if (ON.has(normalized)) return true;
  if (OFF.has(normalized)) return false;
  // Un valor mal escrito no puede dejar el freno quitado sin que nadie se entere.
  throw new Error(`RECOVERY_MODE no admite «${value}»: usa true o false`);
}

export function isRecoveryMode(): boolean {
  return parseRecoveryMode(process.env.RECOVERY_MODE);
}

export const RECOVERY_MODE_MESSAGE =
  'La aplicación está en modo recuperación: no se hacen cobros, envíos ni órdenes a equipos';

/** Corta una acción con efectos fuera ANTES de que escriba nada. */
export function assertNotRecovering(): void {
  if (!isRecoveryMode()) return;
  throw new ServiceUnavailableException({
    code: 'recovery_mode',
    message: RECOVERY_MODE_MESSAGE,
  });
}
