/**
 * Lo que se decide con lo que dice el banco, igual para el TPV de los negocios
 * y para el de la plataforma. Funciones puras: cada vía guarda sus órdenes y
 * hace el cambio de estado con un filtro atómico (`from`).
 *
 * Las reglas de cada lado están juntas en `REDSYS_NOTICE_RULES` para que se
 * vean sus diferencias; cambiar una es cambiar el comportamiento de los cobros.
 */
import { isApprovedDsResponse, notificationMismatch, verifyNotification } from './redsys-signature';

export type RedsysSide = 'tenant' | 'platform';

export interface RedsysNoticeRules {
  /** Con la orden en estos estados el aviso se ignora sin más. */
  closed: readonly string[];
  /** Desde qué estados vale un aviso aprobado. */
  approvedFrom: readonly string[];
  /** Desde qué estados un aviso denegado la deja fallida. */
  deniedFrom: readonly string[];
  /** Desde qué estados un aviso que no cuadra la deja en revisión (si la deja). */
  mismatchFrom: readonly string[];
}

export const REDSYS_NOTICE_RULES: Record<RedsysSide, RedsysNoticeRules> = {
  tenant: {
    closed: ['paid'],
    // `charging` = cobro con tarjeta guardada cuya respuesta se perdió;
    // `expired` = se dio por no cobrada y luego llega el aviso; `replaced` =
    // sustituida por otra con el importe actualizado; `failed` = el titular
    // reintenta en la página del banco con el mismo pedido; `review` = llegó
    // antes un aviso que no cuadraba.
    approvedFrom: ['pending', 'charging', 'expired', 'replaced', 'failed', 'review'],
    deniedFrom: ['pending', 'charging', 'expired', 'replaced'],
    mismatchFrom: ['pending', 'charging', 'expired', 'replaced', 'failed'],
  },
  platform: {
    closed: [],
    // `failed`: el titular puede reintentar en la página del banco con el mismo
    // pedido y vale la primera autorización.
    approvedFrom: ['pending', 'replaced', 'charging', 'failed'],
    deniedFrom: ['pending', 'replaced', 'charging'],
    // Un aviso que no cuadra no cambia la orden: se avisa al super admin.
    mismatchFrom: [],
  },
};

export function isRedsysNoticeClosed(side: RedsysSide, orderStatus: string): boolean {
  return REDSYS_NOTICE_RULES[side].closed.includes(orderStatus);
}

export type RedsysNoticeDecision =
  | { action: 'ignore' }
  | { action: 'approve' | 'deny'; dsResponse: string; from: string[] }
  | { action: 'mismatch'; dsResponse: string; mismatch: string; from: string[] };

/** Qué hacer con un aviso del banco cuya firma ya se ha comprobado. */
export function decideRedsysNotice(args: {
  side: RedsysSide;
  orderStatus: string;
  params: Record<string, string>;
  amountCents: number;
  cfg: { merchantCode: string; terminal: string };
}): RedsysNoticeDecision {
  const { side, orderStatus, params } = args;
  if (isRedsysNoticeClosed(side, orderStatus)) return { action: 'ignore' };
  const rules = REDSYS_NOTICE_RULES[side];
  const dsResponse = params.Ds_Response ?? params.DS_RESPONSE ?? '';
  if (!isApprovedDsResponse(dsResponse)) {
    return { action: 'deny', dsResponse, from: [...rules.deniedFrom] };
  }
  // Lo cobrado tiene que ser lo que se pidió.
  const mismatch = notificationMismatch(params, args.amountCents, args.cfg);
  if (mismatch) {
    return { action: 'mismatch', dsResponse, mismatch, from: [...rules.mismatchFrom] };
  }
  return { action: 'approve', dsResponse, from: [...rules.approvedFrom] };
}

export type RedsysRestReading =
  /** Redsys rechaza la petición con un código (`SIS…`): no se ha cobrado. */
  | { outcome: 'error_code'; code: string }
  | { outcome: 'approved' | 'denied'; dsResponse: string }
  /** Cobrado algo distinto de lo pedido: ni se da por bueno ni por fallido. */
  | { outcome: 'mismatch'; dsResponse: string; mismatch: string }
  /** No se sabe qué pasó. */
  | { outcome: 'unknown'; reason: 'empty' | 'missing_params' | 'invalid_signature' }
  | { outcome: 'unknown'; reason: 'unreadable'; error: unknown }
  | { outcome: 'unknown'; reason: 'no_code'; dsResponse: string };

/** Lee lo que contesta la API REST de Redsys a un cobro con tarjeta guardada. */
export function readRedsysRestResponse(args: {
  body: Record<string, string> | null;
  amountCents: number;
  cfg: { merchantCode: string; terminal: string; secretKey: string };
}): RedsysRestReading {
  const { body, cfg } = args;
  if (!body) return { outcome: 'unknown', reason: 'empty' };
  if (body.errorCode) return { outcome: 'error_code', code: body.errorCode };
  if (!body.Ds_MerchantParameters || !body.Ds_Signature) {
    return { outcome: 'unknown', reason: 'missing_params' };
  }
  let verified: ReturnType<typeof verifyNotification>;
  try {
    verified = verifyNotification(body.Ds_MerchantParameters, body.Ds_Signature, cfg.secretKey);
  } catch (error) {
    return { outcome: 'unknown', reason: 'unreadable', error };
  }
  if (!verified.valid) return { outcome: 'unknown', reason: 'invalid_signature' };
  const dsResponse = verified.params.Ds_Response ?? verified.params.DS_RESPONSE ?? '';
  // Sin un código de 4 cifras el banco no ha dicho ni que sí ni que no.
  if (!/^\d{4}$/.test(dsResponse)) return { outcome: 'unknown', reason: 'no_code', dsResponse };
  if (!isApprovedDsResponse(dsResponse)) return { outcome: 'denied', dsResponse };
  const mismatch = notificationMismatch(verified.params, args.amountCents, cfg);
  if (mismatch) return { outcome: 'mismatch', dsResponse, mismatch };
  return { outcome: 'approved', dsResponse };
}
