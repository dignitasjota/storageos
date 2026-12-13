'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** La página de estado se actualiza sola mientras esté abierta. */
export function StatusAutoRefresh() {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => router.refresh(), 60_000);
    return () => window.clearInterval(timer);
  }, [router]);
  return null;
}
