import { z } from 'zod';

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

/**
 * Números de usuario que se teclean en las puertas con gateway (`keypad-numbers.ts` del API):
 * 1-999 trasteros, 4001-4999 serie 4, 5001-9999 series por trastero y 40000-49999 la serie 4
 * llena. Una tarjeta cuyo número sea uno de estos chocaría en la controladora con un PIN.
 */
export const KEYPAD_NUMBER_RANGES: ReadonlyArray<readonly [number, number]> = [
  [1, 999],
  [4001, 9999],
  [40_000, 49_999],
];

/** ¿Este número de tarjeta se confundiría con un número de usuario del teclado? */
export function isKeypadNumberLike(uid: string): boolean {
  const clean = uid.trim();
  if (!/^[1-9]\d{0,4}$/.test(clean)) return false;
  const n = Number(clean);
  return KEYPAD_NUMBER_RANGES.some(([from, to]) => n >= from && n <= to);
}

/** Número de una tarjeta RFID (UID). */
export const RfidUidSchema = z
  .string()
  .trim()
  .min(4)
  .max(40)
  .refine((v) => !isKeypadNumberLike(v), {
    message:
      'Ese número de tarjeta coincide con un número de usuario del teclado (4001-9999 o 40000-49999). Usa el número completo de la tarjeta.',
  });

// ============================================================================
// Enums
// ============================================================================

export const AccessMethodEnum = z.enum(['pin', 'qr', 'rfid', 'face']);
export type AccessMethodValue = z.infer<typeof AccessMethodEnum>;

/**
 * Alta de una credencial FACIAL. La foto va aparte (base64 JPEG/PNG, ≤100KB por
 * el límite de Dahua `FaceInfoManager`). Feature `facial_access` (add-on).
 */
export const CreateFacialCredentialSchema = z.object({
  customerId: z.string().uuid(),
  label: z.string().trim().max(120).optional(),
  /** Foto de la cara en base64 (sin el prefijo `data:`). */
  photoBase64: z.string().min(1).max(200_000),
  photoMimeType: z.enum(['image/jpeg', 'image/png']).default('image/jpeg'),
  allowedFacilityIds: z.array(z.string().uuid()).optional(),
  allowedUnitIds: z.array(z.string().uuid()).optional(),
});
export type CreateFacialCredentialInput = z.infer<typeof CreateFacialCredentialSchema>;

export const AccessCredentialStatusEnum = z.enum([
  'pending',
  'active',
  'suspended',
  'revoked',
  'expired',
]);
export type AccessCredentialStatusValue = z.infer<typeof AccessCredentialStatusEnum>;

export const AccessDeviceTypeEnum = z.enum(['door', 'unit_lock', 'gate', 'other']);
export type AccessDeviceTypeValue = z.infer<typeof AccessDeviceTypeEnum>;

export const AccessResultEnum = z.enum([
  'allowed',
  'denied_invalid_credential',
  'denied_inactive_credential',
  'denied_outside_hours',
  'denied_wrong_facility',
  'denied_dunning',
  'denied_unknown',
  'error',
]);
export type AccessResultValue = z.infer<typeof AccessResultEnum>;

// ============================================================================
// Ventanas horarias por credencial
// ============================================================================

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora HH:MM');

/**
 * Hora de fin que significa «hasta el final del día». Solo vale como fin: la
 * franja es [inicio, fin) y con `23:59` el último minuto quedaba fuera.
 */
export const ACCESS_WINDOW_END_OF_DAY = '24:00';

const HHMM_END = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Hora HH:MM (o 24:00 para el final del día)');

const hhmmToMin = (hhmm: string): number => {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
};

/** ¿El rango [start, end) es válido? `end` admite `24:00` (= 1440 minutos). */
export function isValidAccessWindowRange(start: string, end: string): boolean {
  return hhmmToMin(start) < hhmmToMin(end);
}

/**
 * Una franja horaria permitida para una credencial: días de la semana
 * (0=domingo … 6=sábado) + rango [start, end). No cruza medianoche (para el
 * bloqueo nocturno está el toque de queda del local); `start` < `end`. El fin
 * puede ser `24:00` para incluir hasta el último minuto del día.
 */
export const AccessWindowSchema = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: HHMM,
    end: HHMM_END,
  })
  .refine((v) => isValidAccessWindowRange(v.start, v.end), {
    message: 'La hora de inicio debe ser anterior a la de fin',
    path: ['end'],
  });
