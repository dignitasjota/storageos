import { legalDocumentDate, type LegalDocumentDto } from '@storageos/shared';

import type { ReactNode } from 'react';

/** Contenedor de presentación para las páginas legales (términos, privacidad). */
export function LegalPage({
  title,
  lastUpdated,
  children,
}: {
  title: string;
  lastUpdated: string;
  children: ReactNode;
}) {
  return (
    <div className="container max-w-3xl py-12">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">Última actualización: {lastUpdated}</p>
      <div className="mt-8">{children}</div>
    </div>
  );
}

/**
 * Fecha de la última versión de un documento legal (`es-ES`): la que se guardó
 * en el panel o, con el texto de serie, la de ese texto (`legalDocumentDate`).
 * Antes era siempre «2 de julio de 2026» aunque el texto de serie cambiara.
 */
export function formatLegalDate(doc: Pick<LegalDocumentDto, 'slug' | 'updatedAt'>): string {
  const value = legalDocumentDate(doc);
  // `AAAA-MM-DD` es un día, no un instante: a mediodía para que ninguna zona
  // horaria lo pase al día anterior.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00Z`) : new Date(value);
  return date.toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  });
}
