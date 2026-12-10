import type { Metadata } from 'next';

import { LegalPage, formatLegalDate } from '@/components/public/legal-ui';
import { MarkdownView } from '@/components/public/markdown-view';
import { fetchLegalDoc } from '@/lib/legal';
import { shareMetadata } from '@/lib/seo/share';

const DESCRIPTION =
  'Cómo TrasterOS trata los datos personales conforme al RGPD y la LOPDGDD: responsable, finalidades, base jurídica, encargados, derechos y contacto.';

export const metadata: Metadata = {
  alternates: { canonical: '/privacidad' },
  title: 'Política de Privacidad',
  description: DESCRIPTION,
  ...shareMetadata({
    path: '/privacidad',
    title: 'Política de Privacidad · TrasterOS',
    description: DESCRIPTION,
  }),
};

// Siempre con el texto vigente: no se genera al compilar.
export const dynamic = 'force-dynamic';

export default async function PrivacyPage() {
  const doc = await fetchLegalDoc('privacy');
  return (
    <LegalPage title={doc.title} lastUpdated={formatLegalDate(doc)}>
      <MarkdownView content={doc.content} />
    </LegalPage>
  );
}
