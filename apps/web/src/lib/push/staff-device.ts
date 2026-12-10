/**
 * El push de este dispositivo para el equipo. Se recuerda quién lo activó para
 * (1) quitarlo al cerrar sesión y (2) volver a darlo de alta solo si el
 * navegador renueva la suscripción o el servidor la ha borrado al cerrar las
 * demás sesiones.
 */
import type { StaffPushStatusDto } from '@storageos/shared';

import { apiFetch } from '@/lib/auth/api';
import { pushSupported, urlBase64ToUint8Array } from '@/lib/push/vapid';

const KEY = 'storageos.push.user';

export function rememberStaffPush(userId: string | null): void {
  try {
    if (userId) localStorage.setItem(KEY, userId);
    else localStorage.removeItem(KEY);
  } catch {
    // sin almacenamiento: solo se pierde la comodidad
  }
}

function rememberedUser(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** Antes de cerrar sesión: este dispositivo deja de recibir sus avisos. */
export async function removeStaffPushOnLogout(): Promise<void> {
  rememberStaffPush(null);
  if (!pushSupported()) return;
  const sub = await currentSubscription();
  if (!sub) return;
  await apiFetch<void>('/me/push/unsubscribe', {
    method: 'POST',
    json: { endpoint: sub.endpoint },
  });
}

/**
 * Al abrir el panel (o volver a él): si este usuario lo tenía activado aquí, se
 * repone.
 */
export async function resyncStaffPush(userId: string): Promise<void> {
  if (!pushSupported() || Notification.permission !== 'granted') return;
  const remembered = rememberedUser();
  if (remembered && remembered !== userId) return;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return;
  let sub = await reg.pushManager.getSubscription();
  // Sin recuerdo ni suscripción no hay nada que reponer.
  if (!remembered && !sub) return;
  const qs = sub ? `?endpoint=${encodeURIComponent(sub.endpoint)}` : '';
  const status = await apiFetch<StaffPushStatusDto>(`/me/push${qs}`);
  if (status.subscribed) {
    // Activado antes de que se recordara: se apunta ahora.
    rememberStaffPush(userId);
    return;
  }
  if (!status.publicKey || !remembered) return;
  sub ??= await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(status.publicKey) as BufferSource,
  });
  await apiFetch<void>('/me/push/subscribe', { method: 'POST', json: sub.toJSON() });
}

/** Tras cerrar las demás sesiones el servidor olvida los dispositivos: este sigue. */
export async function resyncCurrentStaffPush(): Promise<void> {
  const userId = rememberedUser();
  if (userId) await resyncStaffPush(userId);
}
