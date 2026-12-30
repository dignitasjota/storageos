import { parseRecoveryWorkerPlan } from '../../config/recovery-worker';

/**
 * Bloqueo central de llamadas externas en modo recuperación del worker.
 *
 * Con `RECOVERY_WORKER_MODE=true` ningún proveedor externo debe ejecutarse
 * (Redsys, Stripe, GoCardless, Holded, AEAT, correo, WhatsApp, Telegram,
 * webhooks salientes, Google, Sistrix, PageSpeed, Meta, Brevo, rastreo de
 * webs). Es independiente de la allowlist de colas: aunque una cola esté
 * autorizada, sus llamadas externas se bloquean.
 *
 * Una llamada bloqueada lanza `RecoveryBlockedError`. El llamador NUNCA debe
 * tratarla como éxito: la operación queda pendiente o fallida, identificada
 * como bloqueada, sin marcar nada como enviado, cobrado o aceptado.
 */
export class RecoveryBlockedError extends Error {
  readonly code = 'recovery_blocked';

  constructor(readonly target: string) {
    super(`Modo recuperación: la llamada a ${target} está bloqueada y no se ha ejecutado.`);
    this.name = 'RecoveryBlockedError';
  }
}

/** true si el proceso está en modo recuperación (válido o no). */
export function recoveryBlocksExternal(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseRecoveryWorkerPlan(env).active;
}

/** Lanza `RecoveryBlockedError` si el modo recuperación está activo. */
export function assertRecoveryExternalAllowed(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (recoveryBlocksExternal(env)) throw new RecoveryBlockedError(target);
}

/**
 * Estado de readiness del proceso. `applied` se marca cuando las pausas de
 * colas de recuperación ya están escritas en Redis (ver
 * `applyRecoveryBeforeStart`). Antes de eso, en modo recuperación el proceso
 * está vivo pero NO listo.
 */
let restrictionsApplied = false;

export function markRecoveryRestrictionsApplied(): void {
  restrictionsApplied = true;
}

/** Solo para tests: vuelve al estado inicial. */
export function resetRecoveryRestrictionsForTests(): void {
  restrictionsApplied = false;
}

/**
 * Listo para procesar trabajos. En modo normal siempre; en modo recuperación
 * solo con un plan válido Y las restricciones aplicadas.
 */
export function recoveryWorkerReady(env: NodeJS.ProcessEnv = process.env): boolean {
  const plan = parseRecoveryWorkerPlan(env);
  if (!plan.active) return true;
  return plan.valid && restrictionsApplied;
}

/**
 * Hosts a los que el modo recuperación SÍ permite salir con `fetch`. Vacío por
 * defecto: ninguna salida externa. Se configura con
 * `RECOVERY_ALLOWED_OUTBOUND_HOSTS` (lista separada por comas, p. ej. el host
 * de un dispositivo o gateway de acceso que el operador decida mantener). El
 * almacenamiento (MinIO) y Redis no usan `fetch`, así que no necesitan figurar.
 */
export function parseAllowedOutboundHosts(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host !== ''),
  );
}

type FetchInput = Parameters<typeof fetch>[0];

let originalFetch: typeof fetch | null = null;

/**
 * Punto de salida común de todo cliente basado en `fetch` (Redsys, GoCardless,
 * Holded, Brevo, Resend, Telegram, WhatsApp, Google, Meta, Sistrix, PageSpeed,
 * Ga4, Ads, webhooks de la plataforma…). Con el modo recuperación activo,
 * cualquier petición a un host que no esté en `RECOVERY_ALLOWED_OUTBOUND_HOSTS`
 * rechaza con `RecoveryBlockedError` antes de salir de la máquina.
 *
 * Idempotente. Devuelve true si el guard está instalado.
 */
export function installRecoveryFetchGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!recoveryBlocksExternal(env)) return false;
  if (originalFetch) return true;
  const allowed = parseAllowedOutboundHosts(env.RECOVERY_ALLOWED_OUTBOUND_HOSTS);
  const base = globalThis.fetch;
  originalFetch = base;
  globalThis.fetch = ((input: FetchInput, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return Promise.reject(new RecoveryBlockedError('una URL no válida'));
    }
    if (!allowed.has(host)) {
      return Promise.reject(new RecoveryBlockedError(`una petición saliente a ${host}`));
    }
    return base(input, init);
  }) as typeof fetch;
  return true;
}

/** Quita el guard (solo tests o reversión en caliente). */
export function uninstallRecoveryFetchGuard(): void {
  if (!originalFetch) return;
  globalThis.fetch = originalFetch;
  originalFetch = null;
}