export type AccessWindow = z.infer<typeof AccessWindowSchema>;

/** Ventanas horarias de una credencial. Sin ventanas = acceso a cualquier hora. */
export const AccessAllowedHoursSchema = z
  .object({ windows: z.array(AccessWindowSchema).max(14).default([]) })
  .default({ windows: [] });
export type AccessAllowedHours = z.infer<typeof AccessAllowedHoursSchema>;

/** Parseo defensivo del JSON `allowedHours` de una credencial (tolera `{}`). */
export function accessWindowsFrom(raw: unknown): AccessWindow[] {
  const parsed = AccessAllowedHoursSchema.safeParse(raw);
  return parsed.success ? parsed.data.windows : [];
}

/**
 * ¿El momento (día 0-6 + minutos desde medianoche) cae dentro de alguna
 * ventana? Sin ventanas → true (sin restricción horaria por credencial).
 */
export function isWithinAccessWindows(
  windows: AccessWindow[],
  weekday: number,
  minutes: number,
): boolean {
  if (windows.length === 0) return true;
  return windows.some(
    (w) => w.days.includes(weekday) && minutes >= hhmmToMin(w.start) && minutes < hhmmToMin(w.end),
  );
}

// ============================================================================
// Credentials
// ============================================================================

export const CreateCredentialSchema = z
  .object({
    customerId: z.string().uuid(),
    method: AccessMethodEnum,
    label: optionalText(120),
    /** Solo para method=rfid; UID hex. */
    rfidUid: RfidUidSchema.optional(),
    /** Si method=pin y no se pasa, se genera aleatorio. */
    pin: z
      .string()
      .trim()
      .regex(/^\d{4,8}$/, 'El PIN debe tener entre 4 y 8 dígitos')
      .optional(),
    /**
     * Abre todos los locales y cerraduras. Hay que pedirlo: sin esto y sin locales
     * elegidos, la credencial se limita a los trasteros en uso del inquilino.
     */
    allFacilities: z.boolean().optional(),
    allowedFacilityIds: z.array(z.string().uuid()).default([]),
    allowedUnitIds: z.array(z.string().uuid()).default([]),
    allowedHours: AccessAllowedHoursSchema,
    /** Acceso 24h: salta el toque de queda del local (típico de staff). */
    bypassCurfew: z.boolean().default(false),
    /** Usos máximos (single-use = 1). Sin valor = ilimitado. */
    maxUses: z.number().int().positive().max(100).optional(),
    expiresAt: z.string().datetime().optional(),
    contractId: z.string().uuid().optional(),
    metadata: z.record(z.unknown()).default({}),
  })
  .refine((v) => v.method !== 'rfid' || !!v.rfidUid, {
    message: 'rfidUid requerido cuando method=rfid',
    path: ['rfidUid'],
  });
export type CreateCredentialInput = z.infer<typeof CreateCredentialSchema>;

