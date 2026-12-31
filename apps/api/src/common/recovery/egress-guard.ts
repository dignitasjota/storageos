import net from 'node:net';

import { isStaging, stagingAllowedHosts } from '../staging/staging';

/**
 * Cortafuegos de salida del modo recuperación y de staging: toda conexión TCP (y por tanto
 * HTTP, TLS, SMTP, MQTT y los SDK) pasa por `net.Socket.prototype.connect`.
 * Solo se admiten los servicios propios (base de datos, Redis, almacén, web
 * interna) y el propio equipo.
 *
 * No cubre UDP, subprocesos ni hilos aparte: `outbound-inventory.spec.ts` falla
 * si el código empieza a usarlos.
 */
export class RecoveryModeBlockedError extends Error {
  readonly code = 'ERECOVERYMODE';

  constructor(host: string) {
    super(
      `${isStaging() ? 'Staging' : 'Modo recuperación'}: conexión saliente bloqueada hacia ${host}`,
    );
    this.name = 'RecoveryModeBlockedError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);

function hostOfUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.replace(/^\[|\]$/g, '') || null;
  } catch {
    return null;
  }
}

/** Los servicios propios, tal como se configuran en el entorno. */
export function internalHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = [
    hostOfUrl(env.DATABASE_URL),
    hostOfUrl(env.DATABASE_ADMIN_URL),
    env.REDIS_HOST,
    env.MINIO_ENDPOINT,
    hostOfUrl(env.INTERNAL_API_URL),
    // Staging: además, el capturador de correo y lo que se haya abierto a propósito.
    ...(isStaging(env) ? [env.SMTP_HOST, ...stagingAllowedHosts(env)] : []),
  ];
  return new Set(
    [...LOOPBACK, ...hosts.filter((h): h is string => !!h)].map((h) => h.toLowerCase()),
  );
}

/** Destino de `connect(...)` en cualquiera de sus formas; `null` = socket local. */
function targetHost(args: unknown[]): string | null {
  let first = args[0];
  // `net.connect` y `tls.connect` llegan ya normalizados: [opciones, callback].
  if (Array.isArray(first)) first = first[0];
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: string; host?: string; port?: unknown };
    if (options.path) return null;
    return options.host ?? 'localhost';
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return null;
  return typeof args[1] === 'string' ? args[1] : 'localhost';
}

let original: typeof net.Socket.prototype.connect | null = null;

export function installEgressGuard(allowed: Set<string> = internalHosts()): void {
  if (original) return;
  const connect = net.Socket.prototype.connect;
  original = connect;
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const host = targetHost(args);
    if (host !== null && !allowed.has(host.toLowerCase())) {
      process.nextTick(() => this.destroy(new RecoveryModeBlockedError(host)));
      return this;
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
}

export function uninstallEgressGuard(): void {
  if (!original) return;
  net.Socket.prototype.connect = original;
  original = null;
}
