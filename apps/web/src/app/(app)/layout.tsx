import { ThemeProvider } from 'next-themes';

import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import { AppLockGate } from '@/components/app-lock/app-lock-gate';
import { ConfirmProvider } from '@/components/confirm-provider';
import { AppHeader } from '@/components/layout/app-header';
import { AppSidebar } from '@/components/layout/app-sidebar';
import { HighlightedUpdateDialog } from '@/components/layout/highlighted-update-dialog';
import { ImpersonationBanner } from '@/components/layout/impersonation-banner';
import { LegalAcceptanceBanner } from '@/components/layout/legal-acceptance-banner';
import { PaymentAlertBanner } from '@/components/layout/payment-alert-banner';
import { PlatformBanner } from '@/components/layout/platform-banner';
import { RouteGuard } from '@/components/layout/route-guard';
import { TrialBanner } from '@/components/layout/trial-banner';
import { VerifactuAlertBanner } from '@/components/layout/verifactu-alert-banner';
import { StaffNoTrack } from '@/components/marketing/staff-no-track';
import { RealtimeListener } from '@/components/messages/realtime-listener';
import { StaffPushSync } from '@/components/push/staff-push-sync';
import { PanelAppHead } from '@/components/pwa/panel-app-head';
import { PwaRegister } from '@/components/pwa/pwa-register';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { AuthBootstrap } from '@/lib/auth/bootstrap';
import { GlobalIntlProvider } from '@/lib/i18n/global-intl-provider';

// El panel del staff es su propia PWA instalable (manifest distinto del portal
// del inquilino, que tiene scope /portal). Comparten el mismo service worker.
export const metadata: Metadata = {
  manifest: '/manifest-staff.webmanifest',
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'TrasterOS' },
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#0f172a' },
  ],
};

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <GlobalIntlProvider>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
        <PwaRegister />
        <StaffNoTrack />
        <AuthBootstrap>
          <ConfirmProvider>
            <PanelAppHead />
            <RealtimeListener />
            <StaffPushSync />
            <AppLockGate>
              <SidebarProvider>
                <AppSidebar />
                <SidebarInset className="bg-app">
                  {/* Juntos y fijos: el aviso de soporte no se pierde al bajar. */}
                  <div className="sticky top-0 z-30">
                    <ImpersonationBanner />
                    <AppHeader />
                  </div>
                  <PlatformBanner />
                  <LegalAcceptanceBanner />
                  <HighlightedUpdateDialog />
                  <PaymentAlertBanner />
                  <VerifactuAlertBanner />
                  <TrialBanner />
                  <div className="flex-1">
                    <RouteGuard>{children}</RouteGuard>
                  </div>
                </SidebarInset>
              </SidebarProvider>
            </AppLockGate>
          </ConfirmProvider>
        </AuthBootstrap>
      </ThemeProvider>
    </GlobalIntlProvider>
  );
}