export const UpdateCredentialSchema = z
  .object({
    label: optionalText(120),
    allFacilities: z.boolean().optional(),
    allowedFacilityIds: z.array(z.string().uuid()).optional(),
    allowedUnitIds: z.array(z.string().uuid()).optional(),
    allowedHours: AccessAllowedHoursSchema.optional(),
    bypassCurfew: z.boolean().optional(),
    expiresAt: z.string().datetime().optional().nullable(),
    metadata: z.record(z.unknown()).optional(),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateCredentialInput = z.infer<typeof UpdateCredentialSchema>;

export const RotateCredentialSchema = z.object({
  /** Si pin y omitido se genera aleatorio; si rfid se pasa el nuevo UID. */
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'El PIN debe tener entre 4 y 8 dígitos')
    .optional(),
  rfidUid: RfidUidSchema.optional(),
});
export type RotateCredentialInput = z.infer<typeof RotateCredentialSchema>;

export const SuspendCredentialSchema = z.object({
  reason: z.string().trim().min(1).max(200),
});
export type SuspendCredentialInput = z.infer<typeof SuspendCredentialSchema>;

// ============================================================================
// Devices
// ============================================================================

/** Provider de cerradura por dispositivo (null/omitido = default global env). */
export const LockProviderEnum = z.enum(['stub', 'mqtt', 'http']);
export type LockProviderValue = z.infer<typeof LockProviderEnum>;

export const CreateDeviceSchema = z.object({
  facilityId: z.string().uuid(),
  unitId: z.string().uuid().optional(),
  type: AccessDeviceTypeEnum,
  name: z.string().trim().min(1).max(120),
  hardwareId: z.string().trim().min(1).max(120),
  mqttTopic: optionalText(200),
  /** Provider de cerradura de este device; omitido = default global (env). */
  provider: LockProviderEnum.optional(),
  /**
   * Provider HTTP: URL a la que se hace POST firmado (HMAC con `controlSecret`).
   * Las controladoras Dahua van por el gateway del local, no por aquí.
   */
  controlUrl: z.string().url().max(500).optional(),
  controlSecret: z.string().trim().min(8).max(200).optional(),
  metadata: z.record(z.unknown()).default({}),
  /**
   * Entendido: los PIN de 4 cifras con número de usuario (puertas con gateway) no abren esta
   * cerradura, que lee el PIN solo. Sin esto, el alta se rechaza si ya hay PIN así.
   */
  acceptKeypadPins: z.boolean().optional(),
});
export type CreateDeviceInput = z.infer<typeof CreateDeviceSchema>;

export const UpdateDeviceSchema = CreateDeviceSchema.partial()
  .extend({
    isActive: z.boolean().optional(),
    // Null quita el valor (cerradura que deja de ser de un trastero, URL que se borra).
    unitId: z.string().uuid().nullable().optional(),
    provider: LockProviderEnum.nullable().optional(),
    controlUrl: z.string().url().max(500).nullable().optional(),
    controlSecret: z.string().trim().min(8).max(200).nullable().optional(),
    doorContact: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateDeviceInput = z.infer<typeof UpdateDeviceSchema>;

// ============================================================================
// Verify
// ============================================================================

export const VerifyAccessSchema = z.object({
  method: AccessMethodEnum,
  /** PIN, QR token o RFID UID. */
  credential: z.string().trim().min(1).max(500),
  /** Hardware ID o UUID del device. */
  deviceId: z.string().trim().min(1).max(120),
});
export type VerifyAccessInput = z.infer<typeof VerifyAccessSchema>;

/** Acceso temporal de un proveedor o del equipo: sin inquilino y siempre con fecha de fin. */
export const AccessHolderKindEnum = z.enum(['supplier', 'staff', 'other']);
export type AccessHolderKindValue = z.infer<typeof AccessHolderKindEnum>;

export const CreateTemporaryAccessSchema = z
  .object({
    holderName: z.string().trim().min(2).max(120),
    holderKind: AccessHolderKindEnum,
    method: z.enum(['pin', 'rfid']).default('pin'),
    pin: z
      .string()
      .trim()
      .regex(/^\d{4,8}$/, 'El PIN debe tener entre 4 y 8 dígitos')
      .optional(),
    rfidUid: RfidUidSchema.optional(),
    allowedFacilityIds: z.array(z.string().uuid()).min(1, 'Elige al menos un local'),
    allowedUnitIds: z.array(z.string().uuid()).default([]),
    allowedHours: AccessAllowedHoursSchema,
    bypassCurfew: z.boolean().default(false),
    validFrom: z.string().datetime().optional(),
    expiresAt: z.string().datetime(),
  })
  .refine((v) => v.method !== 'rfid' || !!v.rfidUid, {
    message: 'Indica el número de la tarjeta',
    path: ['rfidUid'],
  })
  .refine((v) => new Date(v.expiresAt) > new Date(v.validFrom ?? Date.now()), {
    message: 'La fecha de fin tiene que ser posterior',
    path: ['expiresAt'],
  });
export type CreateTemporaryAccessInput = z.infer<typeof CreateTemporaryAccessSchema>;

/** Probar un equipo antes de guardarlo. */
export const TestDeviceConnectionSchema = z.object({
  provider: LockProviderEnum,
  controlUrl: z.string().url().max(500),
  controlSecret: z.string().trim().max(200).optional(),
});
export type TestDeviceConnectionInput = z.infer<typeof TestDeviceConnectionSchema>;

export const SuspendCustomerAccessSchema = z.object({
  reason: z.string().trim().min(1).max(200),
});
export type SuspendCustomerAccessInput = z.infer<typeof SuspendCustomerAccessSchema>;

/** Marcar como quitado a mano del terminal un acceso que no se pudo revocar. */
export const ResolvePendingRevocationSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, 'Explica cómo se ha quitado del terminal')
    .max(300, 'Como mucho 300 caracteres'),
});
export type ResolvePendingRevocationInput = z.infer<typeof ResolvePendingRevocationSchema>;
