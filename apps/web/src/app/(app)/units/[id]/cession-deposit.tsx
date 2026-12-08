'use client';

import {
  UNIT_CESSION_DEPOSIT_MAX,
  UNIT_CESSION_DEPOSIT_STATUS_LABELS,
  type UnitCessionDepositStatus,
  type UnitCessionDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/auth/api';
import { localDateString } from '@/lib/dates';
import { formatDate, formatEur, parseAmount } from '@/lib/format';
import { useUpdateCessionDeposit } from '@/lib/unit-cessions/hooks';

/** Color del estado de la fianza (con variante oscura). */
export const DEPOSIT_STATUS_CLASS: Record<UnitCessionDepositStatus, string> = {
  none: 'bg-muted text-muted-foreground',
  pending: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  received: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  returned: 'bg-muted text-muted-foreground',
  partially_returned: 'bg-muted text-muted-foreground',
};

/**
 * La fianza en una frase: «100,00 € · recibida el 3/12/2026», «pendiente de
 * recibir», «devuelta el …» o «devueltos 70,00 € el …».
 */
export function depositText(c: UnitCessionDto): string {
  if (c.depositStatus === 'none' || c.depositAmount === null) return 'Sin fianza';
  const amount = formatEur(c.depositAmount);
  switch (c.depositStatus) {
    case 'pending':
      return `${amount} · pendiente de recibir`;
    case 'received':
      return `${amount} · recibida el ${formatDate(c.depositReceivedOn)}`;
    case 'returned':
      return `${amount} · devuelta el ${formatDate(c.depositReturnedOn)}`;
    case 'partially_returned':
      return `${amount} · devueltos ${formatEur(c.depositReturnedAmount ?? 0)} el ${formatDate(c.depositReturnedOn)}`;
  }
}

export function DepositBadge({ status }: { status: UnitCessionDepositStatus }) {
  return (
    <Badge variant="secondary" className={DEPOSIT_STATUS_CLASS[status]}>
      {status === 'none'
        ? 'Sin fianza'
        : `Fianza ${UNIT_CESSION_DEPOSIT_STATUS_LABELS[status].toLowerCase()}`}
    </Badge>
  );
}

/** Estado del formulario de la fianza al ceder. */
export interface DepositDraft {
  amount: string;
  received: boolean;
  receivedOn: string | undefined;
}

export const EMPTY_DEPOSIT: DepositDraft = {
  amount: '',
  received: false,
  receivedOn: undefined,
};

/** Importe escrito («100», «80,50»): null si está vacío; NaN si no es válido. */
export function depositAmountOf(text: string): number | null {
  if (!text.trim()) return null;
  const n = parseAmount(text);
  if (n === null || n < 0 || n > UNIT_CESSION_DEPOSIT_MAX) return Number.NaN;
  return n;
}

/** Campos de la fianza (al ceder o al editarla): importe y «Ya la he recibido». */
export function DepositFields({
  value,
  onChange,
  idPrefix,
}: {
  value: DepositDraft;
  onChange: (v: DepositDraft) => void;
  idPrefix: string;
}) {
  const hasAmount = value.amount.trim() !== '';
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-amount`}>Fianza (opcional)</Label>
        <Input
          id={`${idPrefix}-amount`}
          inputMode="decimal"
          placeholder="Sin fianza"
          value={value.amount}
          onChange={(e) => onChange({ ...value, amount: e.target.value })}
          className="w-full sm:w-40"
        />
        <p className="text-xs text-muted-foreground">
          Solo para llevar la cuenta: no se cobra, no se factura y no pasa por la caja.
        </p>
      </div>
      {hasAmount && (
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={value.received}
              onCheckedChange={(v) =>
                onChange({
                  ...value,
                  received: v === true,
                  receivedOn:
                    v === true ? (value.receivedOn ?? localDateString()) : value.receivedOn,
                })
              }
            />
            Ya la he recibido
          </label>
          {value.received ? (
            <div className="space-y-1">
              <Label>Recibida el</Label>
              <DateSelect
                value={value.receivedOn}
                onChange={(d) => onChange({ ...value, receivedOn: d })}
                years={3}
                max={localDateString()}
                labelSuffix="en que se recibió la fianza"
              />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Quedará como pendiente de recibir hasta que la marques.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.body.message : fallback;
}

/**
 * Editar la fianza de una cesión (viva o terminada). En una terminada se puede
 * marcar devuelta (cuándo y cuánto).
 */
export function DepositDialog({
  unitId,
  cession,
  open,
  onOpenChange,
  startReturned = false,
}: {
  unitId: string;
  cession: UnitCessionDto;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Abre con «La he devuelto» marcado (desde «Marcar devuelta»). */
  startReturned?: boolean;
}) {
  const update = useUpdateCessionDeposit(unitId);
  const ended = cession.endedAt !== null;
  const [draft, setDraft] = useState<DepositDraft>({
    amount: cession.depositAmount !== null ? String(cession.depositAmount).replace('.', ',') : '',
    received: cession.depositReceivedOn !== null,
    receivedOn: cession.depositReceivedOn ?? undefined,
  });
  const [returned, setReturned] = useState(cession.depositReturnedOn !== null || startReturned);
  const [returnedOn, setReturnedOn] = useState<string | undefined>(
    cession.depositReturnedOn ?? localDateString(),
  );
  const [returnedAmount, setReturnedAmount] = useState(
    cession.depositReturnedAmount !== null
      ? String(cession.depositReturnedAmount).replace('.', ',')
      : '',
  );
  const [notes, setNotes] = useState(cession.depositNotes ?? '');

  async function onSubmit() {
    const amount = depositAmountOf(draft.amount);
    if (Number.isNaN(amount)) {
      toast.error('Escribe un importe válido para la fianza.');
      return;
    }
    if (draft.received && !draft.receivedOn) {
      toast.error('Elige el día en que la recibiste.');
      return;
    }
    const back = depositAmountOf(returnedAmount);
    if (returned && Number.isNaN(back)) {
      toast.error('Escribe un importe devuelto válido.');
      return;
    }
    const isReceived = amount !== null && draft.received;
    try {
      await update.mutateAsync({
        cessionId: cession.id,
        input: {
          amount,
          receivedOn: isReceived ? (draft.receivedOn ?? null) : null,
          ...(ended
            ? {
                returnedOn: isReceived && returned ? (returnedOn ?? null) : null,
                returnedAmount: isReceived && returned ? back : null,
              }
            : {}),
          notes: notes.trim(),
        },
      });
      toast.success('Fianza guardada.');
      onOpenChange(false);
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo guardar la fianza.'));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Fianza de la cesión</DialogTitle>
          <DialogDescription>
            Solo informativa: queda constancia de quién te la ha dado y cuándo. No genera cobros,
            facturas ni movimientos de caja.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <DepositFields value={draft} onChange={setDraft} idPrefix="deposit-edit" />
          {ended && draft.amount.trim() !== '' && draft.received && (
            <div className="space-y-2 rounded-md border p-3">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={returned} onCheckedChange={(v) => setReturned(v === true)} />
                La he devuelto
              </label>
              {returned && (
                <ReturnFields
                  returnedOn={returnedOn}
                  onReturnedOn={setReturnedOn}
                  returnedAmount={returnedAmount}
                  onReturnedAmount={setReturnedAmount}
                  idPrefix="deposit-edit"
                />
              )}
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="deposit-edit-notes">Nota de la fianza (opcional)</Label>
            <Input
              id="deposit-edit-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={500}
              placeholder="P. ej. en efectivo"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button onClick={() => void onSubmit()} disabled={update.isPending}>
            {update.isPending && <Loader2 className="mr-1 size-4 animate-spin" />}
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Día de la devolución y lo devuelto (vacío = la fianza entera). */
export function ReturnFields({
  returnedOn,
  onReturnedOn,
  returnedAmount,
  onReturnedAmount,
  idPrefix,
  total,
}: {
  returnedOn: string | undefined;
  onReturnedOn: (d: string | undefined) => void;
  returnedAmount: string;
  onReturnedAmount: (v: string) => void;
  idPrefix: string;
  total?: number | null;
}) {
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <Label>Devuelta el</Label>
        <DateSelect
          value={returnedOn}
          onChange={onReturnedOn}
          years={3}
          max={localDateString()}
          labelSuffix="de la devolución de la fianza"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-returned`}>Importe devuelto</Label>
        <Input
          id={`${idPrefix}-returned`}
          inputMode="decimal"
          placeholder={total != null ? `${formatEur(total)} (entera)` : 'La fianza entera'}
          value={returnedAmount}
          onChange={(e) => onReturnedAmount(e.target.value)}
          className="w-full sm:w-40"
        />
        <p className="text-xs text-muted-foreground">
          Déjalo vacío si la devuelves entera; si te quedas una parte, escribe lo que devuelves.
        </p>
      </div>
    </div>
  );
}
