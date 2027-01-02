'use client';

import { Lock } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { useRouteAccess } from '@/lib/navigation/route-access';

/**
 * Quien abre por la dirección una pantalla sin permiso ve que no lo tiene, no un
 * «No se ha podido cargar». Las funciones del plan las avisa cada página y
 * Configuración tiene su propio control. Cosmético: la frontera es el API.
 */
export function RouteGuard({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const access = useRouteAccess();

  if (pathname.startsWith('/settings') || access(pathname).allowed) return <>{children}</>;

  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <Lock className="size-8 text-muted-foreground" aria-hidden />
      <p className="font-medium">No tienes permiso para esta sección</p>
      <p className="max-w-sm text-sm text-muted-foreground">
        Si la necesitas, pídesela a quien administra la cuenta.
      </p>
      <Button variant="outline" asChild>
        <Link href="/dashboard">Ir al Resumen</Link>
      </Button>
    </div>
  );
}
