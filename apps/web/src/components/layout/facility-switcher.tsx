'use client';

import { Building2, ChevronsUpDown, Plus } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useFacilities } from '@/lib/facilities/hooks';
import { useFacilityStore } from '@/lib/facilities/store';

/**
 * Selector de facility en el AppHeader. Persiste la selección en
 * `useFacilityStore` (Zustand + localStorage). Los listados que respetan
 * el filtro de facility leen `currentFacilityId` del store.
 *
 * Casos:
 *  - 0 facilities: muestra CTA "Crear local".
 *  - 1 facility: muestra su nombre y no filtra (con un local, filtrar es lo
 *    mismo que «Todos» y se perdería lo que no tiene local).
 *  - 2+ facilities: muestra la activa o "Todos los locales" si null.
 */
export function FacilitySwitcher() {
  const facilities = useFacilities();
  const { currentFacilityId, setCurrentFacility } = useFacilityStore();

  const list = facilities.data ?? [];
  const current = list.find((f) => f.id === currentFacilityId);

  // Un local recordado que ya no existe (borrado o de otra cuenta) se olvida:
  // si no, los listados quedan filtrados por un local invisible.
  useEffect(() => {
    if (facilities.data && currentFacilityId && !current) setCurrentFacility(null);
  }, [facilities.data, currentFacilityId, current, setCurrentFacility]);

  if (facilities.isLoading) {
    return (
      <Button variant="outline" className="min-w-0 gap-2 px-2 sm:px-3" disabled>
        <Building2 className="size-4 shrink-0" aria-hidden />
        <span className="sr-only text-sm sm:not-sr-only">Cargando…</span>
      </Button>
    );
  }

  if (list.length === 0) {
    return (
      // En el móvil, solo el icono (el texto entero empujaba la cabecera fuera de la pantalla).
      <Button variant="outline" className="min-w-0 gap-2 px-2 sm:px-3" asChild>
        <Link href="/facilities" title="Crear primer local">
          <Plus className="size-4 shrink-0" aria-hidden />
          <span className="sr-only text-sm sm:not-sr-only">Crear primer local</span>
        </Link>
      </Button>
    );
  }

  if (list.length === 1) {
    const only = list[0]!;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="min-w-0 gap-2 px-2 sm:px-3">
            <Building2 className="size-4 shrink-0" aria-hidden />
            <span className="max-w-[88px] truncate text-sm sm:max-w-[180px]">{only.name}</span>
            <ChevronsUpDown className="ml-1 size-4 shrink-0 opacity-60" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-72" align="start">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            Tienes un solo local: los listados lo muestran todo, también lo que aún no tiene local
            (inquilinos sin trastero o facturas de toda la empresa).
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <Link href={`/facilities/${only.id}`} className="cursor-pointer">
              <Building2 className="mr-2 size-4 opacity-60" aria-hidden />
              Ver la ficha del local
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/facilities" className="cursor-pointer">
              <Plus className="mr-2 size-4 opacity-60" aria-hidden />
              Añadir otro local
            </Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="min-w-0 gap-2 px-2 sm:px-3" aria-haspopup="listbox">
          <Building2 className="size-4 shrink-0" aria-hidden />
          <span className="max-w-[88px] truncate text-sm sm:max-w-[180px]">
            {current ? current.name : 'Todos los locales'}
          </span>
          <ChevronsUpDown className="ml-1 size-4 shrink-0 opacity-60" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72" align="start">
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          Filtrar listados por local
        </DropdownMenuLabel>
        <DropdownMenuItem
          onClick={() => setCurrentFacility(null)}
          className={currentFacilityId === null ? 'bg-accent' : ''}
        >
          Todos los locales
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {list.map((f) => (
          <DropdownMenuItem
            key={f.id}
            onClick={() => setCurrentFacility(f.id)}
            className={f.id === currentFacilityId ? 'bg-accent' : ''}
          >
            <Building2 className="mr-2 size-4 opacity-60" aria-hidden />
            <span className="truncate">{f.name}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/facilities" className="cursor-pointer">
            <Plus className="mr-2 size-4 opacity-60" aria-hidden />
            Gestionar locales
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
