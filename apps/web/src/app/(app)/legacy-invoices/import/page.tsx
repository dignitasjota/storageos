'use client';

import Link from 'next/link';

import type { LegacyInvoicesImportCommitDto } from '@storageos/shared';

import { ImportWizard } from '@/components/imports/import-wizard';
import { Button } from '@/components/ui/button';

export default function ImportLegacyInvoicesPage() {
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
      note="Es solo para consultar: no suma a la deuda, ni a lo facturado, ni a los libros de IVA, y no se envía a Veri*Factu. Lo que quede por cobrar se importa aparte como saldo pendiente. Los inquilinos tienen que estar ya importados: se buscan por su email, su documento o su nombre. El contrato se enlaza por su número o por el trastero en la fecha de la factura. Si no pones el estado, sale de lo cobrado. Una factura ya importada (mismo programa y número) cuenta como repetida: «crear igualmente» la sustituye. Cada importación se puede deshacer entera."
      afterCommit={(result) => {
        const { batchId } = result as LegacyInvoicesImportCommitDto;
        if (!batchId) return null;
        return (
          <p className="text-sm text-muted-foreground">
            Si algo no ha quedado bien, puedes deshacer esta importación entera desde{' '}
            <Button asChild variant="link" className="h-auto p-0">
              <Link href="/legacy-invoices">las importaciones del histórico</Link>
            </Button>
            .
          </p>
        );
      }}
    />
  );
}
