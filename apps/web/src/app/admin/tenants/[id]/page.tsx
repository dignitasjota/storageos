'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  AdminTenantActionSchema,
  type AdminTenantActionInput,
  SuspendTenantSchema,
  type SuspendTenantInput,
  ExtendTrialSchema,
  type ExtendTrialInput,
  ImpersonateSchema,
  type ImpersonateInput,
  type AdminTenantDto,
} from '@storageos/shared';
import { Loader2, Mail, MoreVertical, Pencil } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { AccountActivationBanner } from './account-activation-banner';
import { AiUsageCard } from './ai-usage-card';
import { ApprovalRequestsCard } from './approval-requests-card';
import { CancelTenantDialog } from './cancel-tenant-dialog';
import { FeatureOverridesCard } from './feature-overrides-card';
import { GatewaysCard } from './gateways-card';
import { OnboardingCard } from './onboarding-card';
import { PlatformInvoicesCard } from './platform-invoices-card';
import { RequestApprovalDialog } from './request-approval-dialog';
import { ResetDataDialog } from './reset-data-dialog';
import { SaasPaymentsCard } from './saas-payments-card';
import { SubscriptionPreviewBox } from './subscription-preview';
import { TenantAccountCard } from './tenant-account-card';
import { TenantAddonsCard } from './tenant-addons-card';
import { TenantBusinessCard } from './tenant-business-card';
import { TenantConfigCard } from './tenant-config-card';
import { TenantCustomersDialog } from './tenant-customers-dialog';
import { TenantEditDialog } from './tenant-edit-dialog';
import { TenantEmailDialog } from './tenant-email-dialog';
import { ExportNowButton, TenantExportsCard } from './tenant-exports';
import { TenantFacilitiesDialog } from './tenant-facilities-dialog';
import { TenantFollowupsCard } from './tenant-followups-card';
import { TenantHealthCard } from './tenant-health-card';
import { TenantImpersonationsCard } from './tenant-impersonations-card';
import { TenantInteractionsCard } from './tenant-interactions-card';
import { TenantInvoicingDialog } from './tenant-invoicing-dialog';
import { ConsistencyIssues, ScheduledBanners } from './tenant-lifecycle-banners';
import { TenantNotesCard } from './tenant-notes-card';
import { TenantSummaryCard } from './tenant-summary-card';
import { TenantTimelineCard } from './tenant-timeline-card';
import { TenantUsersDialog } from './tenant-users-dialog';
import { WebIndexingCard } from './web-indexing-card';
import { WhatsappAiCard } from './whatsapp-ai-card';

import { AdminError } from '@/components/admin/admin-error';
import { PlatformEmailLog } from '@/components/admin/platform-email-log';
import { TenantRepCard } from '@/components/admin/sales/tenant-rep-card';
import { SepaMandateHistory } from '@/components/admin/sepa-mandate-history';
import { SupportTicketList } from '@/components/admin/support-ticket-list';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { CHURN_REASONS, churnReasonLabel } from '@/lib/admin/churn';
import {
  useAdminSubscriptionPlans,
  useAdminTenant,
  useAdminTenantUsers,
  useChangePlan,
  useChangePlanPreview,
  useExtendTrial,
  useEndTrial,
  useSetBillingExempt,
  useAdminTenantAccount,
  useAdminTenantSepaMandate,
  useSetBillingMode,
  useSwitchToManualBilling,
  useImpersonateTenant,
  useReactivateTenant,
  useReopenTenant,
  useSuspendTenant,
} from '@/lib/admin/hooks';
import { subscriptionStatusLabel, tenantStatusLabel } from '@/lib/admin/labels';
import { rememberTenant } from '@/lib/admin/recent-tenants';
import { useRequestAnonymize } from '@/lib/admin/tenant-lifecycle-hooks';
import { useAnonymizePreview } from '@/lib/admin/tenant-tools-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { reserveImpersonationTab } from '@/lib/auth/impersonation';

/** Pestañas de la ficha (las que admite `?tab=`). */
const TENANT_TABS = [
  'general',
  'business',
  'timeline',
  'config',
  'access',
  'payments',
  'conversations',
  'followups',
  'tickets',
  'emails',
  'impersonations',
  'exports',
];

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  trial: 'secondary',
  active: 'default',
  suspended: 'destructive',
  cancelled: 'outline',
};

