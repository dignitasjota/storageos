'use client';

import { useEffect } from 'react';

import { useMe } from '@/lib/auth/hooks';
import { resyncStaffPush } from '@/lib/push/staff-device';

/** Repone el push de este dispositivo al abrir el panel. No pinta nada. */
export function StaffPushSync() {
  const me = useMe();
  // En una sesión de soporte no se toca el dispositivo.
  const userId = me.data && !me.data.impersonation ? me.data.user.id : null;

  useEffect(() => {
    if (!userId) return;
    const sync = () => {
      if (document.visibilityState === 'visible') {
        void resyncStaffPush(userId).catch(() => undefined);
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [userId]);

  return null;
}
