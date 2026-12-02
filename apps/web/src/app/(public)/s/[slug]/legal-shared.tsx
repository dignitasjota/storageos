import { legalDocRobots } from '@storageos/shared';
import { notFound } from 'next/navigation';
import { NextIntlClientProvider } from 'next-intl';
import { cache } from 'react';

import { getPublicWebMessages, intlLocaleFor, publicWebClientMessages } from './i18n/messages';
import { MeasurementChoice } from './measurement-choice';
import { webUrl } from './site-url';
import { siteChromeTemplate, TenantSiteChrome } from './tenant-site-chrome';

import type { PublicLegalDocDto, TenantLegalDoc } from '@storageos/shared';
import type { Metadata } from 'next';

import { MarkdownView } from '@/components/public/markdown-view';
import { tenantPageMetadata } from '@/lib/seo/tenant-metadata';
import { withPublicHost } from '@/lib/seo/tenant-subdomain-request';
import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

/**
 * Texto legal de la web del tenant. Las condiciones de contratación se piden
 * SIEMPRE al API (sin caché): el inquilino las acepta al firmar con la huella
 * del texto vigente, así que tiene que leer ese mismo texto y no uno guardado
 * de hace unos minutos. `cache` evita pedirlo dos veces en la misma visita
 * (metadatos y página).
 */
const getLegalDoc = cache(async function getLegalDoc(
  slug: string,
  doc: TenantLegalDoc,
): Promise<PublicLegalDocDto | null> {
  try {
    const res = await fetch(
      `${SERVER_API_URL}/public/landing/${encodeURIComponent(slug)}/legal/${doc}`,
      doc === 'condiciones-contratacion'
        ? { headers: internalApiHeaders(), cache: 'no-store' }
        : { headers: internalApiHeaders(), next: { revalidate: 300 } },
    );
    if (!res.ok) return null;
    return await withPublicHost(slug, (await res.json()) as PublicLegalDocDto);
  } catch {
    return null;
  }
});

export async function buildLegalMetadata(slug: string, doc: TenantLegalDoc): Promise<Metadata> {
  const data = await getLegalDoc(slug, doc);
  if (!data) return { title: { absolute: 'No encontrado' }, robots: { index: false } };
  const title = `${data.title} · ${data.tenantName}`;
  return {
    ...tenantPageMetadata({
      tenantName: data.tenantName,
      title,
      description: `${data.title} de ${data.tenantName}.`,
    }),
    alternates: { canonical: webUrl(slug, data.customDomain, { kind: 'legal', doc }).url },
    // Páginas de obligado cumplimiento: se pueden seguir, no hace falta indexarlas.
    robots: legalDocRobots(),
  };
}

/** Aviso legal, privacidad o cookies de la web del tenant (con su marco). */
export async function LegalPageBody({ slug, doc }: { slug: string; doc: TenantLegalDoc }) {
  const data = await getLegalDoc(slug, doc);
  if (!data) notFound();
  const messages = await getPublicWebMessages('es');
  const clientMessages = publicWebClientMessages(messages, await siteChromeTemplate(slug));
  return (
    <NextIntlClientProvider locale={intlLocaleFor('es')} messages={clientMessages}>
      <TenantSiteChrome
        slug={slug}
        fallback={data}
        locale="es"
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
      >
        <article className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
          <h1 className="mb-8 text-3xl font-bold tracking-tight">{data.title}</h1>
          <MarkdownView content={data.markdown} />
          {doc === 'cookies' && <MeasurementChoice slug={slug} />}
        </article>
      </TenantSiteChrome>
    </NextIntlClientProvider>
  );
}
