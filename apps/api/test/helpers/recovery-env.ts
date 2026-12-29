/**
 * Se importa ANTES que la app: las colas deciden al cargarse si crean workers.
 */
export const previousRecoveryMode = process.env.RECOVERY_MODE;
process.env.RECOVERY_MODE = 'true';
