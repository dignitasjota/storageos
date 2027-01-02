import { portalApiFetch } from './portal-fetch';

/**
 * Al cerrar sesión, este dispositivo deja de recibir los avisos del inquilino.
 * Con tope: sin red no puede dejar el cierre a medias.
 */
export async function removePortalPushOnLogout(accessToken: string): Promise<void> {
  const remove = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const sub = await registration?.pushManager.getSubscription();
    if (!sub) return;
    await portalApiFetch('/portal/me/push/unsubscribe', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      requiresAuth: false,
      json: { endpoint: sub.endpoint },
    });
    await sub.unsubscribe();
  };
  await Promise.race([
    remove().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}
