import type { Metadata } from 'next';

import { LegalPage, formatLegalDate } from '@/components/public/legal-ui';
import { MarkdownView } from '@/components/public/markdown-view';
import { fetchLegalDoc } from '@/lib/legal';
import { shareMetadata } from '@/lib/seo/share';

const DESCRIPTION =
  'Qué cookies y tecnologías equivalentes utiliza TrasterOS, su finalidad, base jurídica y cómo gestionarlas.';

export const metadata: Metadata = {
  alternates: { canonical: '/cookies' },
  title: 'Política de Cookies',
  description: DESCRIPTION,
  ...shareMetadata({
    path: '/cookies',
    title: 'Política de Cookies · TrasterOS',
    description: DESCRIPTION,
  }),
};

// Siempre con el texto vigente: no se genera al compilar.
export const dynamic = 'force-dynamic';

export default async function CookiesPage() {
  const doc = await fetchLegalDoc('cookies');
  return (
    <LegalPage title={doc.title} lastUpdated={formatLegalDate(doc)}>
      <MarkdownView content={doc.content} />
    </LegalPage>
  );
}
