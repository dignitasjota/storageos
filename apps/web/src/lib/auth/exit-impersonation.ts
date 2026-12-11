import { getImpersonation, leaveImpersonation } from './impersonation';
import { useAuthStore } from './store';

import { env } from '@/lib/env';

/**
 * «Salir»: cierra la sesión de soporte en el servidor (el token deja de valer y
 * la lista del panel admin la da por terminada) y despide la pestaña. Si el
 * servidor no responde, se sale igual.
 */
export async function exitImpersonation(): Promise<void> {
  const session = getImpersonation();
  if (session) {
    try {
      await Promise.race([
        fetch(`${env.apiUrl}/v1/impersonation/end`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.accessToken}` },
          keepalive: true,
        }),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch {
      // Sin red: la sesión caducará sola.
    }
  }
  useAuthStore.getState().clear();
  leaveImpersonation();
}
