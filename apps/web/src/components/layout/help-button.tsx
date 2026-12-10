'use client';

import { CircleHelp } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { useHelpTopics } from '@/lib/help/hooks';
import { guideForPath, helpHrefForPath } from '@/lib/help/route-guides';

/**
 * «¿Cómo funciona esto?»: la guía de la pantalla actual. Si el super admin
 * la ha ocultado, abre «Cómo funciona» entero en vez de caer en un ancla que
 * no existe.
 */
export function HelpButton() {
  const pathname = usePathname();
  const { loadedIds } = useHelpTopics();
  const guided = helpHrefForPath(pathname, loadedIds ?? undefined);
  // Sin guía para esta pantalla: «Cómo funciona» con la ruta, para buscar o pedirla.
  const href =
    guided === '/help' && !guideForPath(pathname)
      ? `/help?from=${encodeURIComponent(pathname)}`
      : guided;
  const label =
    guideForPath(pathname) && href.includes('#')
      ? '¿Cómo funciona esto? Ver la guía de esta pantalla'
      : '¿Cómo funciona esto? Ver las guías';
  return (
    <Button variant="ghost" size="icon" asChild>
      <Link href={href} aria-label={label} title={label}>
        <CircleHelp className="size-5" aria-hidden />
      </Link>
    </Button>
  );
}