export default function AdminTenantDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  // `?tab=payments` abre directamente esa pestaña (enlaces desde Cobros
  // pendientes); una desconocida abre General y la URL sigue a la pestaña.
  const searchParams = useSearchParams();
  const router = useRouter();
  const requestedTab = searchParams.get('tab');
  const tab = requestedTab && TENANT_TABS.includes(requestedTab) ? requestedTab : 'general';
  const setTab = (next: string) => {
    const qs = new URLSearchParams(searchParams.toString());
    if (next === 'general') qs.delete('tab');
    else qs.set('tab', next);
    const query = qs.toString();
    router.replace(`/admin/tenants/${id}${query ? `?${query}` : ''}`, { scroll: false });
  };
  const tenant = useAdminTenant(id);
  // El rol `support` no edita, suspende ni toca la suscripción (403 en el API);
  // solo puede entrar en la cuenta en solo lectura.
  const canEdit = useIsSuperadmin();
  const [approvalOpen, setApprovalOpen] = useState(false);

  const [dialog, setDialog] = useState<
    | 'suspend'
    | 'reactivate'
    | 'extendTrial'
    | 'endTrial'
    | 'impersonate'
    | 'anonymize'
    | 'reset'
    | 'cancel'
    | null
  >(null);
  const [usersOpen, setUsersOpen] = useState(false);
  const [invoicingOpen, setInvoicingOpen] = useState(false);
  const [facilitiesOpen, setFacilitiesOpen] = useState(false);
  const [customersOpen, setCustomersOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const ask = useConfirm();
  const reopen = useReopenTenant();

  async function reopenAccount() {
    const answer = await ask({
      title: 'Reabrir cuenta',
      description:
        'Vuelve en solo lectura hasta que el negocio elija cómo pagar. Se anula la anonimización programada.',
      confirmLabel: 'Reabrir',
      input: { label: 'Motivo', required: true },
    });
    if (!answer) return;
    try {
      await reopen.mutateAsync({ id, input: { reason: answer.value } });
      toast.success('Cuenta reabierta');
    } catch (err) {
      toast.error(
        (err as { body?: { message?: string } }).body?.message ?? 'No se ha podido reabrir',
      );
    }
  }

  // Para los «recientes» de la búsqueda ⌘K.
  const tenantName = tenant.data?.name;
  useEffect(() => {
    if (tenantName) rememberTenant({ id, name: tenantName });
  }, [id, tenantName]);

  if (tenant.isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!tenant.data) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6">
        <AdminError onRetry={() => void tenant.refetch()} />
      </div>
    );
  }

  const t = tenant.data;

  // Anonimizado: solo lo que queda (historial y pagos), sin acciones.
  if (t.anonymizedAt) return <AnonymizedTenant t={t} />;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">{t.name}</h1>
            <Badge variant={STATUS_VARIANT[t.status] ?? 'secondary'}>
              {tenantStatusLabel(t.status)}
            </Badge>
            {t.billingExempt && (
              <Badge
                variant="outline"
                className="border-violet-300 text-violet-700 dark:border-violet-800 dark:text-violet-300"
              >
                Exento
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">/{t.slug}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Acciones frecuentes: Editar y Email como icono (aria-label + title). */}
          {canEdit && (
            <Button
              variant="outline"
              size="icon"
              aria-label="Editar"
              title="Editar"
              onClick={() => setEditOpen(true)}
            >
              <Pencil className="size-4" />
            </Button>
          )}
          <Button
            variant="outline"
            size="icon"
            aria-label="Enviar email"
            title="Enviar email"
            onClick={() => setEmailOpen(true)}
          >
            <Mail className="size-4" />
          </Button>
          {!canEdit && (
            <>
              <Button variant="outline" onClick={() => setDialog('impersonate')}>
                Entrar en solo lectura
              </Button>
              <Button variant="outline" onClick={() => setApprovalOpen(true)}>
                Pedir aprobación
              </Button>
            </>
          )}
          {canEdit && t.status === 'cancelled' && (
            <Button onClick={() => void reopenAccount()}>Reabrir cuenta</Button>
          )}
          {canEdit && t.status !== 'suspended' && t.status !== 'cancelled' && (
            <Button variant="destructive" onClick={() => setDialog('suspend')}>
              Suspender
            </Button>
          )}
          {canEdit && t.status === 'suspended' && (
            <Button onClick={() => setDialog('reactivate')}>Reactivar</Button>
          )}
          {/* Extender/Finalizar trial se movieron a la card «Suscripción» (acción
              contextual junto al estado del trial). */}
          {/* Acciones poco frecuentes / sensibles bajo un menú (Anonimizar es
              irreversible: mejor que no esté a un clic accidental). */}
          {canEdit && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Más acciones"
                  title="Más acciones"
                >
                  <MoreVertical className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setDialog('impersonate')}>
                  Impersonar
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setTab('exports')}>
                  Exportar datos (Excel)
                </DropdownMenuItem>
                {t.status !== 'cancelled' && !t.cancelScheduledAt && (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => setDialog('cancel')}
                  >
                    Dar de baja
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => setDialog('reset')}
                >
                  Vaciar los datos de prueba
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => setDialog('anonymize')}
                >
                  Anonimizar (RGPD)
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {t.status === 'cancelled' && (
        <p className="rounded-md border bg-muted/40 p-3 text-sm">
          Dado de baja
          {t.canceledAt ? ` el ${new Date(t.canceledAt).toLocaleDateString('es-ES')}` : ''}
          {t.churnReason ? ` · ${churnReasonLabel(t.churnReason)}` : ''}.
        </p>
      )}
      <ScheduledBanners tenant={t} />

      {t.owner && !t.owner.emailVerified && (
        <AccountActivationBanner tenantId={t.id} owner={t.owner} />
      )}

      <TenantSummaryCard tenantId={t.id} />
      <ApprovalRequestsCard tenantId={t.id} />
      <RequestApprovalDialog tenantId={t.id} open={approvalOpen} onOpenChange={setApprovalOpen} />

      <Tabs value={tab} onValueChange={setTab} className="w-full">
        <TabsList className="w-full sm:w-auto">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="business">Negocio</TabsTrigger>
          <TabsTrigger value="timeline">Historial</TabsTrigger>
          <TabsTrigger value="config">Configuración</TabsTrigger>
          <TabsTrigger value="access">Accesos</TabsTrigger>
          <TabsTrigger value="payments">Pagos</TabsTrigger>
          <TabsTrigger value="conversations">Conversaciones</TabsTrigger>
          <TabsTrigger value="followups">Seguimientos</TabsTrigger>
          <TabsTrigger value="tickets">Tickets</TabsTrigger>
          <TabsTrigger value="emails">Correos</TabsTrigger>
          <TabsTrigger value="impersonations">Impersonaciones</TabsTrigger>
          <TabsTrigger value="exports">Exportaciones</TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="mt-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Datos generales</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <Row label="ID" value={t.id} mono />
                <Row label="Email de facturación" value={t.billingEmail ?? '—'} />
                <Row label="País" value={t.country} />
                <Row label="Divisa" value={t.currency} />
                <Row label="Creado" value={new Date(t.createdAt).toLocaleDateString('es-ES')} />
                <Row
                  label="Fin trial"
                  value={t.trialEndsAt ? new Date(t.trialEndsAt).toLocaleDateString('es-ES') : '—'}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Suscripción</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {t.subscription ? (
                  <>
                    <Row
                      label="Plan"
                      value={t.subscription.planName ?? t.subscription.planSlug ?? '—'}
                    />
                    <Row label="Estado" value={subscriptionStatusLabel(t.subscription.status)} />
                    <Row
                      label="Fin periodo"
                      value={
                        // Una cuenta exenta no se cobra nunca → su fin de periodo
                        // es irrelevante (no expira ni entra en dunning).
                        t.billingExempt
                          ? 'Sin vencimiento (exenta)'
                          : t.subscription.currentPeriodEnd
                            ? new Date(t.subscription.currentPeriodEnd).toLocaleDateString('es-ES')
                            : '—'
                      }
                    />
                    <Row
                      label="Stripe sub. ID"
                      value={t.subscription.stripeSubscriptionId ?? '—'}
                      mono
                    />
                    <Row
                      label="Modo de cobro"
                      value={
                        <Badge variant="outline">
                          {BILLING_MODE_LABELS[t.subscription.billingMode] ??
                            t.subscription.billingMode}
                        </Badge>
                      }
                    />
                    {t.subscription.cancelRequestedAt && (
                      <p className="rounded-md border border-yellow-300 bg-yellow-50 px-3 py-2 text-xs text-yellow-900 dark:border-yellow-900/50 dark:bg-yellow-900/10 dark:text-yellow-200">
                        Pidió la baja el{' '}
                        {new Date(t.subscription.cancelRequestedAt).toLocaleDateString('es-ES')}
                        {t.subscription.cancelRequestReason
                          ? `: «${t.subscription.cancelRequestReason}»`
                          : ''}
                        . Se dará de baja al vencer el periodo si no paga antes.
                      </p>
                    )}
                    {canEdit && (
                      <>
                        <ChangePlanControl
                          tenantId={id}
                          currentSlug={t.subscription.planSlug ?? null}
                        />
                        <BillingModeControl
                          tenantId={id}
                          billingMode={t.subscription.billingMode}
                        />
                      </>
                    )}
                  </>
                ) : (
                  <p className="text-muted-foreground">Sin suscripción activa.</p>
                )}
                {/* Acciones de trial: en prueba, o con la prueba vencida sin pagar
                    (en solo lectura), que se puede reabrir. */}
                {canEdit && (t.status === 'trial' || t.subscription?.status === 'expired') && (
                  <div className="flex flex-wrap gap-2 border-t pt-3">
                    {t.status !== 'trial' && (
                      <p className="w-full text-xs text-amber-700 dark:text-amber-300">
                        Sin pagar: el panel del cliente está en solo lectura.
                      </p>
                    )}
                    <Button variant="outline" size="sm" onClick={() => setDialog('extendTrial')}>
                      {t.status === 'trial' ? 'Extender trial' : 'Reabrir la prueba'}
                    </Button>
                    {t.status === 'trial' && (
                      <Button variant="outline" size="sm" onClick={() => setDialog('endTrial')}>
                        Finalizar prueba
                      </Button>
                    )}
                  </div>
                )}
                {!t.billingExempt && t.billingMissing.length > 0 && (
                  <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                    Sus facturas de suscripción saldrán incompletas: falta{' '}
                    {t.billingMissing.join(', ')}. Complétalo en «Editar» o pídeselo al tenant
                    (Ajustes → Suscripción).
                  </p>
                )}
                {/* Exención de facturación (cuenta interna): fuera de las métricas. */}
                {canEdit && (
                  <BillingExemptControl
                    tenantId={id}
                    exempt={t.billingExempt}
                    onStripe={!!t.subscription?.stripeSubscriptionId}
                  />
                )}
                <ConsistencyIssues tenantId={id} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Uso</CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                <Stat
                  label="Usuarios activos"
                  value={t.userCount}
                  onClick={() => setUsersOpen(true)}
                />
                <Stat
                  label="Locales"
                  value={t.facilityCount}
                  onClick={() => setFacilitiesOpen(true)}
                />
                <Stat
                  label="Inquilinos"
                  value={t.customerCount}
                  onClick={() => setCustomersOpen(true)}
                />
                <Stat
                  label="Contratos vigentes"
                  value={t.contractCount}
                  onClick={() => setInvoicingOpen(true)}
                />
              </CardContent>
            </Card>

            <TenantHealthCard tenantId={id} />
            <WebIndexingCard tenantId={id} />
            <OnboardingCard tenantId={id} />
            <FeatureOverridesCard tenantId={id} />
            <AiUsageCard tenantId={id} />
            <WhatsappAiCard tenantId={id} />
            <TenantNotesCard tenantId={id} />
            <TenantRepCard tenantId={id} />
          </div>
        </TabsContent>

        <TabsContent value="business" className="mt-4">
          <TenantBusinessCard tenantId={id} />
        </TabsContent>

        <TabsContent value="timeline" className="mt-4">
          <TenantTimelineCard tenantId={id} />
        </TabsContent>

        <TabsContent value="access" className="mt-4">
          <GatewaysCard tenantId={t.id} />
        </TabsContent>

        <TabsContent value="payments" className="mt-4 space-y-4">
          <TenantAccountCard tenantId={id} />
          <div className="flex justify-end">
            <Button variant="outline" size="sm" asChild>
              <Link href={`/admin/quote?tenantId=${id}`}>Simular cuota y proponer</Link>
            </Button>
          </div>
          <TenantAddonsCard tenantId={id} tenantName={t.name} />
          <SaasPaymentsCard tenantId={id} />
          <PlatformInvoicesCard tenantId={id} />
        </TabsContent>

        <TabsContent value="conversations" className="mt-4">
          <TenantInteractionsCard tenantId={id} />
        </TabsContent>

        <TabsContent value="config" className="mt-4">
          <TenantConfigCard tenantId={id} />
        </TabsContent>

        <TabsContent value="followups" className="mt-4">
          <TenantFollowupsCard tenantId={id} />
        </TabsContent>

        <TabsContent value="emails" className="mt-4">
          <PlatformEmailLog tenantId={id} />
        </TabsContent>
        <TabsContent value="impersonations" className="mt-4">
          <TenantImpersonationsCard tenantId={id} />
        </TabsContent>
        <TabsContent value="exports" className="mt-4">
          <TenantExportsCard tenantId={id} />
        </TabsContent>
        <TabsContent value="tickets" className="mt-4">
          <SupportTicketList
            filters={{ tenantId: id }}
            showTenant={false}
            emptyText="Sin tickets con este tenant."
          />
        </TabsContent>
      </Tabs>

      <TenantUsersDialog open={usersOpen} tenantId={t.id} onClose={() => setUsersOpen(false)} />
      <TenantInvoicingDialog
        open={invoicingOpen}
        tenantId={t.id}
        onClose={() => setInvoicingOpen(false)}
      />
      <TenantFacilitiesDialog
        open={facilitiesOpen}
        tenantId={t.id}
        onClose={() => setFacilitiesOpen(false)}
      />
      <TenantCustomersDialog
        open={customersOpen}
        tenantId={t.id}
        onClose={() => setCustomersOpen(false)}
      />
      <TenantEditDialog tenant={t} open={editOpen} onClose={() => setEditOpen(false)} />
      <TenantEmailDialog tenantId={t.id} open={emailOpen} onClose={() => setEmailOpen(false)} />

      <SuspendDialog
        open={dialog === 'suspend'}
        tenantId={t.id}
        autoCharge={
          !t.billingExempt &&
          ['stripe', 'sepa', 'redsys'].includes(t.subscription?.billingMode ?? 'manual')
            ? (BILLING_MODE_LABELS[t.subscription?.billingMode ?? ''] ??
              t.subscription?.billingMode ??
              null)
            : null
        }
        onClose={() => setDialog(null)}
      />
      <ReactivateDialog
        open={dialog === 'reactivate'}
        tenantId={t.id}
        pastDue={t.subscription?.status === 'past_due' && !t.billingExempt}
        onStripe={t.subscription?.billingMode === 'stripe' && !!t.subscription.stripeSubscriptionId}
        onClose={() => setDialog(null)}
      />
      <ExtendTrialDialog
        open={dialog === 'extendTrial'}
        tenantId={t.id}
        onClose={() => setDialog(null)}
      />
      <EndTrialDialog
        open={dialog === 'endTrial'}
        tenantId={t.id}
        onClose={() => setDialog(null)}
      />
      <ImpersonateDialog
        open={dialog === 'impersonate'}
        tenantId={t.id}
        cancelled={t.status === 'cancelled'}
        onClose={() => setDialog(null)}
      />
      <ResetDataDialog
        open={dialog === 'reset'}
        tenantId={t.id}
        tenantSlug={t.slug}
        onClose={() => setDialog(null)}
      />
      <AnonymizeDialog
        open={dialog === 'anonymize'}
        tenantId={t.id}
        tenantSlug={t.slug}
        cancelled={t.status === 'cancelled' || !!t.cancelScheduledAt}
        onClose={() => setDialog(null)}
      />
      <CancelTenantDialog
        open={dialog === 'cancel'}
        tenantId={t.id}
        periodEnd={t.subscription?.currentPeriodEnd ?? null}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className={mono ? 'font-mono text-xs' : ''}>{value}</span>
    </div>
  );
}

