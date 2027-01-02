/**
 * TrasterOS Gateway: el equipo de cada centro que habla con las controladoras de las
 * puertas. Aquí está el contrato entre el gateway y la nube, y lo que ve el super admin.
 */
import { z } from 'zod';

import { AccessDeviceTypeEnum, type AccessWindow } from '../access/schemas';

// ============================================================================
// Alta y forma de conexión
// ============================================================================

/** Dónde corre el programa del gateway. Lo elige el super admin. */
export const GatewayConnectionModeEnum = z.enum(['raspberry', 'vpn', 'public_ip']);
export type GatewayConnectionMode = z.infer<typeof GatewayConnectionModeEnum>;
export const GATEWAY_CONNECTION_MODE_LABELS: Record<GatewayConnectionMode, string> = {
  raspberry: 'Equipo en el centro',
  vpn: 'VPN con el router del centro',
  public_ip: 'IP pública de la controladora',
};

export const GatewayArchEnum = z.enum(['arm64', 'armv7', 'amd64']);
export type GatewayArch = z.infer<typeof GatewayArchEnum>;

/**
 * Grupo de actualizaciones de un gateway: `stable` recibe lo publicado para todos;
 * `testing`, también lo publicado para pruebas; `paused`, nada.
 */
export const GatewayUpdateChannelEnum = z.enum(['stable', 'testing', 'paused']);
export type GatewayUpdateChannel = z.infer<typeof GatewayUpdateChannelEnum>;
export const GATEWAY_UPDATE_CHANNEL_LABELS: Record<GatewayUpdateChannel, string> = {
  stable: 'Todos',
  testing: 'Pruebas',
  paused: 'Sin actualizar',
};

export const ControllerVendorEnum = z.enum(['dahua']);
export type ControllerVendor = z.infer<typeof ControllerVendorEnum>;

/** Días que vale un código de alta sin usar. */
export const GATEWAY_ENROL_CODE_DAYS = 7;
/** Sin noticias en este tiempo, el gateway cuenta como desconectado. */
export const GATEWAY_OFFLINE_SECONDS = 90;
/** Una apertura que no llega a la puerta en este tiempo se descarta. */
export const GATEWAY_OPEN_TTL_SECONDS = 15;
/** Una orden de poner en hora que no llega a la controladora en este tiempo se descarta. */
export const GATEWAY_SET_CLOCK_TTL_SECONDS = 60;
/** A partir de este desfase del reloj de una controladora se avisa al equipo. */
export const GATEWAY_CLOCK_ALERT_SECONDS = 120;
/** Una orden de soporte que el gateway no recoge en este tiempo se descarta. */
export const GATEWAY_SUPPORT_ORDER_TTL_SECONDS = 300;
/** Días que se guardan los registros del agente pedidos desde el panel. */
export const GATEWAY_SUPPORT_LOGS_DAYS = 7;
/** Tamaño máximo del texto de los registros del agente (caracteres). */
export const GATEWAY_SUPPORT_LOGS_MAX_CHARS = 200_000;
/** Referencias que puede traer de una vez la lista de fichas de una controladora. */
export const GATEWAY_INVENTORY_MAX_REFS = 5000;

export const CreateGatewaySchema = z.object({
  facilityId: z.string().uuid(),
  name: z.string().trim().min(1).max(80),
  connectionMode: GatewayConnectionModeEnum.default('raspberry'),
});
export type CreateGatewayInput = z.infer<typeof CreateGatewaySchema>;

export const UpdateGatewaySchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    connectionMode: GatewayConnectionModeEnum.optional(),
    updateChannel: GatewayUpdateChannelEnum.optional(),
    /** Olvida las versiones con las que volvió atrás: se le pueden ofrecer otra vez. */
    retryFailedUpdates: z.literal(true).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateGatewayInput = z.infer<typeof UpdateGatewaySchema>;

