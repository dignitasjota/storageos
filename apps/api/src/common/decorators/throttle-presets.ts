import { applyDecorators } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

/**
 * Presets de rate limiting para endpoints sensibles. Cada uno sobreescribe
 * el throttler global "default" (60/min) con valores apropiados.
 *
 * Hardcodeados a proposito: cambiarlos exige revisar tambien los tests e2e
 * y las expectativas de UX (cuanto tarda en bloquearse un usuario tras N
 * intentos). Si en algun momento queremos tunearlos por env, lo migramos
 * a un guard custom que lea ConfigService.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const ThrottleLogin = () =>
  applyDecorators(Throttle({ default: { limit: 5, ttl: MINUTE } }));

/** Cobros desde el área de clientes: «Pagar todo» hace uno por factura. */
export const ThrottlePayment = () =>
  applyDecorators(Throttle({ default: { limit: 30, ttl: MINUTE } }));

/**
 * Acciones del inquilino ya identificado (abrir una puerta, subir las fotos de
 * una incidencia): varios pueden compartir la misma wifi.
 */
export const ThrottlePortalAction = () =>
  applyDecorators(Throttle({ default: { limit: 30, ttl: MINUTE } }));

/** Mensajes del área de clientes: una conversación normal no llega aquí. */
export const ThrottleChat = () =>
  applyDecorators(Throttle({ default: { limit: 20, ttl: MINUTE } }));

/** Abrir una página desde un enlace con token (se recarga al volver a ella). */
export const ThrottleLinkView = () =>
  applyDecorators(Throttle({ default: { limit: 20, ttl: MINUTE } }));

export const ThrottleRegister = () =>
  applyDecorators(Throttle({ default: { limit: 3, ttl: HOUR } }));

/**
 * Avisos de pasarelas y proveedores (firmados o con secreto). Llegan desde
 * pocas IP para todos los negocios, así que el límite general de 60 los
 * cortaba; este sigue frenando un abuso sin firma.
 */
export const WEBHOOK_LIMIT_PER_MINUTE = 1200;
export const ThrottleWebhook = () =>
  applyDecorators(Throttle({ default: { limit: WEBHOOK_LIMIT_PER_MINUTE, ttl: MINUTE } }));

/**
 * Ingesta de cámaras: un local manda las ráfagas de todas sus cámaras desde una
 * sola IP. Este es el tope por IP; por equipo y por token malo hay otros dos en
 * `CameraIngestLimits`.
 */
export const CAMERA_INGEST_LIMIT_PER_MINUTE = 300;
export const ThrottleCameraIngest = () =>
  applyDecorators(Throttle({ default: { limit: CAMERA_INGEST_LIMIT_PER_MINUTE, ttl: MINUTE } }));

export const ThrottleRefresh = () =>
  applyDecorators(Throttle({ default: { limit: 30, ttl: MINUTE } }));

/** 5 intentos/min para challenge 2FA y disable 2FA. */
export const Throttle2fa = () => applyDecorators(Throttle({ default: { limit: 5, ttl: MINUTE } }));
