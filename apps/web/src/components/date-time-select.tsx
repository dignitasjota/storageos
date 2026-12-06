'use client';

import { isoToZonedParts, zonedWallTimeToIso } from '@storageos/shared';

import { DateSelect } from '@/components/month-year-select';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const HOURS = Array.from({ length: 24 * 2 }, (_, i) => {
  const h = Math.floor(i / 2);
  const m = i % 2 === 0 ? '00' : '30';
  return `${String(h).padStart(2, '0')}:${m}`;
});

/** ISO → partes en la hora de España (redondeado a la media hora de antes). */
function split(value: string | null): { date: string | undefined; time: string } {
  if (!value) return { date: undefined, time: '09:00' };
  const { date, time } = isoToZonedParts(value);
  const [h, m] = time.split(':');
  return { date, time: `${h}:${Number(m) < 30 ? '00' : '30'}` };
}

/**
 * Día y hora (cada media hora) con desplegables, siempre en **hora de España**
 * (lo usa el panel admin para programar envíos y publicaciones): quien lo usa
 * desde otra zona elige y ve la hora de España, y el API recibe el instante
 * correcto también el día del cambio de hora. Devuelve un ISO (UTC); sin día,
 * null. (Los `<input type="datetime-local">` no funcionan igual en todos los
 * navegadores.)
 */
export function DateTimeSelect({
  value,
  onChange,
  future = true,
  around = false,
  clearable = false,
  labelSuffix,
}: {
  value: string | null;
  onChange: (iso: string | null) => void;
  future?: boolean;
  /** El año pasado, este y el que viene (p. ej. algo que ya empezó). */
  around?: boolean;
  /** Botón «Quitar» para volver a «sin fecha». */
  clearable?: boolean;
  /** Se añade a las etiquetas accesibles («Día de inicio»…). */
  labelSuffix?: string;
}) {
  const { date, time } = split(value);
  const emit = (d: string | undefined, t: string) => {
    if (!d) return onChange(null);
    onChange(zonedWallTimeToIso(d, t));
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <DateSelect
        value={date}
        onChange={(d) => emit(d, time)}
        future={future}
        around={around}
        {...(labelSuffix ? { labelSuffix } : {})}
      />
      <Select value={time} onValueChange={(t) => emit(date, t)} disabled={!date}>
        <SelectTrigger className="w-24" aria-label={labelSuffix ? `Hora ${labelSuffix}` : 'Hora'}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {HOURS.map((h) => (
            <SelectItem key={h} value={h}>
              {h}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="text-xs text-muted-foreground">hora de España</span>
      {clearable && value && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          onClick={() => onChange(null)}
        >
          Quitar
        </button>
      )}
    </div>
  );
}