function Stat({ label, value, onClick }: { label: string; value: number; onClick?: () => void }) {
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="group rounded-md text-left transition-colors hover:bg-muted/60 -mx-1 px-1 focus:outline-none focus:ring-2 focus:ring-ring"
      >
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="text-xl font-semibold text-primary group-hover:underline">{value}</div>
      </button>
    );
  }
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
    </div>
  );
}

// ============================================================================
// Dialogs
// ============================================================================

function SuspendDialog({
  open,
  tenantId,
  autoCharge,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  /** Cómo se le cobra la cuota si es automático (Stripe, SEPA, Redsys); null si no. */
  autoCharge: string | null;
  onClose: () => void;
}) {
  const suspend = useSuspendTenant();
  const form = useForm<SuspendTenantInput>({
    resolver: zodResolver(SuspendTenantSchema),
    defaultValues: { reason: '' },
  });

  async function onSubmit(values: SuspendTenantInput) {
    try {
      await suspend.mutateAsync({ id: tenantId, input: values });
      toast.success('Tenant suspendido.');
      form.reset();
      onClose();
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Suspender tenant</DialogTitle>
          <DialogDescription>
            Su equipo solo podrá consultar y pagar la suscripción, sin crear ni cambiar nada. Los
            cobros automáticos y los correos a sus inquilinos se retienen; el acceso de los
            inquilinos al local no se corta. Si el motivo es otro que el impago, un pago de la cuota
            no lo reactiva: lo reactivas tú.
          </DialogDescription>
        </DialogHeader>
        {autoCharge && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            Su cuota se cobra sola ({autoCharge}): suspenderlo no la para y se le seguirá cobrando.
            Si deja de ser cliente, pásalo antes a pago manual.
          </p>
        )}
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FormField
              control={form.control}
              name="churnReason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Motivo de baja (churn)</FormLabel>
                  <Select value={field.value ?? ''} onValueChange={field.onChange}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Selecciona un motivo (opcional)" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {CHURN_REASONS.map((r) => (
                        <SelectItem key={r.value} value={r.value}>
                          {r.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="reason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Nota</FormLabel>
                  <FormControl>
                    <Textarea {...field} rows={3} placeholder="Detalle interno de la baja..." />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancelar
              </Button>
              <Button type="submit" variant="destructive" disabled={form.formState.isSubmitting}>
                Suspender
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function ReactivateDialog({
  open,
  tenantId,
  pastDue,
  onStripe,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  /** La suscripción sigue con un pago pendiente. */
  pastDue: boolean;
  onStripe: boolean;
  onClose: () => void;
}) {
  const reactivate = useReactivateTenant();
  const [forgive, setForgive] = useState(false);
  const form = useForm<AdminTenantActionInput>({
    resolver: zodResolver(AdminTenantActionSchema),
    defaultValues: { reason: '' },
  });

  async function onSubmit(values: AdminTenantActionInput) {
    try {
      await reactivate.mutateAsync({
        id: tenantId,
        input: { ...values, ...(forgive ? { forgivePeriod: true } : {}) },
      });
      toast.success(forgive ? 'Tenant reactivado y deuda perdonada.' : 'Tenant reactivado.');
      setForgive(false);
      form.reset();
      onClose();
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reactivar tenant</DialogTitle>
          <DialogDescription>Su equipo vuelve a poder trabajar con normalidad.</DialogDescription>
        </DialogHeader>
        {pastDue && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            Su suscripción sigue con un pago pendiente y verá el aviso de pago. Registra el pago en
            la pestaña «Pagos»: si no, el escalado de impagos no vuelve a actuar hasta el siguiente
            periodo.
          </p>
        )}
        {pastDue && !onStripe && (
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              checked={forgive}
              onCheckedChange={(v) => setForgive(v === true)}
              className="mt-0.5"
            />
            <span>
              Perdonar lo que debe
              <span className="block text-xs text-muted-foreground">
                No se le reclama ninguna de las cuotas vencidas: su suscripción queda al día y el
                próximo cobro es un mes después del vencimiento (o dentro de 30 días, si esa fecha
                ya ha pasado).
              </span>
            </span>
          </label>
        )}
        {forgive && (
          <SubscriptionPreviewBox tenantId={tenantId} query={open ? { action: 'forgive' } : null} />
        )}
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FormField
              control={form.control}
              name="reason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Motivo</FormLabel>
                  <FormControl>
                    <Textarea {...field} rows={3} placeholder="Pago recibido, malentendido, ..." />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancelar
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                Reactivar
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function EndTrialDialog({
  open,
  tenantId,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  onClose: () => void;
}) {
  const endTrial = useEndTrial();
  const form = useForm<AdminTenantActionInput>({
    resolver: zodResolver(AdminTenantActionSchema),
    defaultValues: { reason: '' },
  });

  async function onSubmit(values: AdminTenantActionInput) {
    try {
      await endTrial.mutateAsync({ id: tenantId, input: values });
      toast.success('Prueba finalizada. La cuenta queda en solo lectura hasta que pague.');
      form.reset();
      onClose();
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Finalizar periodo de prueba</DialogTitle>
          <DialogDescription>
            Sin pago, la cuenta conserva su plan pero queda en <strong>solo lectura</strong> hasta
            que pague (sus inquilinos y su web siguen funcionando). Si el cliente va a pagar,
            registra antes el pago (eso lo activa en su plan). La prueba también se cierra sola al
            pagar.
          </DialogDescription>
        </DialogHeader>
        <SubscriptionPreviewBox tenantId={tenantId} query={open ? { action: 'end_trial' } : null} />
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FormField
              control={form.control}
              name="reason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Motivo</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      rows={3}
                      placeholder="Cliente que paga por transferencia…"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancelar
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                Finalizar prueba
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function ExtendTrialDialog({
  open,
  tenantId,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  onClose: () => void;
}) {
  const extend = useExtendTrial();
  const form = useForm<ExtendTrialInput>({
    resolver: zodResolver(ExtendTrialSchema),
    defaultValues: { days: 7, reason: '' },
  });
  const days = Number(form.watch('days')) || 0;

  async function onSubmit(values: ExtendTrialInput) {
    try {
      await extend.mutateAsync({ id: tenantId, input: values });
      toast.success(`Trial extendido ${values.days} días.`);
      form.reset({ days: 7, reason: '' });
      onClose();
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Extender trial</DialogTitle>
          <DialogDescription>Suma días al periodo de prueba actual.</DialogDescription>
        </DialogHeader>
        <SubscriptionPreviewBox
          tenantId={tenantId}
          query={open && days >= 1 && days <= 365 ? { action: 'extend_trial', days } : null}
        />
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FormField
              control={form.control}
              name="days"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Días</FormLabel>
                  <FormControl>
                    <Input
                      type="number"
                      min={1}
                      max={365}
                      value={field.value}
                      onChange={(e) => field.onChange(Number(e.target.value))}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="reason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Motivo</FormLabel>
                  <FormControl>
                    <Textarea {...field} rows={3} placeholder="Petición del cliente, ..." />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancelar
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                Extender
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function ImpersonateDialog({
  open,
  tenantId,
  cancelled,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  /** Dado de baja: solo se puede mirar. */
  cancelled: boolean;
  onClose: () => void;
}) {
  const impersonate = useImpersonateTenant();
  // Con el rol soporte solo se entra en solo lectura.
  const isSuperadmin = useIsSuperadmin();
  const onlyRead = cancelled || !isSuperadmin;
  const users = useAdminTenantUsers(tenantId, open);
  const [asUser, setAsUser] = useState<string>('owner');
  // El navegador bloquea las ventanas que no se abren al pulsar: si no se pudo
  // abrir, se enseña un enlace para abrirla a mano.
  const [manualUrl, setManualUrl] = useState<string | null>(null);
  const form = useForm<ImpersonateInput>({
    resolver: zodResolver(ImpersonateSchema),
    defaultValues: { reason: '', readOnly: true },
  });

  const readOnly = form.watch('readOnly');

  async function onSubmit(values: ImpersonateInput) {
    // La pestaña se abre ya (con el clic); la petición la navega después.
    const tab = reserveImpersonationTab();
    try {
      const session = await impersonate.mutateAsync({
        id: tenantId,
        input: {
          ...values,
          ...(onlyRead ? { readOnly: true } : {}),
          ...(asUser !== 'owner' ? { userId: asUser } : {}),
        },
      });
      const url = tab.open(session);
      if (url) {
        setManualUrl(url);
        return;
      }
      toast.success(`Abierto ${session.tenantName} en una pestaña nueva.`);
      form.reset();
      onClose();
    } catch (err) {
      tab.cancel();
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error de red.');
    }
  }

  function close() {
    setManualUrl(null);
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Impersonar tenant</DialogTitle>
          <DialogDescription>
            Abre el panel del tenant en una pestaña nueva durante un tiempo limitado, con tu nombre
            en el registro de auditoría. Úsalo solo para soporte.
          </DialogDescription>
        </DialogHeader>
        {manualUrl ? (
          <div className="space-y-3 text-sm">
            <p>El navegador no ha dejado abrir la pestaña. Ábrela tú:</p>
            <Button asChild>
              <a href={manualUrl} target="_blank" rel="noopener noreferrer" onClick={close}>
                Abrir el panel
              </a>
            </Button>
          </div>
        ) : (
          <Form {...form}>
            <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
              <div className="space-y-1">
                <Label>Entrar como</Label>
                <Select value={asUser} onValueChange={setAsUser}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="owner">El propietario</SelectItem>
                    {(users.data ?? [])
                      .filter((u) => u.isActive && u.role !== 'owner')
                      .map((u) => (
                        <SelectItem key={u.id} value={u.id}>
                          {u.fullName} ({u.tenantRoleName ?? u.role})
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Con un usuario, ves exactamente lo que ve él: sus permisos y sus locales.
                </p>
              </div>
              <FormField
                control={form.control}
                name="readOnly"
                render={({ field }) => (
                  <FormItem className="flex items-start gap-2 space-y-0">
                    <FormControl>
                      <Checkbox
                        checked={onlyRead || field.value}
                        disabled={onlyRead}
                        onCheckedChange={(v) => field.onChange(v === true)}
                      />
                    </FormControl>
                    <div className="space-y-0.5">
                      <FormLabel className="font-normal">Solo lectura</FormLabel>
                      <p className="text-xs text-muted-foreground">
                        {cancelled
                          ? 'El negocio está dado de baja: solo se puede mirar.'
                          : !isSuperadmin
                            ? 'Con el rol soporte solo se puede mirar: no verás códigos de acceso ni podrás cambiar nada.'
                            : 'Ves lo mismo que el propietario pero no puedes cambiar nada. Desmárcalo solo si necesitas hacer un cambio por él; aun así no podrás ver códigos de acceso, crear accesos ni claves, abrir puertas, mandar enlaces de firma o de pago, invitar usuarios, crear claves de API o webhooks, ni pagar o contratar en su nombre.'}
                      </p>
                    </div>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="reason"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Motivo (nota interna)</FormLabel>
                    <FormControl>
                      <Textarea {...field} rows={3} placeholder="Investigación incidencia #1234" />
                    </FormControl>
                    <p className="text-xs text-muted-foreground">
                      Solo lo ve el equipo de TrasterOS: no se envía al negocio.
                    </p>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {!onlyRead && !readOnly && (
                <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                  Al entrar con cambios, sus propietarios reciben un correo y un aviso en el panel:
                  que el soporte de TrasterOS ha entrado con permiso para hacer cambios, como quién
                  y hasta cuándo. El motivo no va en el mensaje.
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={close}>
                  Cancelar
                </Button>
                <Button type="submit" disabled={form.formState.isSubmitting}>
                  Iniciar impersonación
                </Button>
              </DialogFooter>
            </form>
          </Form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function AnonymizeDialog({
  open,
  tenantId,
  tenantSlug,
  cancelled,
  onClose,
}: {
  open: boolean;
  tenantId: string;
  tenantSlug: string;
  /** Ya está dado de baja (o lo tiene programado): no se le cobra. */
  cancelled: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const anonymize = useRequestAnonymize(tenantId);
  const preview = useAnonymizePreview(tenantId, open);
  const [step, setStep] = useState(1);
  const [churn, setChurn] = useState('');
  const [force, setForce] = useState(false);
  const [reason, setReason] = useState('');
  const [graceDays, setGraceDays] = useState(30);
  const [confirmSlug, setConfirmSlug] = useState('');
  const slugMatches = confirmSlug.trim() === tenantSlug;
  const recentExportAt = preview.data?.recentExportAt ?? null;
  const blocked = preview.data?.blocked ?? null;
  const exportOk = !!recentExportAt || force;

  function close() {
    setStep(1);
    setChurn('');
    setForce(false);
    setReason('');
    setGraceDays(30);
    setConfirmSlug('');
    onClose();
  }

  async function submit() {
    if (!slugMatches || !exportOk || blocked || reason.trim().length < 3) return;
    try {
      const result = await anonymize.mutateAsync({
        reason: reason.trim(),
        confirmSlug: confirmSlug.trim(),
        ...(recentExportAt ? {} : { force: true }),
        graceDays,
        ...(churn ? { churnReason: churn as 'other' } : {}),
      });
      if (result.scheduledFor) {
        toast.success(
          `Programada para el ${new Date(result.scheduledFor).toLocaleDateString('es-ES')}. Se ha avisado al propietario.`,
        );
        close();
      } else {
        toast.success(
          `Tenant anonimizado: ${result.anonymizedCustomers} inquilino(s) y ${result.anonymizedUsers} usuario(s).`,
        );
        close();
        router.push('/admin/tenants');
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error de red.');
    }
  }

  const STEPS = ['Cortar cobros', 'Exportar', 'Qué se borra', 'Confirmar'];
  const canNext =
    step === 1
      ? !!preview.data && !blocked && (cancelled || !!churn)
      : step === 2
        ? exportOk
        : step === 3
          ? !!preview.data
          : true;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Anonimizar tenant (RGPD)</DialogTitle>
          <DialogDescription>
            Paso {step} de 4: {STEPS[step - 1]}
          </DialogDescription>
        </DialogHeader>
        <ol className="flex gap-1 text-xs">
          {STEPS.map((label, i) => (
            <li
              key={label}
              className={`flex-1 rounded px-1.5 py-1 text-center ${
                i + 1 === step
                  ? 'bg-primary text-primary-foreground'
                  : i + 1 < step
                    ? 'bg-muted'
                    : 'border'
              }`}
            >
              {label}
            </li>
          ))}
        </ol>

        {step === 1 && (
          <div className="space-y-2 text-sm">
            {preview.isError && (
              <AdminError
                message="No se pudo comprobar este tenant."
                onRetry={() => void preview.refetch()}
              />
            )}
            {blocked ? (
              <p className="rounded-md border border-destructive/40 p-2 text-destructive">
                {blocked.message}
              </p>
            ) : cancelled ? (
              <p>Ya está dado de baja (o lo tiene programado): no se le cobra nada más.</p>
            ) : (
              <>
                <p>
                  Primero deja de ser cliente: al confirmar se le da de baja hoy y se cortan todos
                  los cobros (Stripe, remesa SEPA, tarjeta guardada y extras).
                </p>
                <Label>Motivo de baja</Label>
                <Select value={churn} onValueChange={setChurn}>
                  <SelectTrigger>
                    <SelectValue placeholder="Elige un motivo" />
                  </SelectTrigger>
                  <SelectContent>
                    {CHURN_REASONS.map((r) => (
                      <SelectItem key={r.value} value={r.value}>
                        {r.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-2 text-sm">
            <p>Si el cliente quiere sus datos, expórtalos ahora (después ya no se puede).</p>
            <ExportNowButton tenantId={tenantId} onDone={() => void preview.refetch()} />
            {recentExportAt ? (
              <p>Exportados el {new Date(recentExportAt).toLocaleDateString('es-ES')}.</p>
            ) : (
              <label className="flex items-start gap-2">
                <Checkbox
                  checked={force}
                  onCheckedChange={(v) => setForce(v === true)}
                  className="mt-0.5"
                />
                <span>
                  No hay una exportación reciente: anonimizar sin ella (el cliente no quiere sus
                  datos)
                </span>
              </label>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-2 text-sm">
            {preview.isLoading && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Revisando lo que se va a borrar…
              </p>
            )}
            {preview.isError && (
              <AdminError
                message="No se pudo revisar lo que se va a borrar."
                onRetry={() => void preview.refetch()}
              />
            )}
            {preview.data && (
              <>
                <p>
                  <strong>Se borra:</strong> los datos de {preview.data.customers} inquilino(s) y{' '}
                  {preview.data.users} usuario(s), sus documentos, mensajes, accesos, métodos de
                  pago, sesiones y lo escrito en tareas, incidencias y notas.
                </p>
                <p>
                  <strong>Se conserva:</strong> {preview.data.invoicesKept} factura(s) y los
                  contratos firmados (obligación fiscal), y el registro de auditoría.
                </p>
                {preview.data.warnings.map((w) => (
                  <p
                    key={w.code}
                    className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
                  >
                    {w.message}
                  </p>
                ))}
              </>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3 text-sm">
            <div className="space-y-1">
              <Label htmlFor="anon-days">Días de gracia (0 = ahora)</Label>
              <Input
                id="anon-days"
                type="number"
                min={0}
                max={90}
                value={graceDays}
                onChange={(e) =>
                  setGraceDays(Math.min(90, Math.max(0, Number(e.target.value) || 0)))
                }
              />
              <p className="text-xs text-muted-foreground">
                {graceDays > 0
                  ? `Se borra el ${new Date(Date.now() + graceDays * 86_400_000).toLocaleDateString('es-ES')}; se avisa al propietario y lo puedes cancelar hasta entonces.`
                  : 'Se borra ahora mismo: es irreversible.'}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="anon-reason">Motivo</Label>
              <Textarea
                id="anon-reason"
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Solicitud de baja y derecho al olvido del cliente"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-slug">
                Escribe <span className="font-mono text-xs">{tenantSlug}</span> para confirmar
              </Label>
              <Input
                id="confirm-slug"
                value={confirmSlug}
                onChange={(e) => setConfirmSlug(e.target.value)}
                autoComplete="off"
                placeholder={tenantSlug}
              />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={step === 1 ? close : () => setStep(step - 1)}
          >
            {step === 1 ? 'Cancelar' : 'Atrás'}
          </Button>
          {step < 4 ? (
            <Button disabled={!canNext} onClick={() => setStep(step + 1)}>
              Siguiente
            </Button>
          ) : (
            <Button
              variant="destructive"
              disabled={!slugMatches || reason.trim().length < 3 || anonymize.isPending}
              onClick={() => void submit()}
            >
              {graceDays > 0 ? 'Programar la anonimización' : 'Anonimizar definitivamente'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Ficha de un tenant anonimizado: lo que queda (historial y pagos), sin acciones. */
function AnonymizedTenant({ t }: { t: AdminTenantDto }) {
  const [tab, setTab] = useState('timeline');
  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">{t.name}</h1>
          <Badge variant="outline">Anonimizado</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          /{t.slug} · anonimizado el {new Date(t.anonymizedAt!).toLocaleDateString('es-ES')}
          {t.churnReason ? ` · baja: ${churnReasonLabel(t.churnReason)}` : ''}
        </p>
      </div>
      <p className="rounded-md border bg-muted/40 p-3 text-sm">
        Sus datos personales se borraron (RGPD). Quedan su historial y los pagos y facturas de la
        suscripción, que se conservan por obligación fiscal.
      </p>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="timeline">Historial</TabsTrigger>
          <TabsTrigger value="payments">Pagos</TabsTrigger>
        </TabsList>
        <TabsContent value="timeline" className="mt-4">
          <TenantTimelineCard tenantId={t.id} />
        </TabsContent>
        <TabsContent value="payments" className="mt-4 space-y-4">
          <SaasPaymentsCard tenantId={t.id} readOnly />
          <PlatformInvoicesCard tenantId={t.id} />
          {/* La prueba del mandato SEPA se conserva 14 meses por si reclama un adeudo. */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Mandatos SEPA</CardTitle>
            </CardHeader>
            <CardContent>
              <SepaMandateHistory tenantId={t.id} showEmpty />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

const BILLING_MODE_LABELS: Record<string, string> = {
  stripe: 'Stripe',
  manual: 'Manual',
  sepa: 'SEPA (BBVA)',
  redsys: 'Tarjeta guardada (Redsys)',
};

/**
 * Modo de cobro de la suscripción + estado del mandato SEPA + los dos
 * destinos posibles ('manual'/'sepa'; a 'stripe' solo se llega vía Checkout
 * del propio tenant, nunca desde aquí). Sustituye al antiguo
 * `SwitchToManualControl` (ahora generalizado: «pasar a manual» funciona
 * igual viniendo de Stripe o de SEPA).
 */
function BillingModeControl({ tenantId, billingMode }: { tenantId: string; billingMode: string }) {
  const mandate = useAdminTenantSepaMandate(tenantId);
  const account = useAdminTenantAccount(tenantId);
  const sepaInProgress = account.data?.sepaInProgress ?? false;
  const fromLabel = BILLING_MODE_LABELS[billingMode] ?? billingMode;
  const switchToManual = useSwitchToManualBilling();
  const setSepa = useSetBillingMode();
  const [confirmMode, setConfirmMode] = useState<'manual' | 'sepa' | null>(null);
  const hasMandate = mandate.data !== null && mandate.data !== undefined;
  const activeMandate = hasMandate && mandate.data!.status === 'active';

  async function confirm() {
    if (!confirmMode) return;
    try {
      if (confirmMode === 'manual') {
        await switchToManual.mutateAsync(tenantId);
      } else {
        await setSepa.mutateAsync({ id: tenantId, mode: 'sepa' });
      }
      toast.success(
        confirmMode === 'manual'
          ? 'Suscripción pasada a pago manual.'
          : 'Suscripción pasada a SEPA.',
      );
      setConfirmMode(null);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }
  const pending = switchToManual.isPending || setSepa.isPending;

  return (
    <div className="space-y-2 border-t pt-3">
      <Row
        label="Mandato SEPA"
        value={
          mandate.isLoading
            ? '…'
            : mandate.isError
              ? 'No se pudo cargar'
              : hasMandate
                ? `····${mandate.data!.ibanLast4} (${mandate.data!.status === 'active' ? 'vigente' : 'caducado'}${
                    mandate.data!.signatureStatus === 'signed'
                      ? `, titular ${mandate.data!.signedByName ?? '—'}`
                      : mandate.data!.signatureStatus === 'external'
                        ? ', firmado antes de la firma en la app'
                        : ''
                  })`
                : 'Sin mandato vigente'
        }
      />
      <SepaMandateHistory tenantId={tenantId} />
      <div className="flex flex-wrap gap-2">
        {billingMode !== 'manual' && (
          <Button variant="secondary" size="sm" onClick={() => setConfirmMode('manual')}>
            Pasar a manual
          </Button>
        )}
        {billingMode !== 'sepa' && (
          <Button
            variant="secondary"
            size="sm"
            disabled={!activeMandate}
            title={
              activeMandate
                ? undefined
                : 'El tenant necesita un mandato SEPA activo (Ajustes → Suscripción)'
            }
            onClick={() => setConfirmMode('sepa')}
          >
            Pasar a SEPA
          </Button>
        )}
      </div>
      <Dialog open={confirmMode !== null} onOpenChange={(o) => !o && setConfirmMode(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirmMode === 'manual' ? 'Pasar a pago manual' : 'Pasar a cobro por SEPA'}
            </DialogTitle>
            <DialogDescription>
              {confirmMode === 'manual'
                ? `Deja de cobrarse por ${fromLabel}${billingMode === 'stripe' ? ' (se cancela la suscripción en Stripe)' : ''} y las próximas cuotas se registran a mano. Conserva el periodo ya pagado; si está en prueba o en solo lectura sigue igual, y si debe cuotas las sigue debiendo.`
                : `Deja de cobrarse por ${fromLabel}${billingMode === 'stripe' ? ' (se cancela la suscripción en Stripe)' : ''} y las próximas cuotas se domiciliarán por SEPA con el mandato ya autorizado.`}
            </DialogDescription>
          </DialogHeader>
          <SubscriptionPreviewBox
            tenantId={tenantId}
            query={confirmMode ? { action: 'billing_mode', mode: confirmMode } : null}
          />
          {sepaInProgress && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              Hay un adeudo SEPA de su cuota en una remesa sin confirmar: al cambiar la forma de
              cobro se quita de ella y se genera otro fichero. Si ya lo subiste al banco, anula allí
              ese adeudo.
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmMode(null)}>
              Cancelar
            </Button>
            <Button onClick={confirm} disabled={pending}>
              {pending ? 'Procesando…' : 'Confirmar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BillingExemptControl({
  tenantId,
  exempt,
  onStripe,
}: {
  tenantId: string;
  exempt: boolean;
  onStripe: boolean;
}) {
  const setExempt = useSetBillingExempt();
  const [confirming, setConfirming] = useState(false);
  async function toggle() {
    try {
      await setExempt.mutateAsync({ id: tenantId, exempt: !exempt });
      toast.success(
        exempt ? 'Exención retirada.' : 'Cuenta marcada como exenta (fuera de las métricas).',
      );
      setConfirming(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }
  return (
    <div className="border-t pt-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">Exenta de facturación</p>
          <p className="text-xs text-muted-foreground">
            Cuenta interna/demo/partner: opera con su plan sin pagar y no cuenta en el MRR,
            ingresos, churn ni trials.
          </p>
        </div>
        <Button
          variant={exempt ? 'outline' : 'secondary'}
          size="sm"
          onClick={() => setConfirming(true)}
          disabled={setExempt.isPending}
        >
          {exempt ? 'Quitar exención' : 'Marcar exenta'}
        </Button>
      </div>
      <Dialog open={confirming} onOpenChange={(o) => !o && setConfirming(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{exempt ? 'Quitar la exención' : 'Marcar como exenta'}</DialogTitle>
            <DialogDescription>
              {exempt
                ? 'Vuelve a pagar: el periodo empieza hoy y vuelve a contar en las métricas.'
                : 'Opera con su plan sin pagar y sale de las métricas de negocio.'}
            </DialogDescription>
          </DialogHeader>
          <SubscriptionPreviewBox
            tenantId={tenantId}
            query={confirming ? { action: exempt ? 'unexempt' : 'exempt' } : null}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancelar
            </Button>
            <Button onClick={() => void toggle()} disabled={setExempt.isPending}>
              Confirmar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {exempt && onStripe && (
        <p className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Sigue suscrita en Stripe, que le seguirá cobrando. Usa «Pasar a pago manual» para cancelar
          la suscripción de Stripe.
        </p>
      )}
    </div>
  );
}

function ChangePlanControl({
  tenantId,
  currentSlug,
}: {
  tenantId: string;
  currentSlug: string | null;
}) {
  const plans = useAdminSubscriptionPlans({ assignable: true });
  const change = useChangePlan();
  const [slug, setSlug] = useState(currentSlug ?? '');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  // Si su plan actual no se puede asignar (gratuito o desactivado), el
  // desplegable no lo tiene: arranca sin plan elegido en vez de enseñar el
  // primero como si fuera el suyo.
  const assignable = (plans.data ?? []).some((p) => p.slug === currentSlug);
  const selected = assignable || slug !== currentSlug ? slug : '';
  const changing = Boolean(selected) && selected !== currentSlug;
  const preview = useChangePlanPreview(tenantId, selected, changing);
  const eurFmt = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

  function ask() {
    if (!changing) {
      toast.error('Elige un plan distinto al actual.');
      return;
    }
    if (reason.trim().length < 3) {
      toast.error('Indica un motivo.');
      return;
    }
    setConfirming(true);
  }

  async function submit() {
    try {
      await change.mutateAsync({
        id: tenantId,
        input: { planSlug: selected, reason: reason.trim() },
      });
      toast.success('Plan cambiado.');
      setReason('');
      setConfirming(false);
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('No se pudo cambiar el plan.');
    }
  }

  return (
    <div className="space-y-2 border-t pt-3">
      <Label className="text-xs text-muted-foreground">Cambiar plan</Label>
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={selected}
          onChange={(e) => setSlug(e.target.value)}
          className="h-9 rounded-md border bg-background px-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {!assignable && (
            <option value="" disabled>
              Elige un plan
            </option>
          )}
          {(plans.data ?? []).map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name} ({p.slug})
            </option>
          ))}
        </select>
        <Input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Motivo"
          className="h-9 w-40"
        />
        <Button size="sm" onClick={ask} disabled={change.isPending}>
          Cambiar
        </Button>
      </div>
      <Dialog open={confirming} onOpenChange={(o) => !o && setConfirming(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cambiar de plan</DialogTitle>
            <DialogDescription>
              {preview.data
                ? `${preview.data.currentPlanName} → ${preview.data.newPlanName}: ${eurFmt(preview.data.newPriceMonthly)}/${preview.data.newCycle === 'yearly' ? 'año' : 'mes'}.`
                : 'Se cambia su plan.'}
            </DialogDescription>
          </DialogHeader>
          <SubscriptionPreviewBox
            tenantId={tenantId}
            query={confirming ? { action: 'change_plan', planSlug: selected } : null}
          />
          <div className="space-y-2 text-sm">
            {preview.data?.inTrial && (
              <p>Está en prueba: cambiar de plan termina la prueba y empieza a pagar.</p>
            )}
            {preview.data?.chargedByStripe && (
              <p>Paga por Stripe: Stripe prorratea la diferencia en su próxima factura.</p>
            )}
            {preview.data?.cycle === 'yearly' && preview.data.newCycle === 'monthly' && (
              <p className="text-amber-700 dark:text-amber-300">
                Paga por años y el plan nuevo no tiene precio anual: pasará a pagar por meses.
              </p>
            )}
            {(preview.data?.owedPeriods ?? 0) > 0 && (
              <p className="text-amber-700 dark:text-amber-300">
                Debe {preview.data!.owedPeriods}{' '}
                {preview.data!.owedPeriods === 1 ? 'cuota' : 'cuotas'}: se le reclamarán al precio
                del plan nuevo.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancelar
            </Button>
            <Button onClick={() => void submit()} disabled={change.isPending}>
              {change.isPending ? 'Cambiando…' : 'Cambiar de plan'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Preview del impacto del cambio de plan */}
      {changing && preview.data && (
        <div className="space-y-1.5 rounded-md border p-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">
              {preview.data.currentPlanName} → {preview.data.newPlanName}
            </span>
            <span
              className={
                preview.data.priceDelta > 0
                  ? 'font-medium text-emerald-600 dark:text-emerald-400'
                  : preview.data.priceDelta < 0
                    ? 'font-medium text-amber-600 dark:text-amber-400'
                    : 'text-muted-foreground'
              }
            >
              {preview.data.priceDelta >= 0 ? '+' : ''}
              {eurFmt(preview.data.priceDelta)}/{preview.data.newCycle === 'yearly' ? 'año' : 'mes'}
            </span>
          </div>
          {!preview.data.newPlanActive && (
            <p className="text-red-600 dark:text-red-400">⚠ El plan destino está desactivado.</p>
          )}
          {preview.data.stripePriceMissing ? (
            <p className="text-red-600 dark:text-red-400">
              ⚠ Paga por Stripe y el plan nuevo no tiene precio en Stripe: configúralo en Planes
              antes de cambiarlo.
            </p>
          ) : preview.data.chargedByStripe ? (
            <p className="text-muted-foreground">
              Paga por Stripe: el cambio se aplica también allí y Stripe cobra o abona la diferencia
              en su próxima factura.
            </p>
          ) : null}
          {preview.data.extraUnits > 0 && (
            <p className="text-muted-foreground">
              Incluye {preview.data.extraUnits}{' '}
              {preview.data.extraUnits === 1 ? 'trastero de más' : 'trasteros de más'}, que se
              cobran con la cuota.
            </p>
          )}
          {preview.data.redundantAddons.length > 0 && (
            <p className="text-amber-600 dark:text-amber-400">
              ⚠ Se darán de baja (el plan nuevo los incluye o no los admite):{' '}
              {preview.data.redundantAddons.map((a) => a.name).join(', ')}. Se le avisa.
            </p>
          )}
          {preview.data.overLimits.length > 0 && (
            <p className="text-amber-600 dark:text-amber-400">
              ⚠ Uso por encima del plan nuevo:{' '}
              {preview.data.overLimits.map((l) => `${l.resource} ${l.used}/${l.limit}`).join(', ')}.
              El tenant conservará lo que tiene pero no podrá crear más.
            </p>
          )}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Controla qué módulos premium ve el tenant según su plan.
      </p>
    </div>
  );
}
