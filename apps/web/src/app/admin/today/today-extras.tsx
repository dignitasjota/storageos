'use client';

import {
  adminTodayByTenant,
  adminTodaySectionLabel,
  pluralEs,
  type AdminTodayDto,
} from '@storageos/shared';
import { Mail } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { toast } from 'sonner';

import { ExpandableList } from './today-rows';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useSaveTodaySummary,
  useTestTodaySummary,
  useTodaySummary,
  useTodayTrend,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

const errorText = (err: unknown) => (err instanceof ApiError ? err.body.message : 'Error');

/** La bandeja por tenant: todo lo que le pasa a cada uno, junto. */
export function ByTenantView({ data }: { data: AdminTodayDto }) {
  const groups = adminTodayByTenant(data);
  if (groups.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        Ningún tenant tiene nada pendiente.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <ExpandableList>
        {groups.map((g) => (
          <div key={g.tenantId} className="rounded-md border bg-card p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link href={`/admin/tenants/${g.tenantId}`} className="font-medium hover:underline">
                {g.tenantName}
              </Link>
              <span className="text-xs text-muted-foreground">
                {pluralEs(g.items.length, 'aviso', 'avisos')}
              </span>
            </div>
            <ul className="mt-1 space-y-0.5">
              {g.items.map((i) => (
                <li key={i.key} className="flex items-center justify-between gap-2">
                  <Link href={i.href} className="min-w-0 truncate hover:underline">
                    {i.label}
                  </Link>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {adminTodaySectionLabel(i.section)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </ExpandableList>
    </div>
  );
}

/** Cómo va el equipo: lo que aparece y lo que se cierra cada día. */
export function TodayTrend() {
  const trend = useTodayTrend();
  const days = trend.data ?? [];
  if (days.length < 2) return null;
  const rows = days.map((d) => ({ ...d, label: `${d.day.slice(8, 10)}/${d.day.slice(5, 7)}` }));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Cómo vamos (últimos {rows.length} días)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="h-56">
          <ResponsiveContainer
            width="100%"
            height="100%"
            initialDimension={{ width: 600, height: 224 }}
          >
            <ComposedChart data={rows} margin={{ left: -20, right: 8 }}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-border" />
              <XAxis dataKey="label" tickLine={false} fontSize={11} />
              <YAxis allowDecimals={false} tickLine={false} axisLine={false} fontSize={11} />
              <Tooltip />
              <Legend />
              <Bar
                dataKey="opened"
                name="Aparecidos"
                fill="var(--seo-current)"
                radius={[4, 4, 0, 0]}
              />
              <Bar
                dataKey="closed"
                name="Cerrados"
                fill="var(--seo-previous)"
                radius={[4, 4, 0, 0]}
              />
              <Line
                dataKey="urgent"
                name="Urgentes al final del día"
                stroke="currentColor"
                strokeWidth={2}
                dot={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Ver los números</summary>
          <table className="mt-2 w-full text-left text-xs">
            <thead>
              <tr>
                <th className="font-medium">Día</th>
                <th className="font-medium">Aparecidos</th>
                <th className="font-medium">Cerrados</th>
                <th className="font-medium">Urgentes</th>
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((r) => (
                <tr key={r.day}>
                  <td>{r.label}</td>
                  <td>{r.opened}</td>
                  <td>{r.closed}</td>
                  <td>{r.urgent}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </CardContent>
    </Card>
  );
}

/** A qué hora y por dónde recibir tu resumen de «Hoy». */
export function SummaryButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Mail className="size-4" />
        Resumen diario
      </Button>
      {open && <SummaryDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function SummaryDialog({ onClose }: { onClose: () => void }) {
  const settings = useTodaySummary();
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Tu resumen diario</DialogTitle>
          <DialogDescription>
            Lo urgente de «Hoy» y cuánto está a tu nombre. Solo te llega a ti.
          </DialogDescription>
        </DialogHeader>
        {settings.data ? (
          <SummaryForm initial={settings.data} onClose={onClose} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {settings.isError ? 'No se pudo cargar.' : 'Cargando…'}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SummaryForm({
  initial,
  onClose,
}: {
  initial: { hour: number | null; email: boolean; push: boolean };
  onClose: () => void;
}) {
  const save = useSaveTodaySummary();
  const test = useTestTodaySummary();
  const [hour, setHour] = useState(initial.hour === null ? 'off' : String(initial.hour));
  const [email, setEmail] = useState(initial.email);
  const [push, setPush] = useState(initial.push);
  const input = { hour: hour === 'off' ? null : Number(hour), email, push };

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <span className="text-sm font-medium">Hora (España)</span>
        <Select value={hour} onValueChange={setHour}>
          <SelectTrigger aria-label="Hora del resumen">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">No enviarlo</SelectItem>
            {Array.from({ length: 24 }, (_, h) => (
              <SelectItem key={h} value={String(h)}>
                {String(h).padStart(2, '0')}:00
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={email} onCheckedChange={(v) => setEmail(v === true)} />
        Por correo
      </label>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={push} onCheckedChange={(v) => setPush(v === true)} />
        En la campana y en el móvil (si tienes los avisos activados)
      </label>
      <DialogFooter className="gap-2">
        <Button
          variant="ghost"
          disabled={test.isPending || (!email && !push)}
          onClick={async () => {
            try {
              await save.mutateAsync(input);
              await test.mutateAsync();
              toast.success('Enviado.');
            } catch (err) {
              toast.error(errorText(err));
            }
          }}
        >
          Guardar y enviármelo ahora
        </Button>
        <Button
          disabled={save.isPending}
          onClick={() =>
            save.mutate(input, {
              onSuccess: () => {
                toast.success('Guardado.');
                onClose();
              },
              onError: (err) => toast.error(errorText(err)),
            })
          }
        >
          Guardar
        </Button>
      </DialogFooter>
    </div>
  );
}
