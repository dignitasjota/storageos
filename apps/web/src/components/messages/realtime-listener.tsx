'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { apiFetchResponse } from '@/lib/auth/api';
import { useAuthStore } from '@/lib/auth/store';
import { PLATFORM_BANNERS_KEY } from '@/lib/platform/hooks';
import { useRealtimeStore } from '@/lib/realtime/store';
import { listenRealtime } from '@/lib/realtime/stream';

/**
 * Mantiene al día mensajes, tickets y banners de la plataforma (también el
 * estado del servicio) sin esperar al siguiente refresco.
 */
export function RealtimeListener() {
  const qc = useQueryClient();
  const signedIn = useAuthStore((s) => Boolean(s.accessToken));
  const setConnected = useRealtimeStore((s) => s.setConnected);

  useEffect(() => {
    if (!signedIn) return;
    const abort = new AbortController();
    void listenRealtime(
      (signal) => apiFetchResponse('/realtime/stream', { signal }),
      (event) => {
        if (event.type === 'platform_banner') {
          // Un banner nuevo o el estado del servicio: se ve sin esperar al refresco.
          void qc.invalidateQueries({ queryKey: PLATFORM_BANNERS_KEY });
          void qc.invalidateQueries({ queryKey: ['support', 'service-status'] });
          return;
        }
        if (event.type === 'ticket') {
          void qc.invalidateQueries({ queryKey: ['support'] });
          return;
        }
        void qc.invalidateQueries({ queryKey: ['customers', 'unread-summary'] });
        void qc.invalidateQueries({ queryKey: ['messages', 'inbox'] });
        if (event.customerId) {
          void qc.invalidateQueries({ queryKey: ['customers', event.customerId, 'messages'] });
          void qc.invalidateQueries({ queryKey: ['messages', 'context', event.customerId] });
        }
      },
      setConnected,
      abort.signal,
    );
    return () => abort.abort();
  }, [signedIn, qc, setConnected]);

  return null;
}
