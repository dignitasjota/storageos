'use client';

import { LEGACY_DEFAULT_SOURCE } from '@storageos/shared';

import { LegacyImportsCard } from './legacy-imports-card';

import { ImportWizard } from '@/components/imports/import-wizard';

export default function ImportLegacyBalancesPage() {
  return (
    <>
      <ImportWizard
        entity="legacy-balances"
        title="Saldos pendientes del sistema anterior"
        description="Sube un CSV o Excel con lo que cada inquilino debía en tu programa anterior (SpaceManager u otro). El inquilino se busca por email o documento; importa antes los clientes y los contratos."
        templateFilename="plantilla-saldos-pendientes.csv"
        backHref="/invoices"
        backLabel="Facturas"
        doneHref="/invoices?type=legacy"
        doneLabel="Ver los saldos importados"
        sourceProgram={{ defaultValue: LEGACY_DEFAULT_SOURCE }}
        note="Una fila por factura pendiente (con su número y fecha) o un total por inquilino. El importe es lo que falta por pagar, IVA incluido; si es negativo (o el tipo dice «a favor»), es un saldo a favor que se descuenta de la siguiente factura de su contrato. Los saldos no son facturas nuestras: no van a Veri*Factu ni a los libros, se cobran como cualquier deuda y llegan en pausa: sin recordatorios ni cobros automáticos y fuera de las remesas SEPA hasta que los actives. Una factura ya importada sale como repetida."
      />
      <div className="px-4 pb-6 sm:px-6">
        <LegacyImportsCard />
      </div>
    </>
  );
}
