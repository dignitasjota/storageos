/**
 * Cuánto se da por «procesándose» un aviso de una pasarela. Pasado ese tiempo
 * sin terminar, se entiende que el proceso se apagó y el reintento vuelve a entrar.
 */
export const EVENT_PROCESSING_MS = 10 * 60_000;
