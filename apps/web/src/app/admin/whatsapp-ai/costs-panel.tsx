'use client';

import { Loader2 } from 'lucide-react';

import { count, money, Stat } from './shared';

import { AdminError } from '@/components/admin/admin-error';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAdminWhatsappAiCosts } from '@/lib/admin/whatsapp-ai-hooks';

const PRICE_SOURCE = {
  known: '',
  custom: 'precio escrito por ti',
  estimate: 'precio estimado: escríbelo en Ajustes',
} as const;

/** Coste y consumo del mes con la IA de la plataforma y margen del extra. */
export function CostsPanel() {
  const costs = useAdminWhatsappAiCosts();
  if (costs.isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const d = costs.data;
  if (!d) return <AdminError onRetry={() => void costs.refetch()} />;
  const { addon } = d;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Este mes con la IA de TrasterOS</CardTitle>
          <CardDescription>
            Estimado a partir de los tokens, con 1 $ = {d.usdEurRate.toLocaleString('es-ES')} €. Lo
            que responden las claves de los negocios no te cuesta.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Coste hasta hoy"
              value={money(d.costEur)}
              hint={`A fin de mes: ${money(d.forecastEur)}`}
            />
            <Stat label="Respuestas enviadas" value={count(d.replies)} />
            <Stat
              label="Coste por respuesta"
              value={d.costPerReplyEur === null ? '—' : money(d.costPerReplyEur)}
            />
            <Stat
              label="Tokens (entrada / salida)"
              value={`${count(d.inputTokens)} / ${count(d.outputTokens)}`}
              hint={`${count(d.calls)} llamadas`}
            />
          </div>
          {d.models.length > 0 && (
            <ul className="divide-y rounded-lg border text-sm">
              {d.models.map((m) => (
                <li key={m.model} className="flex flex-wrap justify-between gap-x-4 gap-y-1 p-3">
                  <span className="break-all">
                    {m.model}
                    {PRICE_SOURCE[m.priceSource] && (
                      <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">
                        {PRICE_SOURCE[m.priceSource]}
                      </span>
                    )}
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {count(m.calls)} llamadas · {money(m.costEur)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Margen del extra de WhatsApp</CardTitle>
          <CardDescription>
            Sin IVA. Cuenta a quien paga el extra aparte; los negocios que lo tienen incluido en su
            plan o de cortesía suman coste pero no ingresos aquí.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Precio del extra al mes"
              value={addon.priceEur === null ? '—' : money(addon.priceEur)}
            />
            <Stat
              label="Ingresos al mes"
              value={money(addon.revenueEur)}
              hint={`${count(addon.paying)} ${addon.paying === 1 ? 'negocio lo paga' : 'negocios lo pagan'}`}
            />
            <Stat
              label="Margen previsto del mes"
              value={money(addon.marginEur)}
              hint="Ingresos menos el coste a fin de mes"
            />
            <Stat
              label="Un negocio que gaste todo su límite"
              value={addon.fullLimitCostEur === null ? '—' : money(addon.fullLimitCostEur)}
              hint={
                addon.fullLimitCostEur === null
                  ? 'Hace falta un límite y alguna respuesta'
                  : 'de coste, con el límite general'
              }
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
