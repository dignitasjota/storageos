import type { Metadata } from 'next';

import { LegalPage, formatLegalDate } from '@/components/public/legal-ui';
import { MarkdownView } from '@/components/public/markdown-view';
import { fetchLegalDoc } from '@/lib/legal';
import { shareMetadata } from '@/lib/seo/share';

const DESCRIPTION =
  'Condiciones de uso del servicio TrasterOS: objeto, cuenta, planes y pagos, obligaciones, responsabilidad, cancelación, protección de datos y ley aplicable.';

export const metadata: Metadata = {
  alternates: { canonical: '/terminos' },
  title: 'Términos y Condiciones',
  description: DESCRIPTION,
  ...shareMetadata({
    path: '/terminos',
    title: 'Términos y Condiciones · TrasterOS',
    description: DESCRIPTION,
  }),
};

// Siempre con el texto vigente: no se genera al compilar.
export const dynamic = 'force-dynamic';

export default async function TermsPage() {
  const doc = await fetchLegalDoc('terms');
  return (
    <LegalPage title={doc.title} lastUpdated={formatLegalDate(doc)}>
      <MarkdownView content={doc.content} />
    </LegalPage>
  );
}
