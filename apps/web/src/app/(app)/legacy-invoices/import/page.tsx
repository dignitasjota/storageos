'use client';

import { LEGACY_DEFAULT_SOURCE, type LegacyInvoicesImportCommitDto } from '@storageos/shared';
import Link from 'next/link';
import { useState } from 'react';

import { ImportWizard } from '@/components/imports/import-wizard';
import { Button } from '@/components/ui/button';
import { useHasPermission } from '@/lib/auth/hooks';
import { formatEur } from '@/lib/format';

export default function ImportLegacyInvoicesPage() {
  const canCharge = useHasPermission('invoices:manage');
  const [createBalances, setCreateBalances] = useState(false);
  return (
    <ImportWizard
      entity="legacy-invoices"
      title="Importar el histórico de facturación"
      description="Sube un CSV o Excel con las facturas de tu programa anterior (por ejemplo, SpaceManager) para consultarlas en la ficha de cada inquilino. Fechas como 15/03/2024 o 2024-03-15 e importes con coma decimal."
      templateFilename="plantilla-historico-facturacion.csv"
      backHref="/legacy-invoices"
      backLabel="Histórico de facturación"
      doneHref="/legacy-invoices"
      doneLabel="Ver las importaciones"
      sourceProgram={{ defaultValue: LEGACY_DEFAULT_SOURCE }}
      sendFileName
      note="Es solo para consultar: no suma a la deuda, ni a lo facturado, ni a los libros de IVA, y no se envía a Veri*Factu. Lo que quede por cobrar se convierte en saldo pendiente (con la casilla de abajo o importando los saldos aparte). Los inquilinos tienen que estar ya importados: se buscan por su email, su documento o su nombre. El contrato se enlaza por su número o por el trastero en la fecha de la factura. Si no pones el estado, sale de lo cobrado. Una factura ya importada (mismo programa y número) cuenta como repetida: «crear igualmente» la sustituye. Cada importación se puede deshacer entera."
      extraCommitBody={canCharge && createBalances ? { createBalances: true } : {}}
      commitOptions={
        canCharge ? (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={createBalances}
              onChange={(e) => setCreateBalances(e.target.checked)}
            />
            <span>
              Crear también el <strong>saldo pendiente</strong> de las facturas que quedaron por
              cobrar, para cobrarlas aquí (Deudores, área de clientes). Llegan en pausa: sin
              recordatorios ni remesas SEPA hasta que los actives. No lo marques si ya importaste
              los saldos aparte: las que ya tengan su saldo solo se enlazan.
            </span>
          </label>
        ) : null
      }
      afterCommit={(result) => {
        const { batchId, balances } = result as LegacyInvoicesImportCommitDto;
        if (!batchId) return null;
        return (
          <div className="space-y-2 text-sm">
            {balances && (
              <p>
                Saldos pendientes creados: <strong>{balances.created}</strong>
                {balances.created > 0 && <> ({formatEur(balances.total)})</>}
                {balances.linked > 0 && (
                  <> · enlazados a saldos que ya existían: {balances.linked}</>
                )}
                {balances.failed.length > 0 && (
                  <span className="text-destructive">
                    {' '}
                    · sin crear:{' '}
                    {balances.failed.map((f) => `${f.number} (${f.message})`).join('; ')}
                  </span>
                )}
                {balances.created > 0 && (
                  <>
                    {' '}
                    ·{' '}
                    <Button asChild variant="link" className="h-auto p-0">
                      <Link href="/invoices?type=legacy">ver los saldos</Link>
                    </Button>
                  </>
                )}
              </p>
            )}
            <p className="text-muted-foreground">
              Si algo no ha quedado bien, puedes deshacer esta importación entera desde{' '}
              <Button asChild variant="link" className="h-auto p-0">
                <Link href="/legacy-invoices">las importaciones del histórico</Link>
              </Button>
              {balances && balances.created > 0
                ? ' (antes deshaz o anula los saldos que se crearon).'
                : '.'}
            </p>
          </div>
        );
      }}
    />
  );
}
