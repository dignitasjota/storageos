import { z } from 'zod';

/**
 * Asistente de puesta en marcha de un centro (Accesos → Dispositivos). Usa las órdenes que
 * ya existen (abrir, poner y quitar un código): no hay órdenes nuevas para el gateway.
 */
export const COMMISSIONING_STEPS = [
  'connection',
  'controller',
  'open_door',
  'test_code',
  'remove_code',
] as const;
export type CommissioningStepKey = (typeof COMMISSIONING_STEPS)[number];
export const CommissioningStepKeyEnum = z.enum(COMMISSIONING_STEPS);

export const COMMISSIONING_STEP_LABELS: Record<CommissioningStepKey, string> = {
  connection: 'El gateway está conectado y con una versión reciente',
  controller: 'La controladora responde',
  open_door: 'La puerta abre',
  test_code: 'Un código de prueba entra',
  remove_code: 'El código de prueba se retira',
};

/** Cuánto vale un código de prueba (minutos). */
export const COMMISSIONING_TEST_CODE_MINUTES = 30;

export type CommissioningStepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'blocked';

export interface CommissioningStepDto {
  key: CommissioningStepKey;
  label: string;
  status: CommissioningStepStatus;
  /** Qué ha pasado o por qué falla, en palabras de quien instala. */
  message: string | null;
  /** Se puede lanzar o repetir ahora (el anterior ya está hecho). */
  canRun: boolean;
  /** Solo el paso del código de prueba: se puede dar por entrado a mano. */
  canConfirm: boolean;
}

export interface CommissioningDto {
  gatewayId: string;
  facilityName: string;
  /** `idle`: sin empezar; `running`: en curso; `done`: terminado. */
  state: 'idle' | 'running' | 'done';
  startedAt: string | null;
  commissionedAt: string | null;
  /** Controladora y puerta que se prueban. */
  controller: { id: string; name: string } | null;
  door: { deviceId: string; name: string; door: number } | null;
  /** Opciones de puerta para empezar. */
  doors: { deviceId: string; name: string; controllerId: string; controllerName: string }[];
  steps: CommissioningStepDto[];
  /** El código de prueba, mientras dure: lo teclea quien instala. */
  testCode: { pin: string; keypadNumber: number | null; expiresAt: string } | null;
  /** Resumen en texto cuando se ha terminado. */
  summary: string | null;
}

export const StartCommissioningSchema = z.object({
  /** Puerta con la que se prueba; por defecto, la primera activa. */
  deviceId: z.string().uuid().optional(),
});
export type StartCommissioningInput = z.infer<typeof StartCommissioningSchema>;
