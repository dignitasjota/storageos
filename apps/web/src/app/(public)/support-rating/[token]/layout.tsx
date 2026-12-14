import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Valorar la atención',
  robots: { index: false, follow: false },
};

export default function SupportRatingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
