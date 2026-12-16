'use client';

import { buildGtmContainer } from '@storageos/shared';
import { Download } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

function download() {
  const blob = new Blob([JSON.stringify(buildGtmContainer(), null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'trasteros-gtm.json';
  a.click();
  URL.revokeObjectURL(url);
}

/** Contenedor de partida para importar en Google Tag Manager, con sus pasos. */
export function GtmContainerCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Contenedor listo para importar</CardTitle>
        <CardDescription>
          Las etiquetas de Google Analytics de tu web, ya preparadas. Solo hace falta si quieres que
          Google Analytics vaya por Google Tag Manager.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <Button type="button" variant="outline" onClick={download}>
          <Download className="mr-2 size-4" aria-hidden />
          Descargar contenedor
        </Button>
        <ol className="list-decimal space-y-2 pl-5 text-muted-foreground">
          <li>
            En Google Tag Manager: Administrar → Importar contenedor. Elige el archivo, un espacio
            de trabajo nuevo y <strong>Combinar</strong> → Cambiar el nombre de lo que coincida.
          </li>
          <li>
            Si ya tenías una etiqueta de Google Analytics con el mismo «G-…», quítala: contaría dos
            veces cada visita.
          </li>
          <li>No hay que escribir tu «G-…» en ninguna etiqueta: se lo pasa tu web.</li>
          <li>
            Publica el contenedor y después marca arriba «Google Analytics va por Google Tag
            Manager». En ese orden no se pierde ni se repite ninguna visita.
          </li>
          <li>
            Compruébalo con «Vista previa»: acepta las cookies en tu web y mira que se activan las
            dos etiquetas de TrasterOS.
          </li>
        </ol>
        <p className="text-muted-foreground">
          La contratación pagada y las devoluciones no pasan por el contenedor: no añadas etiquetas
          para ellas.
        </p>
      </CardContent>
    </Card>
  );
}
