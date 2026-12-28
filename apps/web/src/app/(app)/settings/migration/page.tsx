'use client';

import { ArrowRight, Download } from 'lucide-react';
import Link from 'next/link';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useHasFeature, useHasPermission } from '@/lib/auth/hooks';
import { downloadImportTemplate, type ImportEntity } from '@/lib/imports/hooks';

interface MigrationStep {
  title: string;
  description: string;
  /** Importador (para descargar su plantilla). */
  entity?: ImportEntity;
  templateFilename?: string;
  href?: string;
  linkLabel?: string;
  /** Solo con el extra de remesas SEPA. */
  needsSepa?: boolean;
}

/**
 * Orden recomendado: cada paso necesita lo anterior (los contratos buscan el
 * inquilino y el trastero; los mandatos y saldos, el inquilino).
 */
const STEPS: MigrationStep[] = [
  {
    title: 'Crea tus locales y tipos de trastero',
    description:
      'Los trasteros se importan con el nombre de su local y de su tipo, así que tienen que existir antes. Usa los mismos nombres que en tu programa anterior.',
    href: '/facilities',
    linkLabel: 'Ir a Locales',
  },
  {
    title: 'Trasteros',
    description:
      'Código, local, tipo, medidas y precio de cada trastero. Si tu programa solo da los m², usa la columna «Superficie (m²)»: se toma un ancho y un fondo iguales (√m²) y 2,5 m de alto si no lo indicas.',
    entity: 'units',
    templateFilename: 'plantilla-trasteros.csv',
    href: '/units/import',
    linkLabel: 'Importar trasteros',
  },
  {
    title: 'Inquilinos',
    description:
      'Datos de cada cliente: nombre o razón social, documento, email, teléfono y dirección. El email o el documento sirven después para encontrarlo en los contratos.',
    entity: 'customers',
    templateFilename: 'plantilla-inquilinos.csv',
    href: '/customers/import',
    linkLabel: 'Importar inquilinos',
  },
  {
    title: 'Contratos',
    description:
      'Un contrato por trastero alquilado, con su inquilino (email o documento), el código del trastero, la fecha de inicio, la cuota y la fianza. Entran como borradores.',
    entity: 'contracts',
    templateFilename: 'plantilla-contratos.csv',
    href: '/contracts/import',
    linkLabel: 'Importar contratos',
  },
  {
    title: 'Activa los contratos en bloque',
    description:
      'Al terminar la importación de contratos, actívalos todos de una vez: eliges desde qué día factura TrasterOS y si las fianzas ya estaban cobradas. No se envía ningún correo a los inquilinos.',
    href: '/contracts/import',
    linkLabel: 'Va en la importación de contratos',
  },
  {
    title: 'Mandatos SEPA',
    description:
      'Si domicilias los recibos, importa los mandatos con su referencia y fecha de firma originales (cambiarlas equivale a un mandato nuevo ante el banco). Marca «ya cobrado» si ya se ha pasado algún recibo con ellos.',
    entity: 'sepa-mandates',
    templateFilename: 'plantilla-mandatos-sepa.csv',
    href: '/sepa-remittances/import-mandates',
    linkLabel: 'Importar mandatos',
    needsSepa: true,
  },
  {
    title: 'Saldos pendientes',
    description:
      'Lo que cada inquilino debía en el programa anterior, recibo a recibo (o un total por inquilino), y los saldos a favor. Entra como deuda para cobrarla, sin ser una factura nueva ni ir a Veri*Factu, y en pausa (sin recordatorios ni remesas SEPA) hasta que los actives. Si vas a importar también el histórico, puedes crear allí los saldos de sus facturas pendientes en vez de importarlos aquí.',
    entity: 'legacy-balances',
    templateFilename: 'plantilla-saldos-pendientes.csv',
    href: '/invoices/import-legacy',
    linkLabel: 'Importar saldos',
  },
  {
    title: 'Histórico de facturación',
    description:
      'Las facturas antiguas, solo para consulta: el inquilino y tú las veis en su ficha, pero no suman a la deuda ni a los informes, y no se vuelven a facturar. Al importarlas puedes crear el saldo pendiente de las que quedaron por cobrar.',
    entity: 'legacy-invoices',
    templateFilename: 'plantilla-historico-facturacion.csv',
    href: '/legacy-invoices/import',
    linkLabel: 'Importar el histórico',
  },
];

const EXTRAS: MigrationStep[] = [
  {
    title: 'Contactos',
    description: 'Interesados que aún no son clientes.',
    entity: 'leads',
    templateFilename: 'plantilla-contactos.csv',
    href: '/leads/import',
    linkLabel: 'Importar contactos',
  },
  {
    title: 'Gastos',
    description: 'El libro de gastos del programa anterior o de tu asesoría.',
    entity: 'expenses',
    templateFilename: 'plantilla-gastos.csv',
    href: '/expenses/import',
    linkLabel: 'Importar gastos',
  },
];

function StepActions({ step }: { step: MigrationStep }) {
  return (
    <div className="flex flex-wrap gap-2">
      {step.href && step.linkLabel && (
        <Button asChild size="sm" variant="outline">
          <Link href={step.href}>
            {step.linkLabel} <ArrowRight className="ml-1 h-4 w-4" />
          </Link>
        </Button>
      )}
      {step.entity && step.templateFilename && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void downloadImportTemplate(step.entity!, step.templateFilename!, 'xlsx');
          }}
        >
          <Download className="mr-1 h-4 w-4" /> Plantilla Excel
        </Button>
      )}
    </div>
  );
}

/** Guía para traer los datos de otro programa (SpaceManager u otro). */
export default function MigrationGuidePage() {
  const canImport = useHasPermission('imports:manage');
  const hasSepa = useHasFeature('sepa');

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Migrar desde otro programa</h1>
        <p className="text-sm text-muted-foreground">
          Si vienes de SpaceManager u otro programa de trasteros, trae tus datos en este orden.
          Exporta cada listado a Excel o CSV y súbelo tal cual: la primera vez te pediremos que
          digas qué es cada columna y para los siguientes ficheros con las mismas columnas lo
          recordaremos.
        </p>
      </div>

      {!canImport && (
        <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          Para importar hace falta el permiso de importaciones (propietario o gestor).
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Antes de empezar</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Prueba primero con un fichero de pocas filas y revisa la vista previa.</li>
            <li>
              Cada importación avisa de las filas con errores y de las repetidas antes de crear
              nada; las repetidas se pueden omitir.
            </li>
            <li>
              Las fechas pueden ir como dd/mm/aaaa o aaaa-mm-dd, y los importes con coma o punto
              decimal.
            </li>
            <li>Si una columna de tu programa no aparece en la lista, déjala en «No importar».</li>
          </ul>
        </CardContent>
      </Card>

      <ol className="space-y-3">
        {STEPS.map((step, i) => (
          <li key={step.title}>
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
                    {i + 1}
                  </span>
                  {step.title}
                  {step.needsSepa && !hasSepa && (
                    <Badge variant="secondary">Necesita el extra de remesas SEPA</Badge>
                  )}
                </CardTitle>
                <CardDescription>{step.description}</CardDescription>
              </CardHeader>
              <CardContent>
                <StepActions step={step} />
              </CardContent>
            </Card>
          </li>
        ))}
      </ol>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Además, si los usas</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {EXTRAS.map((step) => (
            <div key={step.title} className="space-y-2">
              <p className="text-sm font-medium">{step.title}</p>
              <p className="text-sm text-muted-foreground">{step.description}</p>
              <StepActions step={step} />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
