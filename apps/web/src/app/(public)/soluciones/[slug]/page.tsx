import { notFound } from 'next/navigation';

import type { Metadata } from 'next';

import { MarketingPageView, marketingMetadata } from '@/components/marketing/marketing-page';
import { SOLUTION_PAGES, findMarketingPage } from '@/lib/marketing/pages';
import { fetchPublicPlans } from '@/lib/platform-plans';

export function generateStaticParams() {
  return SOLUTION_PAGES.map((p) => ({ slug: p.slug }));
}

export const dynamicParams = false;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const page = findMarketingPage('solution', (await params).slug);
  return page ? marketingMetadata(page) : {};
}

export default async function SolutionPage({ params }: { params: Promise<{ slug: string }> }) {
  const page = findMarketingPage('solution', (await params).slug);
  if (!page) notFound();
  // «En qué plan está» sale del catálogo público de planes (SEO web M8).
  return <MarketingPageView page={page} plans={await fetchPublicPlans()} />;
}
