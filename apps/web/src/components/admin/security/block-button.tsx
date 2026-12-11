'use client';

import { Ban } from 'lucide-react';
import { useState } from 'react';

import { BlockDialog } from './block-dialog';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSecurityBlocks } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';

/**
 * Botón para bloquear una IP o un email; si ya lo está, lo dice. Con `label`
 * sale con texto en vez de solo el icono.
 */
export function BlockButton({
  kind,
  value,
  label,
}: {
  kind: 'ip' | 'email';
  value: string;
  label?: string;
}) {
  const blocks = useSecurityBlocks();
  const isSuperadmin = useIsSuperadmin();
  const [open, setOpen] = useState(false);
  const blocked = blocks.data?.some((b) => b.kind === kind && b.value === value.toLowerCase());
  if (blocked) {
    return (
      <Badge variant="outline" className="ml-1">
        Bloqueado
      </Badge>
    );
  }
  if (!isSuperadmin) return null;
  return (
    <>
      <Button
        size={label ? 'sm' : 'icon'}
        variant={label ? 'outline' : 'ghost'}
        className={label ? undefined : 'size-7'}
        aria-label={`Bloquear ${value}`}
        title={`Bloquear ${value}`}
        onClick={() => setOpen(true)}
      >
        <Ban className={label ? 'mr-1 size-4' : 'size-4'} />
        {label}
      </Button>
      {open && <BlockDialog target={{ kind, value }} onClose={() => setOpen(false)} />}
    </>
  );
}