const controllerAddress = z
  .string()
  .trim()
  .max(200)
  .regex(
    /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/,
    'Escribe la dirección completa, por ejemplo https://192.168.1.50',
  )
  .transform((v) => v.replace(/\/$/, ''));

export const CreateControllerSchema = z.object({
  vendor: ControllerVendorEnum.default('dahua'),
  name: z.string().trim().min(1).max(80),
  address: controllerAddress,
  username: z.string().trim().min(1).max(60),
  password: z.string().min(1).max(120),
});
export type CreateControllerInput = z.infer<typeof CreateControllerSchema>;

export const UpdateControllerSchema = CreateControllerSchema.omit({ vendor: true })
  .partial()
  .refine((v) => Object.values(v).some((f) => f !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateControllerInput = z.infer<typeof UpdateControllerSchema>;

export const CreateControllerDoorSchema = z.object({
  door: z.number().int().min(1).max(8),
  name: z.string().trim().min(1).max(120),
  type: AccessDeviceTypeEnum.default('door'),
  /** Solo si es la cerradura de un trastero. */
  unitId: z.string().uuid().optional(),
});
export type CreateControllerDoorInput = z.infer<typeof CreateControllerDoorSchema>;

// ============================================================================
// Órdenes
// ============================================================================

export const AccessOrderKindEnum = z.enum([
  'put',
  'remove',
  'open',
  'set_clock',
  'support_restart',
  'support_logs',
  'support_probe',
  'unlock_user',
  'accept_cert',
]);
export type AccessOrderKind = z.infer<typeof AccessOrderKindEnum>;

/** Órdenes de soporte: las pide el superadmin (o el equipo, `unlock_user`) y caducan a los 5 min. */
export const GATEWAY_SUPPORT_ORDER_KINDS = [
  'support_restart',
  'support_logs',
  'support_probe',
  'unlock_user',
  'accept_cert',
] as const;
export type GatewaySupportOrderKind = (typeof GATEWAY_SUPPORT_ORDER_KINDS)[number];
export const GATEWAY_SUPPORT_ORDER_LABELS: Record<GatewaySupportOrderKind, string> = {
  support_restart: 'Reiniciar el gateway',
  support_logs: 'Pedir registros',
  support_probe: 'Probar la controladora',
  unlock_user: 'Levantar el bloqueo de un usuario',
  accept_cert: 'Aceptar el certificado nuevo',
};

/**
 * - `pending`: el gateway aún no la tiene.
 * - `delivered`: la tiene guardada en disco. Nada más.
 * - `applied`: en un código, la controladora lo tiene (se ha vuelto a leer). En una
 *   apertura, la controladora aceptó la orden.
 * - `failed`: la controladora la rechazó.
 * - `unconfirmed`: se envió y no contestó.
 * - `expired`: una apertura que no llegó a tiempo.
 * - `superseded`: hay otra más nueva para el mismo código.
 */
export const AccessOrderStatusEnum = z.enum([
  'pending',
  'delivered',
  'applied',
  'failed',
  'unconfirmed',
  'expired',
  'superseded',
]);
export type AccessOrderStatus = z.infer<typeof AccessOrderStatusEnum>;

/** Un código completo, tal como tiene que quedar en la controladora. */
export interface GatewayCodeDto {
  /** Lo identifica en la controladora. En una tarjeta es su número. */
  ref: string;
  /** Null en las tarjetas. */
  pin: string | null;
  /** Puertas que abre, de menor a mayor. La primera es la 1. */
  doors: number[];
  validFrom: string | null;
  validUntil: string | null;
  /** Franjas propias, en la hora del centro. Sin franjas = a cualquier hora. */
  windows: AccessWindow[];
  /** No le afecta el toque de queda del centro. */
  bypassCurfew: boolean;
  /** Null = sin límite. Un uso es una visita de `visitMinutes` (ver configuración). */
  usesLeft: number | null;
}

export type GatewayOrderDto =
  | { id: string; kind: 'put'; controllerId: string; code: GatewayCodeDto }
  | { id: string; kind: 'remove'; controllerId: string; ref: string }
  | {
      id: string;
      kind: 'open';
      controllerId: string;
      door: number;
      /** Tiempo que queda: la hora del equipo puede estar mal. */
      expiresInMs: number;
    }
  | {
      id: string;
      kind: 'set_clock';
      controllerId: string;
      /** Tiempo que queda para ponerla en hora (caduca a los 60 s). */
      expiresInMs: number;
    }
  | {
      id: string;
      /** Para todo el gateway: el agente sale y el servicio del sistema lo vuelve a arrancar. */
      kind: 'support_restart' | 'support_logs';
      controllerId: null;
      /** Tiempo que queda (caduca a los 5 min si no la recoge). */
      expiresInMs: number;
    }
  | {
      id: string;
      /** Prueba la conexión: HTTPS, Digest, modelo, hora y nº de fichas (resultado en `detail`). */
      kind: 'support_probe';
      controllerId: string;
      expiresInMs: number;
    }
  | {
      id: string;
      /** Levanta el bloqueo por fallos de ese usuario y repone su código. */
      kind: 'unlock_user';
      controllerId: string;
      /** Número de usuario en la controladora. */
      ref: string;
      expiresInMs: number;
    }
  | {
      id: string;
      /** Acepta el certificado nuevo si su huella coincide con la que ve en ese momento. */
      kind: 'accept_cert';
      controllerId: string;
      /** Huella sha256 (hexadecimal) del certificado que se acepta. */
      ref: string;
      expiresInMs: number;
    };

// ============================================================================
// Mensajes del gateway
// ============================================================================

const base64Of = (bytes: number) =>
  z
    .string()
    .max(200)
    .refine(
      (v) =>
        /^[A-Za-z0-9+/]+={0,2}$/.test(v) &&
        Math.floor((v.replace(/=+$/, '').length * 3) / 4) === bytes,
      {
        message: 'Formato no válido',
      },
    );

export const GatewayEnrolSchema = z.object({
  code: z.string().trim().min(8).max(40),
  /** Clave pública Ed25519 (32 bytes) en base64. La privada no sale del equipo. */
  publicKey: base64Of(32),
  version: z.string().trim().max(40),
});
export type GatewayEnrolInput = z.infer<typeof GatewayEnrolSchema>;

export interface GatewayEnrolResultDto {
  gatewayId: string;
}

export interface GatewayControllerConfigDto {
  id: string;
  vendor: ControllerVendor;
  name: string;
  address: string;
  username: string;
  password: string;
  doors: { door: number; name: string; contact: boolean }[];
  /** Hasta dónde se ha leído su historial. Vacío = desde el principio. */
  eventCursor: string;
}

export interface GatewayConfigDto {
  /** Cambia cuando hay que volver a pedir la configuración. */
  version: string;
  name: string;
  timezone: string;
  /** Horas en las que no se puede entrar, en la hora del centro. */
  curfew: { start: string; end: string } | null;
  /** Duración de una visita de un pase de usos limitados. */
  visitMinutes: number;
  controllers: GatewayControllerConfigDto[];
}

export interface GatewayOrdersDto {
  orders: GatewayOrderDto[];
  configVersion: string;
}

export const GATEWAY_MAX_WAIT_SECONDS = 25;
export const GatewayOrdersQuerySchema = z.object({
  wait: z.coerce.number().int().min(0).max(GATEWAY_MAX_WAIT_SECONDS).default(0),
  config: z.string().max(80).optional(),
});

export const GatewayResultsSchema = z.object({
  results: z
    .array(
      z.object({
        id: z.string().uuid(),
        status: z.enum(['delivered', 'applied', 'failed', 'unconfirmed']),
        error: z.string().trim().max(300).optional(),
        /** Lo que devuelve una orden de soporte (prueba de la controladora…). */
        detail: z.string().max(4000).optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type GatewayResultsInput = z.infer<typeof GatewayResultsSchema>;

export const GatewayEventsSchema = z.object({
  controllerId: z.string().uuid(),
  /** Hasta dónde llega esta tanda: se devuelve en la configuración. */
  cursor: z.string().max(200),
  events: z
    .array(
      z.object({
        /** Único en la controladora. */
        id: z.string().min(1).max(80),
        at: z.string().datetime({ offset: true }),
        ref: z.string().max(40).nullable(),
        door: z.number().int().min(1).max(8),
        allowed: z.boolean(),
        method: z.enum(['pin', 'card', 'remote', 'other']),
        reason: z.string().max(120).optional(),
      }),
    )
    .max(500),
});
export type GatewayEventsInput = z.infer<typeof GatewayEventsSchema>;

/**
 * Las fichas que la controladora tiene hoy (número de usuario o UID de tarjeta; nunca PIN ni
 * contraseña). Lo manda tras cada lectura completa.
 */
export const GatewayInventorySchema = z.object({
  controllerId: z.string().uuid(),
  at: z.string().datetime({ offset: true }),
  refs: z.array(z.string().trim().min(1).max(40)).max(GATEWAY_INVENTORY_MAX_REFS),
});
export type GatewayInventoryInput = z.infer<typeof GatewayInventorySchema>;

/** Registros del agente que ha pedido una orden `support_logs` (sin secretos). */
export const GatewaySupportLogsSchema = z.object({
  orderId: z.string().uuid(),
  text: z.string().max(GATEWAY_SUPPORT_LOGS_MAX_CHARS),
});
export type GatewaySupportLogsInput = z.infer<typeof GatewaySupportLogsSchema>;

/** Aviso en directo de una puerta. */
export const GatewayAlertKindEnum = z.enum(['forced', 'held_open', 'tamper', 'duress']);
export type GatewayAlertKind = z.infer<typeof GatewayAlertKindEnum>;
export const GATEWAY_ALERT_LABELS: Record<GatewayAlertKind, string> = {
  forced: 'Puerta forzada',
  held_open: 'Puerta abierta demasiado tiempo',
  tamper: 'Alarma antisabotaje',
  duress: 'Código de coacción',
};

export const GatewayAlertSchema = z.object({
  controllerId: z.string().uuid(),
  door: z.number().int().min(1).max(8),
  kind: GatewayAlertKindEnum,
  at: z.string().datetime({ offset: true }),
});
export type GatewayAlertInput = z.infer<typeof GatewayAlertSchema>;

export const GatewayHealthSchema = z.object({
  temperatureC: z.number().min(-50).max(200).optional(),
  diskFreeMb: z.number().int().min(0).optional(),
  memoryAvailableMb: z.number().int().min(0).optional(),
  uptimeSeconds: z.number().int().min(0).optional(),
});
export type GatewayHealth = z.infer<typeof GatewayHealthSchema>;

export const GatewayStatusSchema = z.object({
  version: z.string().trim().max(40),
  /** Arquitectura del equipo, para darle el binario que le corresponde. */
  arch: GatewayArchEnum.optional(),
  health: GatewayHealthSchema.default({}),
  /** Resultado de la última actualización; lo repite hasta que la nube contesta. */
  update: z
    .object({
      version: z.string().trim().min(1).max(40),
      ok: z.boolean(),
      error: z.string().trim().max(300).optional(),
      at: z.string().datetime(),
      /**
       * Volvió atrás por algo ajeno a la versión (sin conexión durante el plazo): se puede
       * volver a intentar, no se apunta como fallida.
       */
      retryable: z.boolean().optional(),
    })
    .optional(),
  /**
   * El modo rescate ha reabierto el SSH de la red local (llevaba horas sin hablar con
   * TrasterOS). Falso o ausente: cerrado.
   */
  rescueActive: z.boolean().optional(),
  /** Su almacén local es nuevo (estaba dañado o se borró): no recuerda qué códigos había. */
  storeReset: z.boolean().optional(),
  controllers: z
    .array(
      z.object({
        id: z.string().uuid(),
        online: z.boolean(),
        /**
         * Controladora menos gateway (ya sincronizado con la nube), en segundos: positivo =
         * la controladora va adelantada.
         */
        clockOffsetSeconds: z.number().int().min(-31_536_000).max(31_536_000).optional(),
        error: z.string().trim().max(300).optional(),
        model: z.string().trim().max(80).optional(),
        serial: z.string().trim().max(80).optional(),
        firmware: z.string().trim().max(120).optional(),
        doors: z.number().int().min(0).max(64).optional(),
        /** Cómo están las puertas con contacto magnético. Las que faltan no se saben. */
        doorStates: z
          .array(
            z.object({
              door: z.number().int().min(1).max(8),
              state: z.enum(['open', 'closed', 'forced']),
            }),
          )
          .max(8)
          .optional(),
        /** `https://ip` donde la ha encontrado por número de serie si la configurada no responde. */
        foundAddress: z
          .string()
          .trim()
          .max(200)
          .regex(/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/)
          .transform((v) => v.replace(/\/$/, ''))
          .optional(),
        /** El certificado que presenta ya no es el que se fijó la primera vez. */
        certChanged: z.boolean().optional(),
        /** Huella sha256 (hexadecimal) del certificado presentado. */
        certFingerprint: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      }),
    )
    .max(50),
});
export type GatewayStatusInput = z.infer<typeof GatewayStatusSchema>;

/** Una versión que el gateway debe instalar (se aplica de 03:00 a 05:00 en su hora). */
export interface GatewayReleaseOfferDto {
  version: string;
  sha256: string;
  size: number;
  /** Ed25519, base64, de `TRASTEROS-GW-RELEASE\n{version}\n{arch}\n{sha256}`. */
  signature: string;
}

export interface GatewayStatusResultDto {
  update: GatewayReleaseOfferDto | null;
}

// ============================================================================
// Versiones del programa del gateway
// ============================================================================

export const GATEWAY_ARCHES = ['arm64', 'armv7', 'amd64'] as const;

/** Mensaje que firma la CI del gateway por cada binario. */
export function gatewayReleaseMessage(version: string, arch: string, sha256: string): string {
  return `TRASTEROS-GW-RELEASE\n${version}\n${arch}\n${sha256.toLowerCase()}`;
}

/** Versión semántica `1.2.3` (con sufijo opcional `-beta.1`). */
export const GATEWAY_VERSION_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** A quién se ofrece una versión: null = aún sin publicar. */
export const GatewayReleaseChannelEnum = z.enum(['testing', 'stable']);
export type GatewayReleaseChannel = z.infer<typeof GatewayReleaseChannelEnum>;

export const PublishGatewayReleaseSchema = z.object({
  channel: GatewayReleaseChannelEnum.nullable(),
  /** Parte de los gateways del grupo que la reciben (por defecto, todos). */
  rolloutPercent: z.number().int().min(1).max(100).optional(),
});
export type PublishGatewayReleaseInput = z.infer<typeof PublishGatewayReleaseSchema>;

/** Subir (o bajar) el porcentaje de una versión ya publicada. */
export const SetGatewayRolloutSchema = z.object({
  percent: z.number().int().min(1).max(100),
});
export type SetGatewayRolloutInput = z.infer<typeof SetGatewayRolloutSchema>;

/** Parada automática: gateways que vuelven atrás o fallan con una versión en este plazo. */
export const GATEWAY_ROLLOUT_WINDOW_HOURS = 48;
export const GATEWAY_ROLLOUT_MAX_FAILED = 2;
export const GATEWAY_ROLLOUT_MAX_FAILED_RATIO = 0.2;

export interface GatewayReleaseFileDto {
  arch: GatewayArch;
  sha256: string;
  size: number;
}

export interface GatewayReleaseDto {
  id: string;
  version: string;
  notes: string | null;
  channel: GatewayReleaseChannel | null;
  publishedAt: string | null;
  createdAt: string;
  files: GatewayReleaseFileDto[];
  /** Gateways que ya la llevan. */
  installed: number;
  /** Gateways que volvieron atrás con ella. */
  failed: number;
  /** Parte de los gateways del grupo a los que se ofrece (1-100). */
  rolloutPercent: number;
  /** Gateways del grupo que la recibirían con el porcentaje actual. */
  eligible: number;
  /** Gateways del grupo a los que podría llegar con el 100 %. */
  audience: number;
  /** En parada (a mano o automática): no se ofrece. */
  paused: boolean;
  pausedAt: string | null;
  pausedReason: string | null;
}

/** `GET /public/gateway-releases/latest/:arch`, para el script de instalación. */
export interface GatewayLatestReleaseDto {
  version: string;
  sha256: string;
  size: number;
  signature: string;
  /** Descarga temporal del binario. */
  url: string;
}

/** Resultado de la última actualización de un gateway. */
export interface GatewayLastUpdateDto {
  version: string;
  ok: boolean;
  error: string | null;
  at: string;
  /** Volvió atrás por algo ajeno a la versión: se vuelve a intentar. */
  retryable?: boolean;
}

// ============================================================================
// Panel del super admin
// ============================================================================

export interface AdminControllerDoorDto {
  deviceId: string;
  door: number;
  name: string;
  isActive: boolean;
  unitCode: string | null;
}

export interface AdminControllerDto {
  id: string;
  vendor: ControllerVendor;
  name: string;
  address: string;
  username: string;
  isOnline: boolean;
  lastSeenAt: string | null;
  lastError: string | null;
  model: string | null;
  serial: string | null;
  firmware: string | null;
  doorCount: number | null;
  /** Dónde la ha encontrado el gateway si su dirección ya no responde. */
  foundAddress: string | null;
  /** Presenta un certificado distinto del fijado, con su huella. */
  certChanged: boolean;
  certFingerprint: string | null;
  doors: AdminControllerDoorDto[];
  /** Órdenes de códigos que aún no están en la controladora, y las rechazadas. */
  ordersPending: number;
  ordersFailed: number;
}

export interface AdminGatewayDto {
  id: string;
  facilityId: string;
  facilityName: string;
  name: string;
  connectionMode: GatewayConnectionMode;
  /** ¿Tiene ya un equipo dado de alta? */
  enrolledAt: string | null;
  enrolCodeExpiresAt: string | null;
  isOnline: boolean;
  lastSeenAt: string | null;
  version: string | null;
  arch: GatewayArch | null;
  health: GatewayHealth;
  updateChannel: GatewayUpdateChannel;
  lastUpdate: GatewayLastUpdateDto | null;
  /** Versiones con las que volvió atrás: no se le vuelven a ofrecer. */
  failedVersions: string[];
  /** El SSH de la red local está reabierto por el modo rescate. */
  rescueActive: boolean;
  /** Terminó el asistente de puesta en marcha. */
  commissionedAt: string | null;
  controllers: AdminControllerDto[];
}

/** Una orden de soporte con su resultado, para el panel del superadmin. */
export interface AdminGatewaySupportOrderDto {
  id: string;
  kind: GatewaySupportOrderKind;
  controllerId: string | null;
  controllerName: string | null;
  ref: string | null;
  status: AccessOrderStatus;
  error: string | null;
  /** Resultado (prueba de la controladora…). */
  detail: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** Registros del agente (solo en `support_logs` ya respondidas). */
  logs: string | null;
}

export const SupportOrderSchema = z.object({
  kind: z.enum(['support_restart', 'support_logs', 'support_probe']),
  /** Obligatoria en `support_probe`. */
  controllerId: z.string().uuid().optional(),
});
export type SupportOrderInput = z.infer<typeof SupportOrderSchema>;

export const AcceptCertSchema = z.object({
  /** La huella que se ha comprobado: tiene que ser la que el gateway ve ahora. */
  fingerprint: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{64}$/),
});
export type AcceptCertInput = z.infer<typeof AcceptCertSchema>;

/** El código de alta solo se enseña una vez. */
export interface GatewayEnrolCodeDto {
  gateway: AdminGatewayDto;
  code: string;
  expiresAt: string;
}

// ============================================================================
// Panel del negocio
// ============================================================================

/** Problemas de un código en una controladora. */
export interface AccessGatewayIssueDto {
  credentialId: string | null;
  holderName: string;
  error: string;
}

export interface AccessGatewayUnknownRefDto {
  ref: string;
  firstSeenAt: string;
}

/** Quitar de una controladora una ficha que TrasterOS no conoce. */
export const RemoveUnknownRefSchema = z.object({ ref: z.string().trim().min(1).max(40) });
export type RemoveUnknownRefInput = z.infer<typeof RemoveUnknownRefSchema>;

/** El gateway de un local, como lo ve el negocio: sin direcciones ni contraseñas. */
export interface AccessGatewayDto {
  id: string;
  facilityId: string;
  facilityName: string;
  name: string;
  /** `not_installed`: aún no se ha dado de alta el equipo. */
  state: 'not_installed' | 'online' | 'offline';
  lastSeenAt: string | null;
  /** Terminó el asistente de puesta en marcha. */
  commissionedAt: string | null;
  controllers: {
    id: string;
    name: string;
    isOnline: boolean;
    lastError: string | null;
    doors: string[];
    /** Desfase del reloj frente a la nube (s; positivo = adelantada). Null = aún no se sabe. */
    clockOffsetSeconds: number | null;
    clockCheckedAt: string | null;
    /** La última orden de poner en hora (se ve su resultado). */
    clockOrder: {
      status: 'pending' | 'delivered' | 'applied' | 'failed' | 'unconfirmed' | 'expired';
      at: string;
      error: string | null;
    } | null;
    /** Dónde la ha encontrado el gateway si la dirección configurada ya no responde. */
    foundAddress: string | null;
    /** Presenta un certificado nuevo: lo acepta solo el soporte de TrasterOS. */
    certChanged: boolean;
    /** Fichas de la controladora que TrasterOS no conoce. */
    unknownCount: number;
    unknownRefs: AccessGatewayUnknownRefDto[];
    /** Códigos en camino y rechazados. */
    codesPending: number;
    codesFailed: number;
    issues: AccessGatewayIssueDto[];
  }[];
}

/**
 * Un código en una puerta:
 * - `active`: la controladora lo tiene.
 * - `waiting`: en camino (ver `reason`).
 * - `scheduled`: el gateway lo pondrá a su hora.
 * - `failed`: la controladora lo ha rechazado.
 * - `removing`: ya no debería abrir y aún no se ha podido quitar.
 * - `unsupported`: esa puerta no lee este tipo de acceso (QR o cara).
 */
export type AccessCodeDoorState =
  | 'active'
  | 'waiting'
  | 'scheduled'
  | 'failed'
  | 'removing'
  | 'unsupported';

export interface AccessCodeDoorDto {
  deviceId: string;
  doorName: string;
  facilityName: string;
  state: AccessCodeDoorState;
  /** Desde cuándo está en la puerta (`active`). */
  since: string | null;
  /** Por qué espera: sin él, está en camino. */
  reason: 'gateway_offline' | 'controller_offline' | null;
  error: string | null;
}

/** Cambios del super admin en una puerta. La conexión no se cambia: se quita y se añade. */
export const UpdateControllerDoorSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => v.name !== undefined || v.isActive !== undefined, {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateControllerDoorInput = z.infer<typeof UpdateControllerDoorSchema>;

export * from './commissioning';
export * from './maintenance';
