'use client';

import type { ReactNode } from 'react';

import { FeatureGate } from '@/components/auth/feature-gate';

export default function TelegramSettingsLayout({ children }: { children: ReactNode }) {
  return <FeatureGate feature="telegram_alerts">{children}</FeatureGate>;
}
