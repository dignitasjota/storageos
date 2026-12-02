'use client';

import {
  SEO_API_PROBE_COST,
  SEO_API_PROBE_LABELS,
  SEO_API_PROBE_METHODS,
  seoApiProbeByDomain,
  type SeoApiProbeMethod,
  type SeoSistrixApiDto,
} from '@storageos/shared';
import { FlaskConical, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { seoErrorMessage } from '../seo-errors';

import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { formatDateTime } from '@/lib/format';
import { useSistrixApiProbe, useSistrixApiSamples } from '@/lib/seo-advanced/improvement-hooks';

const COST = SEO_API_PROBE_COST;

/**
 * «Probar la API con una consulta» (solo la plataforma): UNA llamada real a la
 * API clásica de SISTRIX para guardar su respuesta como muestra y ver cómo
 * cuenta los créditos. Tiene su propia autorización (la casilla y la
 * confirmación): no necesita «Continuar por API», funciona con el MCP en
 * marcha y no despierta ninguna tanda.
 */
export function SistrixApiProbeCard({ api, canEdit }: { api: SeoSistrixApiDto; canEdit: boolean }) {
  const confirm = useConfirm();
  const probe = useSistrixApiProbe();
  const samples = useSistrixApiSamples();
  const [method, setMethod] = useState<SeoApiProbeMethod>('domain.kwcount.seo');
  const [domain, setDomain] = useState('trasteros.pro');
  const [keyword, setKeyword] = useState('trasteros valencia');
  const [open, setOpen] = useState<string | null>(null);
  const [authorized, setAuthorized] = useState(false);
  const target = (seoApiProbeByDomain(method) ? domain : keyword).trim();

  if (!api.hasKey || !api.enabled) return null;

  const run = async () => {
    const yes = await confirm({
      title: 'Probar la API con una consulta',
      description: `Se hará UNA llamada real a SISTRIX y gastará hasta ${COST[method]} crédito${COST[method] === 1 ? '' : 's'} de la API. La respuesta se guarda como muestra y el gasto se anota en el presupuesto. ¿Autorizas la consulta?`,
      confirmLabel: 'Sí, gastar los créditos',
    });
    if (!yes) return;
    try {
      const res = await probe.mutateAsync({
        method,
        authorizedCredits: COST[method],
        ...(seoApiProbeByDomain(method) ? { domain: target } : { keyword: target }),
      });
      setAuthorized(false);
      if (res.outcome === 'error') toast.error(res.message);
      else toast.success(res.message);
    } catch (err) {
      toast.error(seoErrorMessage(err));
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <FlaskConical className="size-4" aria-hidden /> Probar la API con una consulta
        </CardTitle>
        <CardDescription>
          Una sola llamada real para ver la forma de la respuesta y cuántos créditos cuenta. Solo
          gasta esta consulta: no hace falta «Continuar por API» y no pone en marcha ninguna tanda.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {canEdit && (
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Consulta</Label>
                <Select value={method} onValueChange={(v) => setMethod(v as SeoApiProbeMethod)}>
                  <SelectTrigger aria-label="Consulta de prueba">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SEO_API_PROBE_METHODS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {SEO_API_PROBE_LABELS[m]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="probe-target">
                  {seoApiProbeByDomain(method) ? 'Dominio' : 'Búsqueda'}
                </Label>
                <Input
                  id="probe-target"
                  value={seoApiProbeByDomain(method) ? domain : keyword}
                  onChange={(e) =>
                    seoApiProbeByDomain(method)
                      ? setDomain(e.target.value)
                      : setKeyword(e.target.value)
                  }
                />
              </div>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={authorized}
                onChange={(e) => setAuthorized(e.target.checked)}
              />
              Autorizo gastar hasta {COST[method]} {COST[method] === 1 ? 'crédito' : 'créditos'} de
              la API de SISTRIX en esta consulta.
            </label>
            <Button
              size="sm"
              onClick={() => void run()}
              disabled={!authorized || !target || probe.isPending}
            >
              {probe.isPending && <Loader2 className="mr-1 size-4 animate-spin" aria-hidden />}
              Probar (hasta {COST[method]} {COST[method] === 1 ? 'crédito' : 'créditos'})
            </Button>
          </div>
        )}
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Muestras guardadas</p>
          {samples.isError ? (
            <SectionError onRetry={() => void samples.refetch()} />
          ) : samples.isLoading ? (
            <p className="text-sm text-muted-foreground">Cargando…</p>
          ) : (samples.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">Aún no hay ninguna.</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {samples.data?.map((s) => (
                <li key={s.id} className="space-y-1 p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs">{s.method}</span>
                    <Badge variant="outline" className="font-normal">
                      {s.credits} {s.credits === 1 ? 'crédito' : 'créditos'}
                      {s.creditsKnown ? '' : ' (estimados)'}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {formatDateTime(s.createdAt)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => setOpen(open === s.id ? null : s.id)}
                    >
                      {open === s.id ? 'Ocultar la respuesta' : 'Ver la respuesta'}
                    </Button>
                  </div>
                  {open === s.id && (
                    <pre className="max-h-72 overflow-auto rounded bg-muted p-2 text-xs">
                      {JSON.stringify(s.response, null, 2)}
                    </pre>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
