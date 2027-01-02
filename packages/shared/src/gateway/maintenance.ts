import { z } from 'zod';

/**
 * Mantenimiento a distancia de un gateway: un túnel WireGuard que se abre bajo demanda,
 * con motivo y caducidad, para entrar por SSH solo a ese equipo.
 */

/** Red del túnel. El concentrador (hub) del servidor es la primera dirección. */
export const GATEWAY_MAINTENANCE_NETWORK_PREFIX = '10.99.';
export const GATEWAY_MAINTENANCE_HUB_ADDRESS = '10.99.0.1';
/** Huecos de sesión: cada uno da dos direcciones (gateway y técnico). */
export const GATEWAY_MAINTENANCE_MAX_SLOTS = 32_000;

export const GATEWAY_MAINTENANCE_DEFAULT_MINUTES = 60;
export const GATEWAY_MAINTENANCE_MAX_MINUTES = 240;
/** Si el gateway no levanta el túnel en este tiempo, se avisa al super admin. */
export const GATEWAY_MAINTENANCE_NOT_READY_MINUTES = 5;

/** Usuario con el que se entra en la Raspberry. */
export const GATEWAY_MAINTENANCE_SSH_USER = 'trasteros-soporte';
/**
 * Puerto del SSH del túnel en el gateway. No es el 22: con el SSH del sistema abierto en la
 * red local (`--keep-lan-ssh`), ese ya lo ocupa él.
 */
export const GATEWAY_MAINTENANCE_SSH_PORT = 2222;

/**
 * Direcciones de un hueco: el gateway la par, el técnico la siguiente. El hueco 0 empieza en
 * 10.99.0.2 (la .1 es el hub).
 */
export function maintenanceAddresses(slot: number): { gateway: string; technician: string } {
  if (!Number.isInteger(slot) || slot < 0 || slot >= GATEWAY_MAINTENANCE_MAX_SLOTS) {
    throw new Error(`hueco de mantenimiento no válido: ${slot}`);
  }
  const n = 2 * slot + 2;
  const at = (x: number) => `${GATEWAY_MAINTENANCE_NETWORK_PREFIX}${x >> 8}.${x & 255}`;
  return { gateway: at(n), technician: at(n + 1) };
}

/** Clave WireGuard: 32 bytes en base64 estándar (44 caracteres, termina en «=»). */
export const WIREGUARD_KEY_REGEX = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

/** Clave pública SSH de una sola línea, sin opciones delante. */
export const SSH_PUBLIC_KEY_REGEX =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n]{0,200})?$/;

export const SshPublicKeySchema = z
  .string()
  .trim()
  .max(4096)
  .regex(SSH_PUBLIC_KEY_REGEX, 'No parece una clave pública SSH (ssh-ed25519 AAAA… comentario)');

export const SetMaintenanceSshKeySchema = z.object({
  /** Vacío = quitarla. */
  sshPublicKey: z.union([SshPublicKeySchema, z.literal('')]),
  /** El código de tu segundo factor o, si no lo tienes, tu contraseña. */
  passwordOrCode: z.string().max(200).optional(),
});
export type SetMaintenanceSshKeyInput = z.infer<typeof SetMaintenanceSshKeySchema>;

export interface MaintenanceSshKeyDto {
  sshPublicKey: string | null;
}

export const OpenGatewayMaintenanceSchema = z.object({
  reason: z.string().trim().min(5, 'Escribe el motivo').max(500),
  durationMinutes: z
    .number()
    .int()
    .min(15)
    .max(GATEWAY_MAINTENANCE_MAX_MINUTES)
    .default(GATEWAY_MAINTENANCE_DEFAULT_MINUTES),
  /** El código de tu segundo factor o, si no lo tienes, tu contraseña. */
  passwordOrCode: z.string().max(200).optional(),
});
export type OpenGatewayMaintenanceInput = z.infer<typeof OpenGatewayMaintenanceSchema>;

export const GatewayMaintenanceReadySchema = z.object({
  publicKey: z.string().regex(WIREGUARD_KEY_REGEX, 'Clave WireGuard no válida'),
  sshHostKey: SshPublicKeySchema,
});
export type GatewayMaintenanceReadyInput = z.infer<typeof GatewayMaintenanceReadySchema>;

export const GatewayMaintenanceCloseReasonEnum = z.enum(['expired', 'closed_by_cloud', 'error']);

export const GatewayMaintenanceClosedSchema = z.object({
  reason: GatewayMaintenanceCloseReasonEnum,
  error: z.string().trim().max(500).optional(),
});
export type GatewayMaintenanceClosedInput = z.infer<typeof GatewayMaintenanceClosedSchema>;

/** Lo que recibe el gateway al preguntar. */
export interface GatewayMaintenanceAgentDto {
  session: {
    id: string;
    expiresAt: string;
    address: string;
    hub: { endpoint: string; publicKey: string; address: string };
    technicianAddress: string;
    sshKeys: string[];
  } | null;
}

export type GatewayMaintenanceState = 'waiting' | 'ready' | 'closed';

/** Por qué se cerró: el gateway, un super admin, o al vencer. */
export type GatewayMaintenanceClosedReason =
  | 'expired'
  | 'closed_by_admin'
  | 'closed_by_cloud'
  | 'gateway_error'
  | 'gateway_removed';

export const GATEWAY_MAINTENANCE_CLOSED_REASON_LABELS: Record<
  GatewayMaintenanceClosedReason,
  string
> = {
  expired: 'Venció el plazo',
  closed_by_admin: 'Cerrada desde el panel',
  closed_by_cloud: 'Cerrada desde TrasterOS',
  gateway_error: 'Error en el gateway',
  gateway_removed: 'Gateway dado de baja',
};

export interface GatewayMaintenanceSessionDto {
  id: string;
  gatewayId: string;
  state: GatewayMaintenanceState;
  reason: string;
  openedBy: string | null;
  openedAt: string;
  expiresAt: string;
  readyAt: string | null;
  closedAt: string | null;
  closedReason: GatewayMaintenanceClosedReason | null;
  closeError: string | null;
  gatewayAddress: string;
  /** Solo con el túnel listo. */
  ssh: { command: string; knownHosts: string | null } | null;
}

export interface GatewayMaintenanceOverviewDto {
  /** Sin hub configurado en el servidor no se puede abrir. */
  available: boolean;
  current: GatewayMaintenanceSessionDto | null;
  history: GatewayMaintenanceSessionDto[];
}

/** Al abrir: la configuración del técnico sale una sola vez (la clave privada no se guarda). */
export interface GatewayMaintenanceOpenResultDto {
  session: GatewayMaintenanceSessionDto;
  wireguardConfig: string;
  fileName: string;
}

/** Lo que el hub pide al API para rehacer sus peers. */
export interface GatewayMaintenanceHubPeerDto {
  sessionId: string;
  gatewayAddress: string;
  technicianAddress: string;
  technicianPublicKey: string;
  gatewayPublicKey: string | null;
  /** Hasta cuándo vale: el concentrador la quita solo al vencer, aunque no hable con el API. */
  expiresAt: string;
}
