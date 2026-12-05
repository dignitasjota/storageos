'use client';

import { Plus, Trash2 } from 'lucide-react';

import type { SepaMandateBands } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** Un tramo en el formulario (texto mientras se escribe). */
export interface BandDraft {
  upTo: string;
  amount: string;
}

export interface BandsDraft {
  addonPlans: BandDraft[];
  includedPlans: BandDraft[];
}

export function bandsToDraft(b: SepaMandateBands): BandsDraft {
  const map = (l: SepaMandateBands['addonPlans']) =>
    l.map((x) => ({ upTo: String(x.upTo), amount: String(x.amount) }));
  return { addonPlans: map(b.addonPlans), includedPlans: map(b.includedPlans) };
}

/** Del formulario a los tramos (null con un mensaje si algo no vale). */
export function draftToBands(d: BandsDraft): {
  bands: SepaMandateBands | null;
  error: string | null;
} {
  const parse = (l: BandDraft[]) =>
    l.map((x) => ({
      upTo: Math.floor(Number(x.upTo)),
      amount: Number(String(x.amount).replace(',', '.')),
    }));
  const bands = { addonPlans: parse(d.addonPlans), includedPlans: parse(d.includedPlans) };
  for (const list of [bands.addonPlans, bands.includedPlans]) {
    if (list.length === 0) return { bands: null, error: 'Cada grupo necesita al menos un tramo.' };
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      if (!Number.isFinite(b.upTo) || b.upTo < 1 || !Number.isFinite(b.amount) || b.amount < 0) {
        return { bands: null, error: 'Escribe hasta cuántos clientes y el suplemento (0 o más).' };
      }
      if (i > 0 && b.upTo <= list[i - 1]!.upTo) {
        return { bands: null, error: 'Cada tramo tiene que llegar más lejos que el anterior.' };
      }
    }
  }
  return { bands, error: null };
}

/**
 * Los tramos de la domiciliación SEPA por clientes domiciliados: hasta cuántos
 * llega cada uno y el suplemento al mes que se cobra con la cuota. Dos grupos:
 * los planes sin SEPA (la tienen con el extra «Domiciliación SEPA»: el total es
 * su precio más el suplemento) y los que la incluyen.
 */
export function SepaBandsEditor({
  value,
  onChange,
  sepaPrice,
}: {
  value: BandsDraft;
  onChange: (v: BandsDraft) => void;
  /** Precio del extra «Domiciliación SEPA» (para enseñar el total). */
  sepaPrice: number;
}) {
  const group = (key: keyof BandsDraft, title: string, hint: string, total: boolean) => {
    const list = value[key];
    const set = (next: BandDraft[]) => onChange({ ...value, [key]: next });
    return (
      <div className="space-y-2 rounded-md border p-3">
        <p className="text-xs font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
        {list.map((b, i) => {
          const from = i === 0 ? 0 : Number(list[i - 1]!.upTo) + 1;
          const amount = Number(String(b.amount).replace(',', '.')) || 0;
          return (
            <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="w-16 text-muted-foreground">
                {i === 0 ? 'Hasta' : `De ${from || '…'} a`}
              </span>
              <Input
                type="number"
                className="h-8 w-24"
                aria-label="Hasta cuántos clientes domiciliados"
                value={b.upTo}
                onChange={(e) =>
                  set(list.map((x, j) => (j === i ? { ...x, upTo: e.target.value } : x)))
                }
              />
              <span className="text-muted-foreground">clientes · +</span>
              <Input
                inputMode="decimal"
                className="h-8 w-20"
                aria-label="Suplemento al mes (€)"
                value={b.amount}
                onChange={(e) =>
                  set(list.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))
                }
              />
              <span className="text-muted-foreground">€/mes</span>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Quitar tramo"
                disabled={list.length <= 1}
                onClick={() => set(list.filter((_, j) => j !== i))}
              >
                <Trash2 className="size-4" />
              </Button>
              {total && (
                <span className="basis-full pl-[4.5rem] text-muted-foreground">
                  Total con el extra: {(sepaPrice + amount).toLocaleString('es-ES')} €/mes
                </span>
              )}
            </div>
          );
        })}
        <Button
          variant="outline"
          size="sm"
          disabled={list.length >= 10}
          onClick={() => set([...list, { upTo: '', amount: '' }])}
        >
          <Plus className="mr-1 size-4" /> Añadir tramo
        </Button>
      </div>
    );
  };
  return (
    <div className="space-y-3">
      {group(
        'addonPlans',
        'Planes sin SEPA (Basic, Starter: con el extra «Domiciliación SEPA»)',
        'Suplemento sobre el precio del extra. Por encima del último tramo se sigue cobrando el último y se le recomienda el Pro.',
        true,
      )}
      {group(
        'includedPlans',
        'Planes con SEPA incluida (Pro, Administrador)',
        'Suplemento sobre el plan (0 = incluida). Por encima del último tramo se sigue cobrando el último y te llega un aviso para darle un precio a medida.',
        false,
      )}
      <p className="text-xs text-muted-foreground">
        Se cuentan los mandatos SEPA activos del tenant con sus inquilinos antes de cada cobro de la
        cuota. Nunca se cobra por remesa ni por recibo. Cambiar los tramos vale para las cuentas
        nuevas; para llevarlos a las que ya los tienen (o a las que aún no), usa «Aplicar a los
        actuales» con fecha y aviso.
      </p>
    </div>
  );
}
