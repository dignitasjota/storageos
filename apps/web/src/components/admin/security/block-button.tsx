'use client';

import { Ban } from 'lucide-react';
import { useState } from 'react';

import { BlockDialog } from './block-dialog';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSecurityBlocks } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';

/** Botón para bloquear una IP o un email; si ya lo está, lo dice. */
export function BlockButton({ kind, value }: { kind: 'ip' | 'email'; value: string }) {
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
        size="icon"
        variant="ghost"
        className="size-7"
        aria-label={`Bloquear ${value}`}
        title={`Bloquear ${value}`}
        onClick={() => setOpen(true)}
      >
        <Ban className="size-4" />
      </Button>
      {open && <BlockDialog target={{ kind, value }} onClose={() => setOpen(false)} />}
    </>
  );
}
