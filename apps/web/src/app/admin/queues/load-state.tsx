'use client';

import { AlertTriangle, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';

/** «hace 20 s», «hace 3 min». Se actualiza solo. */
export function useAgo(timestamp: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, []);
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 90) return `hace ${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `hace ${minutes} min` : `hace ${Math.round(minutes / 60)} h`;
}

interface Loadable {
  data: unknown;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
  refetch: () => unknown;
}

/**
 * Un fallo al cargar no puede parecer que todo va bien: sin datos se dice; con
 * datos antiguos se avisa de que lo son.
 */
export function LoadState({ query, what }: { query: Loadable; what: string }) {
  const ago = useAgo(query.dataUpdatedAt || Date.now());
  if (query.isError) {
    return (
      <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-destructive/50 p-3 text-sm">
        <AlertTriangle className="size-4 shrink-0 text-destructive" />
        <span>
          No se ha podido comprobar {what}.{query.data ? ` Lo que ves es de ${ago}.` : ''}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => query.refetch()}
        >
          Reintentar
        </Button>
      </div>
    );
  }
  if (!query.data) {
    return (
      <div className="flex justify-center py-6">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  return null;
}
