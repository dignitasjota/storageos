import Link from 'next/link';
import { notFound } from 'next/navigation';

import type { Metadata } from 'next';

import { LegalPage, formatLegalDate } from '@/components/public/legal-ui';
import { MarkdownView } from '@/components/public/markdown-view';
import { fetchLegalVersionText } from '@/lib/legal';

const CURRENT_PATH: Record<string, string> = {
  terms: '/terminos',
  privacy: '/privacidad',
  cookies: '/cookies',
  'data-deletion': '/eliminar-datos',
};

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Versión de un texto legal',
  robots: { index: false, follow: true },
};

/** El texto de un cambio anunciado, tal como se publicó (enlace del correo). */
export default async function LegalVersionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const version = await fetchLegalVersionText(id);
  if (!version) notFound();
  return (
    <LegalPage
      title={version.title}
      lastUpdated={formatLegalDate({ slug: version.slug, updatedAt: version.createdAt })}
    >
      <p className="mb-6 text-sm text-muted-foreground">
        Estás leyendo la versión publicada ese día. El texto vigente está{' '}
        <Link href={CURRENT_PATH[version.slug] ?? '/'} className="underline">
          aquí
        </Link>
        .
      </p>
      <MarkdownView content={version.content} />
    </LegalPage>
  );
}
