import type { SecurityEventTypeValue } from './schemas';

/** Cómo se llama cada evento de seguridad en el panel. */
export const SECURITY_EVENT_LABELS: Record<SecurityEventTypeValue, string> = {
  login_failed_email_not_found: 'Email no encontrado',
  login_failed_tenant_not_found: 'Empresa no encontrada',
  login_failed_wrong_password: 'Contraseña incorrecta',
  login_failed_throttled: 'Demasiados intentos de entrar',
  register_throttled: 'Demasiados registros',
  password_reset_throttled: 'Demasiadas recuperaciones',
  invitation_token_invalid: 'Invitación no válida',
  refresh_token_reuse: 'Sesión reutilizada',
  admin_login_failed: 'Panel admin: entrada fallida',
  admin_two_factor_failed: 'Panel admin: 2FA fallida',
  login_blocked: 'Entrada bloqueada',
  portal_login_failed: 'Área de clientes: entrada fallida',
  two_factor_failed: 'Equipo: segundo paso fallido',
  session_recovered: 'Panel admin: sesión recuperada',
  api_key_invalid: 'Clave de API no válida',
};

const SECURITY_REASON_LABELS: Record<string, string> = {
  rate_limited: 'Frenado por el límite de peticiones',
  portal_rate_limited: 'Frenado por el límite (área de clientes)',
  refresh_rate_limited: 'Frenado por el límite (renovar la sesión)',
  lookup_failed: 'Enlace que no existe',
  accept_failed: 'Intento de aceptar un enlace que no existe',
  invitation_expired: 'Enlace caducado',
  invitation_accepted: 'Enlace ya usado',
  invitation_revoked: 'Enlace anulado o reenviado',
  wrong_password: 'Contraseña incorrecta',
  email_not_found: 'No hay ninguna cuenta con ese email',
  account_disabled: 'Cuenta desactivada',
  revoked_session: 'Sesión ya cerrada o renovada',
  expired_session: 'Sesión caducada',
  super_admin: 'Sesión del panel admin',
  lost_response: 'Se ha emitido otra sesión con un token ya renovado',
  totp: 'Código de la aplicación',
  recovery_code: 'Código de recuperación',
  app_pin: 'PIN de la aplicación',
  ip: 'Bloqueo de la IP',
  email: 'Bloqueo del email',
  portal_password: 'Contraseña del área de clientes',
  api_key: 'Clave que no existe o está revocada',
};

/** El motivo en palabras; un código que no esté en la lista sale tal cual. */
export function securityReasonLabel(reason: string | null | undefined): string {
  if (!reason) return '—';
  return SECURITY_REASON_LABELS[reason] ?? reason;
}

/** Motivos de «invitación no válida» que no son un ataque: un enlace viejo de verdad. */
export const STALE_INVITATION_REASONS = [
  'invitation_expired',
  'invitation_accepted',
  'invitation_revoked',
] as const;
