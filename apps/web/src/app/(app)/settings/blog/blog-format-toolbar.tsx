'use client';

import { Bold, Heading2, Heading3, Italic, List, ListOrdered, Quote } from 'lucide-react';

import type { InlineFormat, LineFormat } from '@/lib/blog/editor-format';

import { Button } from '@/components/ui/button';

/** ⌘ en el Mac, Ctrl en el resto (solo para el texto de ayuda). */
function modKey(): string {
  if (typeof navigator === 'undefined') return 'Ctrl';
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl+';
}

/**
 * Barra de formato del editor del blog. Los botones no se quedan el foco
 * (`onMouseDown` evita que el texto pierda la selección). Sin H1: el título de
 * la entrada ya es el H1 de la página.
 */
export function BlogFormatToolbar({
  onInline,
  onLines,
}: {
  onInline: (format: InlineFormat) => void;
  onLines: (format: LineFormat) => void;
}) {
  const mod = modKey();
  const items: { label: string; icon: typeof Bold; run: () => void }[] = [
    { label: `Negrita (${mod}B)`, icon: Bold, run: () => onInline('bold') },
    { label: `Cursiva (${mod}I)`, icon: Italic, run: () => onInline('italic') },
    { label: 'Subtítulo', icon: Heading2, run: () => onLines('h2') },
    { label: 'Apartado (subtítulo pequeño)', icon: Heading3, run: () => onLines('h3') },
    { label: 'Lista con puntos', icon: List, run: () => onLines('ul') },
    { label: 'Lista numerada', icon: ListOrdered, run: () => onLines('ol') },
    { label: 'Cita', icon: Quote, run: () => onLines('quote') },
  ];
  return (
    <div
      role="toolbar"
      aria-label="Formato del texto"
      className="flex flex-wrap gap-0.5 rounded-md border bg-muted/40 p-0.5"
    >
      {items.map(({ label, icon: Icon, run }) => (
        <Button
          key={label}
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={label}
          title={label}
          onMouseDown={(e) => e.preventDefault()}
          onClick={run}
        >
          <Icon className="h-4 w-4" />
        </Button>
      ))}
    </div>
  );
}
