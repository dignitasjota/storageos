/**
 * Se importa ANTES que la app: las colas deciden al cargarse si crean workers.
 * Va como import sin nombres para que el orden de imports no lo mueva. Jest da a
 * cada fichero de pruebas su propio `process.env`.
 */
process.env.RECOVERY_MODE = 'true';
