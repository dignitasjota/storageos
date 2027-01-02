'use client';

import {
  type MessageAttachmentUploadDto,
  type PaymentMethodDto,
  type PortalAccountDto,
  type PortalAccessCredentialDto,
  type PortalChargeResultDto,
  type PortalContractDto,
  type PortalFacilityDto,
  type PortalIncidentDto,
  type PortalInvoiceDto,
  type PortalPaymentOptionsDto,
  type PortalNightPassInfoDto,
  type PortalPaymentDto,
  type PortalReferralDto,
  type PortalSessionDto,
  type PortalUnitChangeRequestDto,
  type SetupIntentResponseDto,
  PORTAL_INCIDENT_CATEGORIES,
  earliestMoveOutDate,
  latestMoveOutDate,
  monthEndOf,
  monthEndsFrom,
} from '@storageos/shared';
import {
  AlertTriangle,
  Bell,
  Boxes,
  CreditCard,
  Download,
  Gift,
  Home,
  KeyRound,
  Landmark,
  Loader2,
  LogOut,
  MapPin,
  MessageSquare,
  MoreHorizontal,
  PackagePlus,
  Plus,
  Receipt,
  RefreshCw,
  Replace,
  User,
  Wrench,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { PortalLanguageSwitcher } from '../i18n/language-switcher';
import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import { AccessCredentialItem } from './access-credential';
import { AccessHelp } from './access-help';
import { AccessLogsCard } from './access-logs-card';
import { AdditionalUnitCard } from './additional-unit-card';
import { AdvancePaymentCard, type AdvanceMethod } from './advance-payment-card';
import { PortalAiChatCard } from './ai-chat-card';
import { SignedAnnexesCard } from './annexes-card';
import { AnnualInvoicesCard } from './annual-invoices-card';
import { ChatCard, type ChatDraft } from './chat-card';
import { CollectionsCard } from './collections-card';
import { ContractDetailButton } from './contract-detail-button';
import { ContractTermsButton } from './contract-terms-button';
import { DocumentsCard } from './documents-card';
import { DoorOpenCard } from './door-open-card';
import { ExtrasCard } from './extras-card';
import { FacilityInfoCard } from './facility-info-card';
import { FaqCard } from './faq-card';
import { FacilityNotices, IncidentList } from './incident-list';
import { InsuranceCard } from './insurance-card';
import { InvoicesList } from './invoices-list';
import { LegacyInvoicesCard } from './legacy-invoices-card';
import { LimitedAccess } from './limited-access';
import { MoveOutPreview } from './move-out-preview';
import { NightAccessCard } from './night-access-card';
import { NoticesCard } from './notices-card';
import { OffersCard } from './offers-card';
import { OverviewCard } from './overview-card';
import { PastContractsCard } from './past-contracts-card';
import { PendingSignatureCard } from './pending-signature-card';
import { PreOpeningNotice } from './pre-opening-notice';
import { PreferencesCard } from './preferences-card';
import { ProfileCard } from './profile-card';
import { RetentionOfferCard } from './retention-offer-card';
import { ShopCard } from './shop-card';
import { UnitChangeCard } from './unit-change-card';
import { VisitorsCard } from './visitors-card';
import { WaitlistCard } from './waitlist-card';
import { WithdrawalNotice } from './withdrawal-notice';

import { StripeSetupForm } from '@/components/billing/stripe-setup-form';
import { ThemeToggle } from '@/components/layout/theme-toggle';
import { AttachmentPicker, uploadMessageAttachments } from '@/components/messages/attachments';
import { InstallPwaButton } from '@/components/pwa/install-pwa-button';
import { TenantAppHead } from '@/components/pwa/tenant-app-head';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { openLater } from '@/lib/open-url';
import { startGoCardlessMandatePortal } from '@/lib/payments/gocardless';
import { fetchPortalRedsysRedirect, submitRedsysForm } from '@/lib/payments/redsys';
import { confirmCardPayment } from '@/lib/payments/stripe-confirm';
import { clearOfflineAccess, saveOfflineAccess } from '@/lib/portal/offline-access';
import { rememberPaying, takePaying } from '@/lib/portal/paying';
import { PORTAL_UNAUTHORIZED_EVENT } from '@/lib/portal/portal-fetch';
import { removePortalPushOnLogout } from '@/lib/portal/push-logout';
import { iconVersion } from '@/lib/portal/tenant-app';
import { urlBase64ToUint8Array } from '@/lib/push/vapid';
import { isInstalledApp } from '@/lib/pwa/installed';

/**
 * La sesión del portal se persiste en localStorage tras consumir el magic link
 * (que es de un solo uso): una recarga la reutiliza en vez de reintentar
 * consumir un token ya gastado. Se usa localStorage (no sessionStorage) para que
 * sobreviva al cierre del navegador → el inquilino puede volver a entrar durante
 * la vigencia de la sesión (48 h, o 30 días renovables con la app instalada;
 * la fija el server vía `expiresIn`).
 */
const PORTAL_SESSION_KEY = 'storageos.portal.session';
/** Sincronizada al guardar la sesión para que `PortalI18nProvider` la recupere sin esperar al perfil. */
const PORTAL_LOCALE_KEY = 'storageos.portal.locale';
type StoredPortalSession = PortalSessionDto & { expiresAtMs: number };

function loadStoredPortalSession(): PortalSessionDto | null {
  try {
    const raw = localStorage.getItem(PORTAL_SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as StoredPortalSession;
    // Margen de 10 s para no usar un token a punto de expirar en el server.
    if (!s.accessToken || s.expiresAtMs <= Date.now() + 10_000) {
      clearStoredPortalSession();
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

function storePortalSession(s: PortalSessionDto): void {
  try {
    const stored: StoredPortalSession = { ...s, expiresAtMs: Date.now() + s.expiresIn * 1000 };
    localStorage.setItem(PORTAL_SESSION_KEY, JSON.stringify(stored));
    localStorage.setItem(PORTAL_LOCALE_KEY, s.locale);
  } catch {
    /* localStorage no disponible: seguimos sin persistir */
  }
}

function clearStoredPortalSession(): void {
  try {
    localStorage.removeItem(PORTAL_SESSION_KEY);
  } catch {
    /* ignore */
  }
  // Sin sesión tampoco debe quedar el código de acceso guardado en el móvil.
  clearOfflineAccess();
}

/** Texto legible del estado de la fianza. */
function depositLabel(
  status: string,
  t: ReturnType<typeof useTranslations<'portal.consume.contracts'>>,
): string {
  if (status === 'held') return t('depositHeld');
  if (status === 'returned') return t('depositReturned');
  if (status === 'partially_returned') return t('depositPartiallyReturned');
  return t('depositPending');
}

function paymentMethodLabel(
  type: string,
  t: ReturnType<typeof useTranslations<'portal.consume.invoices'>>,
): string {
  if (type === 'card') return t('paymentMethodCard');
  if (type === 'sepa_debit') return t('paymentMethodSepaDebit');
  if (type === 'bank_transfer') return t('paymentMethodBankTransfer');
  if (type === 'cash') return t('paymentMethodCash');
  return t('paymentMethodOther');
}

type PortalNavDef = { value: string; label: string; icon: typeof Home };
type NavBadge = { count: number; color: string } | null;

/** Secciones del portal. En móvil, las 4 primeras van a la barra inferior. */
function buildPortalNav(
  t: ReturnType<typeof useTranslations<'portal.consume.nav'>>,
): PortalNavDef[] {
  return [
    { value: 'inicio', label: t('home'), icon: Home },
    { value: 'contratos', label: t('contracts'), icon: Boxes },
    { value: 'facturas', label: t('invoices'), icon: Receipt },
    { value: 'accesos', label: t('access'), icon: KeyRound },
    { value: 'mensajes', label: t('messages'), icon: MessageSquare },
    { value: 'incidencias', label: t('incidents'), icon: AlertTriangle },
    { value: 'cambio', label: t('unitChange'), icon: Replace },
    { value: 'nuevo', label: t('newUnit'), icon: PackagePlus },
    { value: 'local', label: t('facility'), icon: MapPin },
    { value: 'datos', label: t('profile'), icon: User },
  ];
}

/** Item del menú lateral (ordenador). */
function PortalNavItem({
  item,
  active,
  badge,
  onClick,
}: {
  item: PortalNavDef;
  active: boolean;
  badge: NavBadge;
  onClick: () => void;
}) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
        active
          ? 'bg-accent font-medium text-accent-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
      }`}
    >
      <Icon className="size-4 shrink-0" />
      <span className="flex-1 text-left">{item.label}</span>
      {badge && badge.count > 0 && (
        <span
          className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium text-white ${badge.color}`}
        >
          {badge.count}
        </span>
      )}
    </button>
  );
}

/** Item de la barra inferior (móvil). */
function PortalBottomItem({
  item,
  active,
  badge,
  onClick,
}: {
  item: PortalNavDef;
  active: boolean;
  badge: NavBadge;
  onClick: () => void;
}) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] ${
        active ? 'text-primary' : 'text-muted-foreground'
      }`}
    >
      <Icon className="size-5" />
      {item.label}
      {badge && badge.count > 0 && (
        <span
          className={`absolute right-2 top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-medium text-white ring-2 ring-background ${badge.color}`}
        >
          {badge.count}
        </span>
      )}
    </button>
  );
}

function paymentStatusLabel(
  status: string,
  t: ReturnType<typeof useTranslations<'portal.consume.invoices'>>,
): string {
  if (status === 'succeeded') return t('paymentStatusSucceeded');
  if (status === 'processing') return t('paymentStatusProcessing');
  if (status === 'pending') return t('paymentStatusPending');
  if (status === 'failed') return t('paymentStatusFailed');
  if (status === 'refunded') return t('paymentStatusRefunded');
  if (status === 'partially_refunded') return t('paymentStatusPartiallyRefunded');
  return status;
}

function PortalConsumeContent() {
  const t = useTranslations('portal.consume');
  const tNav = useTranslations('portal.consume.nav');
  const tContracts = useTranslations('portal.consume.contracts');
  const tInvoices = useTranslations('portal.consume.invoices');
  const tAccess = useTranslations('portal.consume.access');
  const tIncidents = useTranslations('portal.consume.incidents');
  const tReferrals = useTranslations('portal.consume.referrals');
  const tPush = useTranslations('portal.consume.push');
  const { locale } = usePortalLocale();
  const money = (n: number) =>
    n.toLocaleString(intlLocaleForPortal(locale), { style: 'currency', currency: 'EUR' });
  const portalNav = useMemo(() => buildPortalNav(tNav), [tNav]);
  const portalPrimary = portalNav.slice(0, 4);
  const portalMore = portalNav.slice(4);
  const params = useSearchParams();
  const token = params.get('token');
  const [session, setSession] = useState<PortalSessionDto | null>(null);
  const [invoices, setInvoices] = useState<PortalInvoiceDto[] | null>(null);
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodDto[] | null>(null);
  const [access, setAccess] = useState<PortalAccessCredentialDto[] | null>(null);
  // Copia del acceso para enseñarlo sin conexión (en el local a veces no hay red).
  useEffect(() => {
    if (session && access) saveOfflineAccess(session.tenantName, session.locale, access);
  }, [session, access]);
  const [nightPass, setNightPass] = useState<PortalNightPassInfoDto | null>(null);
  const [account, setAccount] = useState<PortalAccountDto | null>(null);
  const [passRefresh, setPassRefresh] = useState(0);
  const [buyingPass, setBuyingPass] = useState(false);
  const [referrals, setReferrals] = useState<PortalReferralDto | null>(null);
  const [contracts, setContracts] = useState<PortalContractDto[] | null>(null);
  const [payments, setPayments] = useState<PortalPaymentDto[]>([]);
  const [facilities, setFacilities] = useState<PortalFacilityDto[]>([]);
  const [incidents, setIncidents] = useState<PortalIncidentDto[] | null>(null);
  const [incidentTitle, setIncidentTitle] = useState('');
  const [incidentDesc, setIncidentDesc] = useState('');
  const [incidentCategory, setIncidentCategory] = useState<string>('other');
  const [incidentContract, setIncidentContract] = useState<string>('');
  const [incidentPhotos, setIncidentPhotos] = useState<File[]>([]);
  const [reportingIncident, setReportingIncident] = useState(false);
  const [pushKey, setPushKey] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [unitChanges, setUnitChanges] = useState<PortalUnitChangeRequestDto[] | null>(null);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [chatDraft, setChatDraft] = useState<ChatDraft>({ text: '', files: [] });
  const [accessFailed, setAccessFailed] = useState(false);
  /** Estado de cada incidencia la última vez que miró la pestaña. */
  const [seenIncidents, setSeenIncidents] = useState<Record<string, string>>({});
  const [tab, setTab] = useState('inicio');

  // El contador de «Mensajes» se mantiene al día sin recargar la página.
  useEffect(() => {
    if (!session || tab === 'mensajes') return;
    const id = setInterval(() => {
      portalFetch<{ count: number }>(session, '/portal/me/messages/unread-count')
        .then((u) => setUnreadMessages(u.count))
        .catch(() => undefined);
    }, 30_000);
    return () => clearInterval(id);
    // `portalFetch` se crea en cada render; basta con la sesión.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, tab]);
  // Las incidencias se vuelven a pedir al entrar en la pestaña, al volver a la
  // ventana y cada minuto: el equipo las mueve con la página abierta.
  useEffect(() => {
    if (!session) return;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      portalFetch<PortalIncidentDto[]>(session, '/portal/me/incidents')
        .then(setIncidents)
        .catch(() => undefined);
    };
    if (tab === 'incidencias') refresh();
    const id = setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', refresh);
    };
    // `portalFetch` se crea en cada render; basta con la sesión y la pestaña.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, tab]);
  const seenKey = session ? `storageos.portal.incidents-seen.${session.tenantSlug}` : null;
  useEffect(() => {
    if (!seenKey) return;
    try {
      setSeenIncidents(JSON.parse(localStorage.getItem(seenKey) ?? '{}'));
    } catch {
      /* sin almacenamiento */
    }
  }, [seenKey]);
  useEffect(() => {
    if (!seenKey || tab !== 'incidencias' || !incidents) return;
    const next = Object.fromEntries(incidents.map((i) => [i.id, i.status]));
    setSeenIncidents(next);
    try {
      localStorage.setItem(seenKey, JSON.stringify(next));
    } catch {
      /* sin almacenamiento */
    }
  }, [seenKey, tab, incidents]);
  // Al volver del banco (`?pago=ok`) se espera a que el pago conste.
  const cameFromBank = useRef(false);
  useEffect(() => {
    cameFromBank.current = new URLSearchParams(window.location.search).get('pago') === 'ok';
  }, []);
  useEffect(() => {
    if (!session || !cameFromBank.current) return;
    cameFromBank.current = false;
    const { ids, partial } = takePaying();
    if (ids.length === 0) return;
    let tries = 0;
    let stopped = false;
    setChecking('yes');
    async function check() {
      if (stopped || !session) return;
      tries += 1;
      try {
        const list = await portalFetch<PortalInvoiceDto[]>(session, '/portal/me/invoices');
        // Un adelanto no sale en la lista hasta que se cobra.
        const done = ids.every((id) => {
          const found = list.find((i) => i.id === id);
          if (!found) return false;
          const before = partial[id];
          return before === undefined ? found.amountPending === 0 : found.amountPending < before;
        });
        if (done) {
          setChecking('done');
          await reloadInvoices();
          return;
        }
      } catch {
        /* se reintenta */
      }
      if (tries >= 10) {
        setChecking('late');
        void reloadInvoices();
      } else setTimeout(() => void check(), 3000);
    }
    void check();
    return () => {
      stopped = true;
    };
    // `portalFetch` y `reloadInvoices` se crean en cada render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  // Con la app abierta (o al volver a ella) Inicio no puede quedarse con lo de
  // cuando se abrió: se pagan facturas por otra vía y se piden documentos.
  useEffect(() => {
    if (!session) return;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      void reloadInvoices();
      portalFetch<PortalContractDto[]>(session, '/portal/me/contracts')
        .then(setContracts)
        .catch(() => undefined);
      portalFetch<unknown[]>(session, '/portal/me/document-requests')
        .then((r) => setDocumentsPending(r.length))
        .catch(() => undefined);
    };
    if (tab === 'inicio') refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
    // `portalFetch` y `reloadInvoices` se crean en cada render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, tab]);
  // «Tu local» se vuelve a pedir al entrar: el plano va con una dirección que
  // caduca y un fallo de la primera carga no debe dejar la pestaña vacía.
  function loadFacilities() {
    if (!session) return;
    portalFetch<PortalFacilityDto[]>(session, '/portal/me/facilities')
      .then((f) => {
        setFacilities(f);
        setFacilitiesState('ready');
      })
      .catch(() => setFacilitiesState((s) => (s === 'ready' ? s : 'failed')));
  }
  useEffect(() => {
    if (tab === 'local' || tab === 'nuevo') loadFacilities();
    // `loadFacilities` se crea en cada render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, tab]);
  // El push de un mensaje abre directamente la pestaña (`?tab=mensajes`).
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    if (wanted) setTab(wanted);
  }, []);
  const [moreOpen, setMoreOpen] = useState(false);
  const [documentsPending, setDocumentsPending] = useState(0);
  const [facilitiesState, setFacilitiesState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [moveOutId, setMoveOutId] = useState<string | null>(null);
  // Cambiar la fecha de una baja ya pedida (mismo diálogo).
  const [moveOutChange, setMoveOutChange] = useState(false);
  const [cancelingMoveOutId, setCancelingMoveOutId] = useState<string | null>(null);
  const [confirmingMoveOutId, setConfirmingMoveOutId] = useState<string | null>(null);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [addingAccess, setAddingAccess] = useState(false);
  const [extraAccessOpen, setExtraAccessOpen] = useState(false);
  const [extraAccessLabel, setExtraAccessLabel] = useState('');
  const [extraAccessExpires, setExtraAccessExpires] = useState('');
  const [extraAccessFrom, setExtraAccessFrom] = useState('');
  const [extraAccessTo, setExtraAccessTo] = useState('');
  const [nightPassConfirmOpen, setNightPassConfirmOpen] = useState(false);
  const [nightPassFacility, setNightPassFacility] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Facturas o contratos que no se han podido cargar: no se da nada por vacío.
  const [loadFailed, setLoadFailed] = useState(false);
  // Alguna sección no ha cargado: se dice, en vez de enseñarla vacía.
  const [partialFailed, setPartialFailed] = useState(false);
  const [setupIntent, setSetupIntent] = useState<SetupIntentResponseDto | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addPending, setAddPending] = useState(false);
  const [goCardlessEnabled, setGoCardlessEnabled] = useState(false);
  // Alta y cobro con tarjeta/IBAN por Stripe (desactivado sin Stripe Connect).
  const [cardPaymentsEnabled, setCardPaymentsEnabled] = useState(false);
  const [offlineOptions, setOfflineOptions] = useState({
    bankTransfer: false,
    payAtFacility: false,
    sepaDebit: false,
  });
  const [redsysEnabled, setRedsysEnabled] = useState(false);
  // Cuenta de demostración: pago con tarjeta simulado.
  const [demoCard, setDemoCard] = useState(false);
  const [bizumEnabled, setBizumEnabled] = useState(false);
  // Pago por referencia de Redsys: guardar la tarjeta para cobrar solas las cuotas.
  const [cardOnFileEnabled, setCardOnFileEnabled] = useState(false);
  const [saveCard, setSaveCard] = useState(true);
  const [gcPending, setGcPending] = useState(false);
  const [payingId, setPayingId] = useState<string | null>(null);
  // Factura que se quería pagar cuando se pidió añadir una tarjeta.
  const payAfterAdd = useRef<string | null>(null);
  // Vuelta del banco: comprobando que el pago conste.
  const [checking, setChecking] = useState<'no' | 'yes' | 'done' | 'late'>('no');
  const [pmBusy, setPmBusy] = useState<string | null>(null);
  const [pmConfirm, setPmConfirm] = useState<string | null>(null);

  /** Fetch autenticado con el JWT corto del portal (no usa el auth store del staff). */
  function portalFetch<T>(
    s: PortalSessionDto,
    path: string,
    init?: { method?: string; json?: unknown },
  ) {
    return apiFetch<T>(path, {
      method: init?.method ?? 'GET',
      ...(init?.json !== undefined ? { json: init.json } : {}),
      headers: { Authorization: `Bearer ${s.accessToken}` },
      requiresAuth: false,
    }).catch((err: unknown) => {
      // Sesión de portal caducada (48 h): en vez de dejar cada acción fallando
      // con un toast crudo, limpiamos y mostramos la pantalla de re-login.
      if (err instanceof ApiError && err.statusCode === 401) {
        clearStoredPortalSession();
        setSession(null);
        setError(err.body.code === 'account_unavailable' ? err.body.message : t('sessionExpired'));
      }
      throw err;
    });
  }

  const startedRef = useRef(false);
  useEffect(() => {
    // Guard: una sola ejecución por montaje (evita doble consumo del token).
    if (startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        // 1) Un enlace de acceso en la URL manda sobre la sesión guardada: en
        //    un móvil compartido (o al abrir el enlace de otro inquilino) hay
        //    que entrar con el del enlace, no con la sesión anterior.
        let s: PortalSessionDto | null = null;
        if (token) {
          try {
            s = await apiFetch<PortalSessionDto>('/portal/login/consume', {
              method: 'POST',
              json: { token, installedApp: isInstalledApp() },
              requiresAuth: false,
            });
            storePortalSession(s);
          } catch (err) {
            // Enlace ya usado o caducado: si hay una sesión guardada se sigue
            // con ella (avisando de con quién); si no, error.
            s = loadStoredPortalSession();
            if (!s) throw err;
            toast.info(t('linkUsedContinue', { name: s.customerName }));
          }
          if (typeof window !== 'undefined') {
            window.history.replaceState(null, '', '/portal/consume');
          }
        } else {
          // 2) Sin enlace: la sesión persistida (recargas, volver a la pestaña).
          s = loadStoredPortalSession();
          if (!s) {
            setError(t('invalidLinkFallback'));
            setLoading(false);
            return;
          }
          // Con la app instalada, cada vez que se abre la sesión se renueva
          // (30 días): solo caduca si pasa un mes sin usarla.
          if (isInstalledApp()) {
            try {
              const renewed = await apiFetch<PortalSessionDto>('/portal/me/session/renew', {
                method: 'POST',
                json: { installedApp: true },
                headers: { Authorization: `Bearer ${s.accessToken}` },
                requiresAuth: false,
              });
              storePortalSession(renewed);
              s = renewed;
            } catch (err) {
              // Sesión cortada (contraseña cambiada, sesiones cerradas…): a entrar
              // de nuevo. Un fallo de red no impide seguir con la que hay.
              if (err instanceof ApiError && err.statusCode === 401) {
                clearStoredPortalSession();
                setError(t('sessionExpired'));
                setLoading(false);
                return;
              }
            }
          }
        }
        if (cancelled) return;
        setSession(s);
        // Negocio suspendido o de baja: solo su acceso. Una sesión de antes no lo
        // dice, así que se pregunta por los contratos.
        const limited =
          s.limited ||
          (await portalFetch(s, '/portal/me/contracts').then(
            () => false,
            (err: unknown) =>
              err instanceof ApiError &&
              err.statusCode === 403 &&
              err.body.code === 'account_unavailable',
          ));
        if (limited) {
          const acc = await portalFetch<PortalAccessCredentialDto[]>(s, '/portal/me/access').catch(
            () => null,
          );
          if (cancelled) return;
          setSession({ ...s, limited: true });
          setAccess(acc);
          return;
        }
        // Un fallo transitorio en UNA sección no debe tumbar todo el portal:
        // cada fetch cae a un valor por defecto, salvo el 401 (sesión muerta),
        // que se re-lanza para llevar a la pantalla de re-login.
        const safe = <U,>(p: Promise<U>, fallback: U): Promise<U> =>
          p.catch((err: unknown) => {
            if (err instanceof ApiError && err.statusCode === 401) throw err;
            if (!cancelled) setPartialFailed(true);
            return fallback;
          });
        const essential = <U,>(p: Promise<U>, fallback: U): Promise<U> =>
          safe(
            p.catch((err: unknown) => {
              if (!(err instanceof ApiError && err.statusCode === 401)) setLoadFailed(true);
              throw err;
            }),
            fallback,
          );
        const [inv, pms, acc, refs, ctr, inc, ucr, ucr2, acct] = await Promise.all([
          essential(portalFetch<PortalInvoiceDto[]>(s, '/portal/me/invoices'), []),
          safe(portalFetch<PaymentMethodDto[]>(s, '/portal/me/payment-methods'), []),
          safe<PortalAccessCredentialDto[] | null>(
            portalFetch<PortalAccessCredentialDto[]>(s, '/portal/me/access'),
            null,
          ),
          safe(portalFetch<PortalReferralDto | null>(s, '/portal/me/referrals'), null),
          essential(portalFetch<PortalContractDto[]>(s, '/portal/me/contracts'), []),
          safe(portalFetch<PortalIncidentDto[]>(s, '/portal/me/incidents'), []),
          safe(portalFetch<PortalUnitChangeRequestDto[]>(s, '/portal/me/unit-change-requests'), []),
          safe(portalFetch<PortalNightPassInfoDto | null>(s, '/portal/me/access/night-pass'), null),
          safe(portalFetch<PortalAccountDto | null>(s, '/portal/me/account'), null),
        ]);
        if (cancelled) return;
        setInvoices(inv);
        setPaymentMethods(pms);
        setAccess(acc);
        setAccessFailed(acc === null);
        setNightPass(ucr2);
        setAccount(acct);
        setReferrals(refs);
        setContracts(ctr);
        setIncidents(inc);
        setUnitChanges(ucr);
        // Lo demás es opcional y va a la vez: los botones de pago no esperan en cola.
        await Promise.all([
          // Clave pública de push (best-effort; null si no está configurado).
          (async () => {
            try {
              const k = await portalFetch<{ publicKey: string | null }>(
                s,
                '/portal/me/push/public-key',
              );
              if (!cancelled) setPushKey(k.publicKey);
              // ¿Ya las tiene activadas en este dispositivo?
              if (k.publicKey && 'serviceWorker' in navigator && 'PushManager' in window) {
                const reg = await navigator.serviceWorker.getRegistration();
                const sub = await reg?.pushManager.getSubscription();
                if (!cancelled && sub) setPushEnabled(true);
              }
            } catch {
              /* push opcional */
            }
          })(),
          // ¿Ofrece el negocio domiciliación GoCardless? (best-effort).
          (async () => {
            try {
              const gc = await portalFetch<{ enabled: boolean }>(
                s,
                '/portal/me/gocardless/enabled',
              );
              if (!cancelled) setGoCardlessEnabled(gc.enabled);
            } catch {
              /* gocardless opcional */
            }
          })(),
          // ¿Se puede registrar tarjeta/IBAN por Stripe? (best-effort).
          (async () => {
            try {
              const o = await portalFetch<PortalPaymentOptionsDto>(
                s,
                '/portal/me/payments/options',
              );
              if (!cancelled) {
                setCardPaymentsEnabled(o.cardPayments);
                setDemoCard(!!o.demoCard);
                setOfflineOptions({
                  bankTransfer: !!o.bankTransfer,
                  payAtFacility: !!o.payAtFacility,
                  sepaDebit: !!o.sepaDebit,
                });
              }
            } catch {
              /* opcional */
            }
          })(),
          // ¿Ofrece el negocio pago con tarjeta (Redsys)? (best-effort).
          (async () => {
            try {
              const r = await portalFetch<{
                enabled: boolean;
                bizumEnabled: boolean;
                cardEnabled?: boolean;
                cardOnFileEnabled?: boolean;
              }>(s, '/portal/me/redsys/enabled');
              if (!cancelled) {
                // Con la tarjeta por Stripe, Redsys solo ofrece Bizum.
                setRedsysEnabled(r.cardEnabled ?? r.enabled);
                setBizumEnabled(r.bizumEnabled);
                setCardOnFileEnabled(!!r.cardOnFileEnabled);
              }
            } catch {
              /* redsys opcional */
            }
          })(),
          // Historial de pagos (best-effort).
          (async () => {
            try {
              const pays = await portalFetch<PortalPaymentDto[]>(s, '/portal/me/payments');
              if (!cancelled) setPayments(pays);
            } catch {
              /* opcional */
            }
          })(),
          // Datos del local, aparte: un fallo en los pagos no los deja sin ver.
          (async () => {
            try {
              const facs = await portalFetch<PortalFacilityDto[]>(s, '/portal/me/facilities');
              if (!cancelled) {
                setFacilities(facs);
                setFacilitiesState('ready');
              }
            } catch {
              if (!cancelled) setFacilitiesState((st) => (st === 'ready' ? st : 'failed'));
            }
          })(),
          // Mensajes del staff sin leer (badge de la pestaña «Mensajes»).
          (async () => {
            try {
              const u = await portalFetch<{ count: number }>(s, '/portal/me/messages/unread-count');
              if (!cancelled) setUnreadMessages(u.count);
            } catch {
              /* opcional */
            }
          })(),
        ]);
      } catch (err) {
        if (cancelled) return;
        // La sesión persistida pudo caducar en el server: la descartamos.
        clearStoredPortalSession();
        setError(err instanceof ApiError ? err.body.message : t('invalidLinkFallback'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Solo al montar: el `startedRef` ya garantiza una única ejecución y, al
    // limpiar el token de la URL con `replaceState`, `token` (de useSearchParams)
    // cambia — si lo pusiéramos como dep, el effect haría cleanup (cancelled=true)
    // a mitad de la carga y la página se quedaría colgada en "cargando".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function regenerateAccess(id: string) {
    if (!session) return;
    setRegeneratingId(id);
    try {
      const updated = await portalFetch<PortalAccessCredentialDto>(
        session,
        `/portal/me/access/${id}/regenerate`,
        { method: 'POST' },
      );
      setAccess((prev) => (prev ?? []).map((c) => (c.id === id ? updated : c)));
      toast.success(tAccess('regenerateSuccess'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tAccess('regenerateError'));
    } finally {
      setRegeneratingId(null);
    }
  }

  async function reloadAccess() {
    if (!session) return;
    try {
      setAccess(await portalFetch<PortalAccessCredentialDto[]>(session, '/portal/me/access'));
      setAccessFailed(false);
    } catch {
      setAccessFailed(true);
    }
  }

  async function removeAccess(id: string) {
    if (!session) return;
    try {
      await portalFetch(session, `/portal/me/access/${id}`, { method: 'DELETE' });
      setAccess((prev) => (prev ?? []).filter((c) => c.id !== id));
      toast.success(tAccess('removed'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tAccess('removeError'));
    }
  }

  async function submitExtraAccess() {
    if (!session) return;
    const label = extraAccessLabel.trim();
    if (!label) return;
    setAddingAccess(true);
    try {
      const created = await portalFetch<PortalAccessCredentialDto>(
        session,
        '/portal/me/access/extra',
        {
          method: 'POST',
          json: {
            label,
            ...(extraAccessExpires ? { expiresOn: extraAccessExpires } : {}),
            ...(extraAccessFrom && extraAccessTo
              ? {
                  window: {
                    days: [0, 1, 2, 3, 4, 5, 6],
                    start: extraAccessFrom,
                    end: extraAccessTo,
                  },
                }
              : {}),
          },
        },
      );
      // Sin la lista cargada no se inventa una de un solo acceso.
      setAccess((prev) => (prev ? [created, ...prev] : prev));
      setExtraAccessOpen(false);
      setExtraAccessLabel('');
      setExtraAccessExpires('');
      setExtraAccessFrom('');
      setExtraAccessTo('');
      toast.success(tAccess('extraAccessCreated'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tAccess('extraAccessError'));
    } finally {
      setAddingAccess(false);
    }
  }

  async function buyNightPass() {
    if (!session || !nightPass) return;
    // Con varios locales hay que elegir uno; con uno solo lo decide el servidor.
    const facilityId = nightPass.facilities.length > 1 ? nightPassFacility || undefined : undefined;
    if (nightPass.facilities.length > 1 && !facilityId) {
      toast.error(tAccess('nightPassChooseFacility'));
      return;
    }
    setNightPassConfirmOpen(false);
    setBuyingPass(true);
    try {
      const created = await portalFetch<PortalAccessCredentialDto>(
        session,
        '/portal/me/access/night-pass',
        { method: 'POST', json: facilityId ? { facilityId } : {} },
      );
      setAccess((prev) => (prev ? [created, ...prev] : prev));
      const inv = await portalFetch<PortalInvoiceDto[]>(session, '/portal/me/invoices');
      setInvoices(inv);
      setPassRefresh((n) => n + 1);
      toast.success(tAccess('nightPassPurchased'));
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'no_payment_method') {
        toast.error(tAccess('nightPassNoPaymentMethod'));
      } else if (err instanceof ApiError && err.body.code === 'payment_failed') {
        toast.error(tAccess('nightPassChargeFailed'));
      } else {
        toast.error(err instanceof ApiError ? err.body.message : tAccess('nightPassError'));
      }
    } finally {
      setBuyingPass(false);
    }
  }

  /** Desactiva los avisos en este dispositivo. */
  async function disablePush() {
    if (!session) return;
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await portalFetch(session, '/portal/me/push/unsubscribe', {
          method: 'POST',
          json: { endpoint: sub.endpoint },
        });
        await sub.unsubscribe().catch(() => undefined);
      }
      setPushEnabled(false);
      toast.success(tPush('disabled'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tPush('error'));
    } finally {
      setPushBusy(false);
    }
  }

  async function enablePush() {
    if (!session || !pushKey) return;
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      toast.error(tPush('unsupported'));
      return;
    }
    setPushBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        toast.error(tPush('permissionDenied'));
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(pushKey) as BufferSource,
      });
      await portalFetch(session, '/portal/me/push/subscribe', {
        method: 'POST',
        json: sub.toJSON(),
      });
      setPushEnabled(true);
      toast.success(tPush('success'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tPush('error'));
    } finally {
      setPushBusy(false);
    }
  }

  async function reportIncident() {
    if (!session || incidentTitle.trim().length < 3) {
      toast.error(tIncidents('tooShort'));
      return;
    }
    setReportingIncident(true);
    try {
      const photos = await uploadMessageAttachments(incidentPhotos.slice(0, 4), (mimeType) =>
        portalFetch<MessageAttachmentUploadDto>(session, '/portal/me/incidents/photo-upload-url', {
          method: 'POST',
          json: { mimeType },
        }),
      );
      const created = await portalFetch<PortalIncidentDto>(session, '/portal/me/incidents', {
        method: 'POST',
        json: {
          title: incidentTitle.trim(),
          description: incidentDesc.trim() || undefined,
          category: incidentCategory,
          ...(incidentContract ? { contractId: incidentContract } : {}),
          ...(photos.length > 0 ? { photos } : {}),
        },
      });
      setIncidents((prev) => [created, ...(prev ?? [])]);
      setIncidentTitle('');
      setIncidentDesc('');
      setIncidentPhotos([]);
      toast.success(tIncidents('success'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tIncidents('error'));
    } finally {
      setReportingIncident(false);
    }
  }

  async function reloadInvoices() {
    if (!session) return;
    try {
      const [inv, acct, pays] = await Promise.all([
        portalFetch<PortalInvoiceDto[]>(session, '/portal/me/invoices'),
        portalFetch<PortalAccountDto>(session, '/portal/me/account'),
        portalFetch<PortalPaymentDto[]>(session, '/portal/me/payments'),
      ]);
      setInvoices(inv);
      setAccount(acct);
      setPayments(pays);
    } catch {
      /* opcional */
    }
  }

  /** Cierra la sesión: borra la sesión persistida y vuelve al acceso del portal. */
  async function logout() {
    if (session) await removePortalPushOnLogout(session.accessToken);
    // La sesión se cierra también en el servidor (una copia del token no sirve).
    if (session) {
      void apiFetch('/portal/me/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.accessToken}` },
        requiresAuth: false,
        keepalive: true,
      }).catch(() => undefined);
    }
    clearStoredPortalSession();
    window.location.href = '/portal/login';
  }

  // Una tarjeta del portal recibió 401 (sesión caducada o cerrada por el
  // equipo): a la pantalla de volver a entrar.
  useEffect(() => {
    function onUnauthorized(e: Event) {
      const detail = (e as CustomEvent<{ code?: string; message?: string }>).detail;
      clearStoredPortalSession();
      setSession(null);
      setError(
        detail?.code === 'account_unavailable' && detail.message
          ? detail.message
          : t('sessionExpired'),
      );
    }
    window.addEventListener(PORTAL_UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(PORTAL_UNAUTHORIZED_EVENT, onUnauthorized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function downloadContract(contractId: string) {
    if (!session) return;
    try {
      await openLater(async () => {
        const res = await portalFetch<{ url: string }>(
          session,
          `/portal/me/contracts/${contractId}/signed-pdf`,
        );
        return res.url;
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tContracts('downloadError'));
    }
  }

  async function downloadReceipt(paymentId: string) {
    if (!session) return;
    try {
      await openLater(async () => {
        const res = await portalFetch<{ url: string }>(
          session,
          `/portal/me/payments/${paymentId}/receipt`,
        );
        return res.url;
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('pdfDownloadError'));
    }
  }

  async function downloadInvoicePdf(invoiceId: string) {
    if (!session) return;
    try {
      await openLater(async () => {
        const res = await portalFetch<{ url: string }>(
          session,
          `/portal/me/invoices/${invoiceId}/signed-pdf`,
        );
        return res.url;
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('pdfDownloadError'));
    }
  }

  async function requestMoveOut(id: string, endDate: string) {
    if (!session) return;
    try {
      const updated = await portalFetch<PortalContractDto>(
        session,
        moveOutChange
          ? `/portal/me/contracts/${id}/move-out-date`
          : `/portal/me/contracts/${id}/request-move-out`,
        { method: 'POST', json: { endDate } },
      );
      setContracts((prev) => (prev ?? []).map((c) => (c.id === id ? updated : c)));
      setMoveOutId(null);
      toast.success(
        moveOutChange ? tContracts('moveOutDateChanged') : tContracts('moveOutSuccess'),
      );
      setMoveOutChange(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tContracts('moveOutError'));
    }
  }

  async function cancelMoveOut(id: string) {
    if (!session) return;
    // Anular una baja vuelve a facturar: se pide un segundo toque.
    if (confirmingMoveOutId !== id) {
      setConfirmingMoveOutId(id);
      return;
    }
    setConfirmingMoveOutId(null);
    setCancelingMoveOutId(id);
    try {
      const updated = await portalFetch<PortalContractDto>(
        session,
        `/portal/me/contracts/${id}/cancel-move-out`,
        { method: 'POST' },
      );
      setContracts((prev) => (prev ?? []).map((c) => (c.id === id ? updated : c)));
      toast.success(tContracts('moveOutCancelSuccess'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tContracts('moveOutCancelError'));
    } finally {
      setCancelingMoveOutId(null);
    }
  }

  async function openAddDialog() {
    if (!session) return;
    setAddPending(true);
    try {
      const intent = await portalFetch<SetupIntentResponseDto>(
        session,
        '/portal/me/payment-methods/setup-intent',
        { method: 'POST' },
      );
      setSetupIntent(intent);
      setAddOpen(true);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('startAddError'));
    } finally {
      setAddPending(false);
    }
  }

  async function registerPaymentMethod(gatewayToken: string) {
    if (!session || !setupIntent) return;
    try {
      await portalFetch<PaymentMethodDto>(session, '/portal/me/payment-methods', {
        method: 'POST',
        json: { gatewayToken, gatewayCustomerId: setupIntent.customerId },
      });
      const pms = await portalFetch<PaymentMethodDto[]>(session, '/portal/me/payment-methods');
      setPaymentMethods(pms);
      setAddOpen(false);
      setSetupIntent(null);
      toast.success(tInvoices('savedSuccess'));
      // Venía de pagar una factura: se cobra ahora, sin volver a pulsar.
      const pending = invoices?.find((i) => i.id === payAfterAdd.current);
      payAfterAdd.current = null;
      if (pending) await handlePay(pending);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('saveError'));
    }
  }

  async function removePm(id: string) {
    if (!session) return;
    setPmBusy(id);
    try {
      setPaymentMethods(
        await portalFetch<PaymentMethodDto[]>(session, `/portal/me/payment-methods/${id}`, {
          method: 'DELETE',
        }),
      );
      setPmConfirm(null);
      toast.success(tInvoices('removed'));
      void reloadInvoices();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('pmError'));
    } finally {
      setPmBusy(null);
    }
  }

  async function setDefaultPm(id: string) {
    if (!session) return;
    setPmBusy(id);
    try {
      setPaymentMethods(
        await portalFetch<PaymentMethodDto[]>(session, `/portal/me/payment-methods/${id}/default`, {
          method: 'POST',
        }),
      );
      toast.success(tInvoices('defaultSaved'));
      void reloadInvoices();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('pmError'));
    } finally {
      setPmBusy(null);
    }
  }

  async function startGoCardless() {
    if (!session) return;
    setGcPending(true);
    try {
      const res = await startGoCardlessMandatePortal(session.accessToken);
      sessionStorage.setItem(
        'gc_portal_mandate',
        JSON.stringify({
          portalToken: session.accessToken,
          billingRequestId: res.billingRequestId,
        }),
      );
      window.location.href = res.authorisationUrl;
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : tInvoices('gocardlessStartError'));
      setGcPending(false);
    }
  }

  // «Pagar» cobra con el método por defecto: solo si se puede usar (una
  // domiciliación de GoCardless siempre; una tarjeta de Stripe si está activa).
  const canChargeAutomatically = cardPaymentsEnabled
    ? true
    : (paymentMethods ?? []).some((pm) => pm.isDefault && pm.gateway !== 'stripe');

  /** Un cobro; si el banco pide confirmarlo, se confirma y se consulta cómo quedó. */
  async function chargeOnce(
    s: PortalSessionDto,
    invoiceId: string,
    installment = false,
  ): Promise<PortalChargeResultDto> {
    const result = await portalFetch<PortalChargeResultDto>(
      s,
      `/portal/me/invoices/${invoiceId}/charge`,
      { method: 'POST', ...(installment ? { json: { installment: true } } : {}) },
    );
    if (!result.authentication) return result;
    await confirmCardPayment(result.authentication).catch(() => undefined);
    const synced = await portalFetch<{ status: PortalChargeResultDto['status'] }>(
      s,
      `/portal/me/payments/${result.paymentId}/sync`,
      { method: 'POST' },
    );
    return { ...result, status: synced.status, failureReason: null, authentication: null };
  }

  async function handlePay(invoice: PortalInvoiceDto, opts: { installment?: boolean } = {}) {
    if (!session) return;
    setPayingId(invoice.id);
    try {
      const result = await chargeOnce(session, invoice.id, opts.installment);
      if (result.status === 'processing') {
        toast.info(tInvoices('chargeProcessing'));
        // Recargar para mostrar «Pago en curso» y desactivar los botones (evita
        // que el inquilino lance un segundo adeudo sobre la misma factura).
        await reloadInvoices();
      } else if (result.status === 'succeeded') {
        toast.success(tInvoices('chargeSuccess'));
        await reloadInvoices();
      } else {
        toast.error(tInvoices('chargeFailed'));
        // El motivo (traducido) sale junto a la factura.
        await reloadInvoices();
      }
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'no_payment_method') {
        if (account?.sepaMandate && !invoice.collectionPaused) {
          // Con mandato SEPA la factura va en la remesa: no hay que pagarla aquí.
          toast.message(tInvoices('chargedBySepa', { last4: account.sepaMandate.ibanLast4 }));
        } else if (cardPaymentsEnabled) {
          toast.message(tInvoices('addPaymentMethodFirst'));
          payAfterAdd.current = invoice.id;
          void openAddDialog();
        } else {
          toast.message(tInvoices('noAutomaticPayment'));
        }
      } else {
        toast.error(err instanceof ApiError ? err.body.message : tInvoices('chargeError'));
      }
    } finally {
      setPayingId(null);
    }
  }

  /** Paga todas las facturas pendientes con el método guardado, una a una. */
  async function handlePayAll(list: PortalInvoiceDto[]) {
    if (!session) return;
    let ok = 0;
    let processing = 0;
    let failed = 0;
    for (const invoice of list) {
      setPayingId(invoice.id);
      try {
        const r = await chargeOnce(session, invoice.id);
        if (r.status === 'succeeded') ok += 1;
        else if (r.status === 'processing') processing += 1;
        else {
          // Con el método rechazado no se intenta con las demás.
          failed += 1;
          break;
        }
      } catch (err) {
        if (err instanceof ApiError && err.body.code === 'no_payment_method') {
          toast.message(
            account?.sepaMandate && !invoice.collectionPaused
              ? tInvoices('chargedBySepa', { last4: account.sepaMandate.ibanLast4 })
              : cardPaymentsEnabled
                ? tInvoices('addPaymentMethodFirst')
                : tInvoices('noAutomaticPayment'),
          );
          break;
        }
        toast.error(err instanceof ApiError ? err.body.message : tInvoices('chargeError'));
        failed += 1;
        break;
      }
    }
    setPayingId(null);
    await reloadInvoices();
    if (failed > 0) toast.error(tInvoices('payAllResult', { ok: ok + processing, failed }));
    else if (processing > 0) toast.info(tInvoices('chargeProcessing'));
    else if (ok > 0) toast.success(tInvoices('chargeSuccess'));
  }

  /** Cobra un adelanto recién creado con la forma elegida. */
  async function payAdvance(invoiceId: string, method: AdvanceMethod) {
    if (!session) return;
    if (method !== 'saved') {
      rememberPaying([invoiceId]);
      submitRedsysForm(
        await fetchPortalRedsysRedirect(
          session.accessToken,
          invoiceId,
          method === 'bizum' ? 'bizum' : bizumEnabled ? 'card' : undefined,
          method === 'card' && cardOnFileEnabled && saveCard,
          [],
          false,
          locale,
        ),
      );
      return;
    }
    const result = await chargeOnce(session, invoiceId);
    if (result.status === 'succeeded') toast.success(tInvoices('chargeSuccess'));
    else if (result.status === 'processing') toast.info(tInvoices('chargeProcessing'));
    else toast.error(tInvoices('chargeFailed'));
    await reloadInvoices();
  }

  if (loading) {
    return (
      <div className="container flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!error && session?.limited) {
    return <LimitedAccess session={session} credentials={access} onLogout={logout} />;
  }

  if (!error && session && loadFailed) {
    return (
      <div className="container max-w-md py-12">
        <Card className="border-border/60 text-center">
          <CardHeader>
            <CardTitle>{t('loadErrorTitle')}</CardTitle>
            <CardDescription>{t('loadPartialError')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => window.location.reload()}>{t('reload')}</Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (error || !session || !invoices) {
    return (
      <div className="container max-w-md py-12">
        <Card className="border-border/60 text-center">
          <CardHeader>
            <CardTitle>{t('loadErrorTitle')}</CardTitle>
            <CardDescription>{error ?? t('loadErrorFallback')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link href="/portal/login">{t('requestNewLink')}</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Accesos adicionales y pases: solo con un trastero ya en uso (no una
  // reserva antes de la apertura ni un contrato terminado).
  const hasStartedContract = (contracts ?? []).some(
    (c) =>
      (c.status === 'active' || c.status === 'ending') &&
      !(c.preOpening && !c.preOpening.startedAt),
  );

  // Contadores de las pestañas (novedades del inquilino).
  const pendingUnitChanges = (unitChanges ?? []).filter((r) => r.status === 'pending').length;
  // Solo novedades: cambios de estado que aún no ha visto (lo cerrado hace más
  // de dos semanas no cuenta).
  const incidentNews = (incidents ?? []).filter(
    (i) =>
      i.status !== 'reported' &&
      seenIncidents[i.id] !== i.status &&
      (!i.closedAt || Date.now() - new Date(i.closedAt).getTime() < 14 * 86_400_000),
  ).length;

  function navBadge(value: string): NavBadge {
    if (value === 'cambio' && pendingUnitChanges > 0)
      return { count: pendingUnitChanges, color: 'bg-amber-500' };
    if (value === 'mensajes' && unreadMessages > 0)
      return { count: unreadMessages, color: 'bg-blue-500' };
    if (value === 'incidencias' && incidentNews > 0)
      return { count: incidentNews, color: 'bg-red-500' };
    return null;
  }
  function handleNav(value: string) {
    setTab(value);
    if (value === 'mensajes') setUnreadMessages(0);
    setMoreOpen(false);
  }
  const moreBadgeTotal = portalMore.reduce((sum, i) => sum + (navBadge(i.value)?.count ?? 0), 0);

  return (
    <div className="container max-w-5xl space-y-6 py-10">
      <TenantAppHead
        slug={session.tenantSlug}
        tenantName={session.tenantName}
        // Solo para no servir el icono anterior al cambiar el logo.
        iconVersion={iconVersion({ logoUploaded: true, logoUrl: session.logoUrl })}
      />
      {/* Marca del operador (white-label) — clicable para volver al inicio */}
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setTab('inicio')}
          title={t('backToHome')}
          className="flex items-center gap-3 transition-opacity hover:opacity-80"
        >
          {session.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={session.logoUrl}
              alt={session.tenantName}
              className="h-10 w-auto object-contain"
            />
          ) : null}
          <span
            className="text-lg font-semibold"
            style={session.brandColor ? { color: session.brandColor } : undefined}
          >
            {session.tenantName}
          </span>
        </button>
        {session.brandColor && (
          <div
            className="h-1 w-full rounded-full"
            style={{ backgroundColor: session.brandColor }}
          />
        )}
      </div>

      <div className="flex items-start justify-between gap-3">
        {/* En el móvil el saludo solo sale en Inicio: en el resto de pestañas
            ocupaba media pantalla antes del contenido. */}
        <div className={`min-w-0 ${tab === 'inicio' ? '' : 'invisible h-0 md:visible md:h-auto'}`}>
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
            {t('greeting', { name: session.customerName })}
          </h1>
          <p className="truncate text-sm text-muted-foreground">{session.email}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <PortalLanguageSwitcher />
          <ThemeToggle />
          <InstallPwaButton />
          <Button variant="outline" size="sm" onClick={logout} aria-label={t('logout')}>
            <LogOut className="h-4 w-4 sm:mr-1" />
            <span className="hidden sm:inline">{t('logout')}</span>
          </Button>
        </div>
      </div>

      <div className="flex gap-6">
        {/* Menú lateral (ordenador) */}
        <nav className="hidden w-52 shrink-0 space-y-1 md:block">
          {portalNav.map((item) => (
            <PortalNavItem
              key={item.value}
              item={item}
              active={tab === item.value}
              badge={navBadge(item.value)}
              onClick={() => handleNav(item.value)}
            />
          ))}
        </nav>

        {partialFailed && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <p>{t('partialError')}</p>
            <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
              {t('partialRetry')}
            </Button>
          </div>
        )}
        <Tabs
          value={tab}
          onValueChange={(v) => {
            setTab(v);
            // Al abrir Mensajes se marcan leídos en el server → ocultamos el badge.
            if (v === 'mensajes') setUnreadMessages(0);
          }}
          className="pb-app-nav min-w-0 flex-1 md:pb-0"
        >
          <TabsContent value="inicio" className="space-y-6">
            <PendingSignatureCard session={session} onNavigate={handleNav} />
            <OverviewCard
              customerName={session.customerName}
              invoices={invoices}
              contracts={contracts ?? []}
              unreadMessages={unreadMessages}
              account={account}
              brandColor={session.brandColor ?? null}
              documentsPending={documentsPending}
              onNavigate={handleNav}
            />
            <CollectionsCard
              onLoadError={() => setPartialFailed(true)}
              session={session}
              onNavigate={handleNav}
            />
            <OffersCard session={session} onNavigate={handleNav} />
          </TabsContent>

          <TabsContent value="contratos" className="space-y-6">
            <PendingSignatureCard session={session} onNavigate={handleNav} />
            <SignedAnnexesCard session={session} />
            <ExtrasCard
              session={session}
              contracts={contracts ?? []}
              account={account}
              access={access ?? []}
              nightPass={nightPass}
              onNavigate={handleNav}
            />
            <RetentionOfferCard
              onLoadError={() => setPartialFailed(true)}
              session={session}
              onChanged={() => {
                void apiFetch<PortalContractDto[]>('/portal/me/contracts', {
                  headers: { Authorization: `Bearer ${session.accessToken}` },
                  requiresAuth: false,
                })
                  .then(setContracts)
                  .catch(() => {});
              }}
            />
            {contracts && contracts.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle>{tContracts('title')}</CardTitle>
                  <CardDescription>{tContracts('subtitle')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {contracts.map((c) => (
                    <div key={c.id} className="space-y-2 rounded-md border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="font-medium">
                            {c.unitCode} · {c.facilityName}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {c.contractNumber} ·{' '}
                            {tContracts('pricePerMonth', {
                              price: (c.effectivePriceWithVat ?? c.effectivePrice).toLocaleString(
                                intlLocaleForPortal(locale),
                                { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                              ),
                            })}
                            {c.status === 'ending' && c.endDate
                              ? tContracts('moveOutPlanned', {
                                  date: new Date(`${c.endDate}T12:00:00Z`).toLocaleDateString(
                                    intlLocaleForPortal(locale),
                                    { day: 'numeric', month: 'long', year: 'numeric' },
                                  ),
                                })
                              : ''}
                          </p>
                          {c.upcomingPrice && c.status !== 'ending' && (
                            <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
                              {tContracts('upcomingPrice', {
                                price: c.upcomingPrice.monthlyWithVat.toLocaleString(
                                  intlLocaleForPortal(locale),
                                  { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                                ),
                                date: new Date(
                                  `${c.upcomingPrice.date}T12:00:00Z`,
                                ).toLocaleDateString(intlLocaleForPortal(locale), {
                                  day: 'numeric',
                                  month: 'long',
                                  year: 'numeric',
                                }),
                              })}{' '}
                              {c.upcomingPrice.canLeaveWithoutNotice
                                ? tContracts('upcomingPriceLeave')
                                : ''}
                            </p>
                          )}
                        </div>
                        {c.preOpening && !c.preOpening.startedAt ? null : c.status === 'ending' ? (
                          <div className="flex items-center gap-2">
                            <Badge variant="secondary">{tContracts('moveOutRequested')}</Badge>
                            {c.moveOutEditable && (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setMoveOutChange(true);
                                    setMoveOutId(c.id);
                                  }}
                                >
                                  {tContracts('changeMoveOutDate')}
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={cancelingMoveOutId === c.id}
                                  onClick={() => void cancelMoveOut(c.id)}
                                >
                                  {cancelingMoveOutId === c.id ? (
                                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                                  ) : (
                                    <RefreshCw className="mr-1 h-4 w-4" />
                                  )}
                                  {confirmingMoveOutId === c.id
                                    ? tContracts('cancelMoveOutConfirm')
                                    : tContracts('cancelMoveOut')}
                                </Button>
                              </>
                            )}
                          </div>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setMoveOutChange(false);
                              setMoveOutId(c.id);
                            }}
                          >
                            <LogOut className="mr-1 h-4 w-4" /> {tContracts('requestMoveOut')}
                          </Button>
                        )}
                      </div>
                      {session && (
                        <PreOpeningNotice
                          session={session}
                          contract={c}
                          onCancelled={() =>
                            setContracts((prev) => (prev ?? []).filter((x) => x.id !== c.id))
                          }
                        />
                      )}
                      {session && (
                        <WithdrawalNotice
                          session={session}
                          contract={c}
                          onWithdrawn={() => {
                            setContracts((prev) => (prev ?? []).filter((x) => x.id !== c.id));
                            void reloadInvoices();
                          }}
                        />
                      )}
                      {c.overlocked && (
                        <div className="rounded-md border border-orange-300 bg-orange-50 px-3 py-2 text-xs text-orange-800 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-200">
                          {tContracts('overlockedWarning')}
                        </div>
                      )}
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {c.depositAmount > 0 && (
                          <span>
                            {tContracts('depositLine', {
                              amount: money(c.depositAmount),
                              status: depositLabel(
                                c.depositStatus === 'held' && !c.depositCollected
                                  ? 'none'
                                  : c.depositStatus,
                                tContracts,
                              ),
                            })}
                          </span>
                        )}
                        {c.insurancePlanName && (
                          <span>
                            {tContracts('insuranceLine', { name: c.insurancePlanName })}
                            {c.insurancePrice
                              ? tContracts('insurancePriceSuffix', {
                                  price: (
                                    c.insurancePriceWithVat ?? c.insurancePrice
                                  ).toLocaleString(intlLocaleForPortal(locale), {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }),
                                })
                              : ''}
                          </span>
                        )}
                        {c.freeMonthsRemaining > 0 && (
                          <span className="text-green-600">
                            {tContracts('freeMonthsRemaining', { count: c.freeMonthsRemaining })}
                          </span>
                        )}
                        {c.discountAmount > 0 && (
                          <span>
                            {tContracts('discountLine', { amount: money(c.discountAmount) })}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        <ContractDetailButton
                          session={session}
                          contract={c}
                          invoices={invoices}
                          onNavigate={handleNav}
                        />
                        <ContractTermsButton session={session} contractId={c.id} />
                        {c.hasSignedPdf && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void downloadContract(c.id)}
                          >
                            <Download className="mr-1 h-4 w-4" /> {tContracts('downloadContract')}
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {contracts && contracts.length === 0 && (
              <Card>
                <CardContent className="py-6 text-sm text-muted-foreground">
                  {tContracts('noActive')}
                </CardContent>
              </Card>
            )}

            <PastContractsCard session={session} />

            {session && contracts && contracts.length > 0 && (
              <InsuranceCard
                session={session}
                contracts={contracts}
                onContractsChange={setContracts}
              />
            )}
          </TabsContent>

          <TabsContent value="cambio" className="space-y-6">
            <UnitChangeCard
              session={session}
              contracts={contracts ?? []}
              requests={unitChanges ?? []}
              onCreated={(created) => setUnitChanges((prev) => [created, ...(prev ?? [])])}
              onUpdated={(updated) =>
                setUnitChanges((list) =>
                  (list ?? []).map((r) => (r.id === updated.id ? updated : r)),
                )
              }
              onCancelled={(id) =>
                setUnitChanges((list) =>
                  (list ?? []).map((r) =>
                    r.id === id ? { ...r, status: 'cancelled' as const } : r,
                  ),
                )
              }
            />
          </TabsContent>

          <TabsContent value="nuevo" className="space-y-6">
            <AdditionalUnitCard
              session={session}
              facilities={facilities}
              bookingUrl={account?.bookingUrl ?? null}
              hasUnit={(contracts ?? []).some(
                (c) => c.status === 'active' || c.status === 'ending',
              )}
            />
            <WaitlistCard session={session} />
          </TabsContent>

          <TabsContent value="facturas" className="space-y-6">
            {checking !== 'no' && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-md border bg-muted/30 p-3 text-sm"
              >
                {checking === 'yes' && <Loader2 className="h-4 w-4 animate-spin" />}
                {tInvoices(
                  checking === 'yes'
                    ? 'checkingPayment'
                    : checking === 'done'
                      ? 'paymentConfirmed'
                      : 'paymentStillPending',
                )}
              </div>
            )}

            <Card>
              <CardHeader>
                <CardTitle>{tInvoices('title')}</CardTitle>
              </CardHeader>
              <CardContent>
                {redsysEnabled &&
                  cardOnFileEnabled &&
                  invoices.some((i) => i.amountPending > 0) && (
                    <label className="mb-3 flex items-start gap-2 text-sm text-muted-foreground">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={saveCard}
                        onChange={(e) => setSaveCard(e.target.checked)}
                      />
                      {tInvoices('saveCard')}
                    </label>
                  )}
                <InvoicesList
                  invoices={invoices}
                  accessToken={session.accessToken}
                  canChargeAutomatically={canChargeAutomatically}
                  redsysEnabled={redsysEnabled}
                  hasSavedRedsysCard={
                    canChargeAutomatically &&
                    (paymentMethods ?? []).some((pm) => pm.isDefault && pm.gateway === 'redsys')
                  }
                  bizumEnabled={bizumEnabled}
                  saveCard={cardOnFileEnabled && saveCard}
                  payingId={payingId}
                  offlineOptions={offlineOptions}
                  demoCard={demoCard}
                  onDemoPaid={() => void reloadInvoices()}
                  onPay={(i, opts) => void handlePay(i, opts)}
                  onPayAll={(list) => void handlePayAll(list)}
                  onDownload={(id) => void downloadInvoicePdf(id)}
                  onTermsAccepted={() => void reloadInvoices()}
                />
              </CardContent>
            </Card>

            <AdvancePaymentCard
              onLoadError={() => setPartialFailed(true)}
              session={session}
              methods={[
                ...(canChargeAutomatically && (paymentMethods ?? []).some((pm) => pm.isDefault)
                  ? (['saved'] as const)
                  : []),
                ...(redsysEnabled ? (['card'] as const) : []),
                ...(bizumEnabled ? (['bizum'] as const) : []),
              ]}
              refreshKey={invoices.map((i) => `${i.id}:${i.amountPending}`).join()}
              onPay={payAdvance}
            />

            {payments.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Receipt className="h-5 w-5 text-muted-foreground" />{' '}
                    {tInvoices('paymentHistoryTitle')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="divide-y rounded-md border">
                    {payments.map((p) => (
                      <li
                        key={p.id}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <div>
                          <p className="font-medium tabular-nums">
                            {p.amount.toLocaleString(intlLocaleForPortal(locale), {
                              style: 'currency',
                              currency: p.currency || 'EUR',
                            })}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {paymentMethodLabel(p.methodType, tInvoices)}
                            {p.invoiceNumber
                              ? tInvoices('paymentInvoiceSuffix', { number: p.invoiceNumber })
                              : ''}
                            {` · ${new Date(p.paidAt ?? p.createdAt).toLocaleDateString(
                              intlLocaleForPortal(locale),
                            )}`}
                            {p.refundedAmount > 0
                              ? ` · ${tInvoices('refundedAmount', { amount: money(p.refundedAmount) })}`
                              : ''}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant={p.status === 'succeeded' ? 'secondary' : 'outline'}>
                            {paymentStatusLabel(p.status, tInvoices)}
                          </Badge>
                          {p.status !== 'failed' &&
                            p.status !== 'pending' &&
                            p.status !== 'processing' && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void downloadReceipt(p.id)}
                                aria-label={tInvoices('receipt')}
                              >
                                <Download className="h-4 w-4 sm:mr-1" />
                                <span className="hidden sm:inline">{tInvoices('receipt')}</span>
                              </Button>
                            )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            <AnnualInvoicesCard session={session} invoices={invoices} />

            <LegacyInvoicesCard onLoadError={() => setPartialFailed(true)} session={session} />

            {session && <ShopCard session={session} onPurchased={reloadInvoices} />}

            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle>{tInvoices('paymentMethodsTitle')}</CardTitle>
                  <CardDescription>{tInvoices('paymentMethodsSubtitle')}</CardDescription>
                </div>
                <div className="flex flex-wrap gap-2">
                  {goCardlessEnabled && (
                    <Button
                      onClick={() => void startGoCardless()}
                      disabled={gcPending}
                      variant="outline"
                    >
                      {gcPending ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      ) : (
                        <Landmark className="mr-1 h-4 w-4" />
                      )}
                      {tInvoices('directDebitGoCardless')}
                    </Button>
                  )}
                  {cardPaymentsEnabled && (
                    <Button
                      onClick={() => void openAddDialog()}
                      disabled={addPending}
                      variant="outline"
                    >
                      {addPending ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      ) : (
                        <Plus className="mr-1 h-4 w-4" />
                      )}
                      {tInvoices('addIbanOrCard')}
                    </Button>
                  )}
                </div>
              </CardHeader>
              <CardContent>
                {account?.sepaMandate && (
                  // Mandato SEPA firmado: sus recibos van en la remesa del negocio.
                  <div className="flex items-start gap-3 border-b py-3 first:pt-0 last:border-b-0">
                    <Landmark className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium">
                        {tInvoices('sepaMandateRow', { last4: account.sepaMandate.ibanLast4 })}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {tInvoices('mandateReference', {
                          reference: account.sepaMandate.reference,
                        })}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {tInvoices('sepaMandateNote')}
                      </p>
                    </div>
                  </div>
                )}
                {!paymentMethods?.length ? (
                  !account?.sepaMandate && (
                    <p className="text-sm text-muted-foreground">{tInvoices('noPaymentMethod')}</p>
                  )
                ) : (
                  <ul className="divide-y">
                    {paymentMethods.map((pm) => (
                      <li key={pm.id} className="flex items-center gap-3 py-3">
                        {pm.type === 'sepa_debit' ? (
                          <Landmark className="h-5 w-5 text-muted-foreground" />
                        ) : (
                          <CreditCard className="h-5 w-5 text-muted-foreground" />
                        )}
                        <div>
                          <p className="text-sm font-medium">
                            {pm.type === 'sepa_debit'
                              ? tInvoices('ibanLast4', { last4: pm.last4 ?? '????' })
                              : tInvoices('cardLast4', {
                                  brand: pm.brand ?? tInvoices('defaultCardBrand'),
                                  last4: pm.last4 ?? '????',
                                })}
                          </p>
                          {pm.type === 'sepa_debit' && pm.mandateReference && (
                            <p className="text-xs text-muted-foreground">
                              {tInvoices('mandateReference', { reference: pm.mandateReference })}
                            </p>
                          )}
                        </div>
                        {pm.isDefault ? (
                          <Badge variant="secondary">{tInvoices('default')}</Badge>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={pmBusy === pm.id}
                            onClick={() => void setDefaultPm(pm.id)}
                          >
                            {tInvoices('makeDefault')}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto text-destructive"
                          disabled={pmBusy === pm.id}
                          onClick={() =>
                            pmConfirm === pm.id ? void removePm(pm.id) : setPmConfirm(pm.id)
                          }
                        >
                          {pmConfirm === pm.id ? tInvoices('removeConfirm') : tInvoices('remove')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="accesos" className="space-y-6">
            {session && <DoorOpenCard session={session} />}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4" /> {tAccess('title')}
                </CardTitle>
                <CardDescription>{tAccess('subtitle')}</CardDescription>
              </CardHeader>
              <CardContent>
                {accessFailed && access === null ? (
                  <div className="space-y-2 text-sm">
                    <p className="text-muted-foreground">{tAccess('loadError')}</p>
                    <Button size="sm" variant="outline" onClick={() => void reloadAccess()}>
                      {tAccess('retry')}
                    </Button>
                  </div>
                ) : access === null ? (
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                ) : access.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{tAccess('noCredentials')}</p>
                ) : (
                  <ul className="grid gap-4 sm:grid-cols-2">
                    {access.map((c) => (
                      <AccessCredentialItem
                        key={c.id}
                        credential={c}
                        regenerating={regeneratingId === c.id}
                        onRegenerate={() => void regenerateAccess(c.id)}
                        onRemove={() => void removeAccess(c.id)}
                        onPay={() => handleNav('facturas')}
                      />
                    ))}
                  </ul>
                )}
                {access !== null && hasStartedContract && (
                  <div className="mt-4">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={addingAccess}
                      onClick={() => {
                        setExtraAccessLabel('');
                        setExtraAccessOpen(true);
                      }}
                    >
                      {addingAccess ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      ) : (
                        <Plus className="mr-1 h-4 w-4" />
                      )}
                      {tAccess('addAccess')}
                    </Button>
                  </div>
                )}
                <div className="mt-3">
                  <NightAccessCard
                    session={session}
                    facilities={facilities}
                    refreshKey={passRefresh}
                    canBuy={!!nightPass?.enabled}
                  />
                </div>
                {nightPass?.enabled && (
                  <div className="mt-3 rounded-md border bg-muted/30 p-3">
                    <p className="text-sm font-medium">{tAccess('nightPassTitle')}</p>
                    <p className="mb-2 text-xs text-muted-foreground">
                      {tAccess('nightPassDescription')}
                    </p>
                    <Button
                      size="sm"
                      disabled={buyingPass}
                      onClick={() => setNightPassConfirmOpen(true)}
                    >
                      {buyingPass && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                      {tAccess('buyNightPass', {
                        price: nightPass.price.toLocaleString(intlLocaleForPortal(locale), {
                          style: 'currency',
                          currency: 'EUR',
                        }),
                      })}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>

            {hasStartedContract && <VisitorsCard session={session} facilities={facilities} />}
            {session && (
              <AccessHelp
                session={session}
                onSent={(incident) =>
                  setIncidents((prev) => [
                    incident,
                    ...(prev ?? []).filter((x) => x.id !== incident.id),
                  ])
                }
              />
            )}
            <AccessLogsCard session={session} />
          </TabsContent>

          <TabsContent value="mensajes" className="space-y-6">
            {session && (
              <PortalAiChatCard
                session={session}
                onHandoff={(question) => setChatDraft((d) => ({ ...d, text: question }))}
              />
            )}
            {session && (
              <ChatCard session={session} draft={chatDraft} onDraftChange={setChatDraft} />
            )}
            {session && <NoticesCard session={session} />}
          </TabsContent>

          <TabsContent value="incidencias" className="space-y-6">
            {session && <FacilityNotices session={session} />}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Wrench className="h-4 w-4" /> {tIncidents('title')}
                </CardTitle>
                <CardDescription>{tIncidents('subtitle')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <input
                  value={incidentTitle}
                  onChange={(e) => setIncidentTitle(e.target.value)}
                  placeholder={tIncidents('titlePlaceholder')}
                  maxLength={160}
                  className="w-full rounded-md border bg-background px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-ring sm:text-sm"
                />
                <textarea
                  value={incidentDesc}
                  onChange={(e) => setIncidentDesc(e.target.value)}
                  placeholder={tIncidents('detailsPlaceholder')}
                  maxLength={2000}
                  rows={3}
                  className="w-full rounded-md border bg-background px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-ring sm:text-sm"
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-sm">
                    <span className="text-muted-foreground">{tIncidents('category')}</span>
                    <select
                      value={incidentCategory}
                      onChange={(e) => setIncidentCategory(e.target.value)}
                      className="w-full rounded-md border bg-background px-3 py-2 text-base sm:text-sm"
                    >
                      {PORTAL_INCIDENT_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {tIncidents(`categories.${c}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(contracts ?? []).length > 1 && (
                    <label className="space-y-1 text-sm">
                      <span className="text-muted-foreground">{tIncidents('whichUnit')}</span>
                      <select
                        value={incidentContract}
                        onChange={(e) => setIncidentContract(e.target.value)}
                        className="w-full rounded-md border bg-background px-3 py-2 text-base sm:text-sm"
                      >
                        <option value="">{tIncidents('anyUnit')}</option>
                        {(contracts ?? []).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.unitCode} · {c.facilityName}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
                <AttachmentPicker
                  files={incidentPhotos}
                  onChange={(f) => setIncidentPhotos(f.slice(0, 4))}
                  disabled={reportingIncident}
                  label={tIncidents('attach')}
                  texts={{ wrongType: tIncidents('attachType'), tooBig: tIncidents('attachSize') }}
                />
                <Button
                  onClick={reportIncident}
                  disabled={reportingIncident || incidentTitle.trim().length < 3}
                >
                  {reportingIncident ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="mr-1 h-4 w-4" />
                  )}
                  {tIncidents('submit')}
                </Button>

                {session && (
                  <IncidentList
                    session={session}
                    incidents={incidents ?? []}
                    onChange={(updated) =>
                      setIncidents((prev) =>
                        (prev ?? []).map((x) => (x.id === updated.id ? updated : x)),
                      )
                    }
                  />
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="local" className="space-y-6">
            {facilities.map((f) => (
              <FacilityInfoCard key={f.id} facility={f} />
            ))}
            {facilities.length === 0 && (
              <Card>
                <CardContent className="space-y-3 pt-6 text-sm text-muted-foreground">
                  {facilitiesState === 'loading' ? (
                    <Loader2 className="size-5 animate-spin" />
                  ) : facilitiesState === 'failed' ? (
                    <>
                      <p>{t('facility.loadError')}</p>
                      <Button size="sm" variant="outline" onClick={loadFacilities}>
                        {t('facility.retry')}
                      </Button>
                    </>
                  ) : (
                    <p>{t('facility.none')}</p>
                  )}
                </CardContent>
              </Card>
            )}

            {session && <FaqCard session={session} />}
          </TabsContent>

          <TabsContent value="datos" className="space-y-6">
            <ProfileCard
              session={session}
              onNameChanged={(customerName) => {
                const renamed = { ...session, customerName };
                storePortalSession(renamed);
                setSession(renamed);
              }}
              onSessionRenewed={(renewed) => {
                storePortalSession(renewed);
                setSession(renewed);
              }}
            />

            <DocumentsCard session={session} />

            <PreferencesCard session={session} />

            {referrals?.enabled && referrals.referralCode && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Gift className="h-4 w-4" /> {tReferrals('title')}
                  </CardTitle>
                  <CardDescription>{tReferrals('subtitle')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md border bg-muted/40 px-3 py-2 font-mono text-lg tracking-widest">
                      {referrals.referralCode}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        void navigator.clipboard?.writeText(referrals.referralCode ?? '');
                        toast.success(tReferrals('copied'));
                      }}
                    >
                      {tReferrals('copy')}
                    </Button>
                  </div>
                  {(referrals.reward || referrals.friendReward) && (
                    <ul className="space-y-0.5 text-sm text-muted-foreground">
                      {referrals.reward && (
                        <li>
                          {referrals.reward.type === 'percentage'
                            ? tReferrals('youGetPercent', { value: referrals.reward.value })
                            : tReferrals('youGetFixed', {
                                amount: referrals.reward.value.toLocaleString(
                                  intlLocaleForPortal(locale),
                                  {
                                    style: 'currency',
                                    currency: 'EUR',
                                  },
                                ),
                              })}
                        </li>
                      )}
                      {referrals.friendReward && (
                        <li>
                          {referrals.friendReward.type === 'percentage'
                            ? tReferrals('friendGetsPercent', {
                                value: referrals.friendReward.value,
                              })
                            : tReferrals('friendGetsFixed', {
                                amount: referrals.friendReward.value.toLocaleString(
                                  intlLocaleForPortal(locale),
                                  {
                                    style: 'currency',
                                    currency: 'EUR',
                                  },
                                ),
                              })}
                        </li>
                      )}
                    </ul>
                  )}
                  {referrals.shareUrl && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void navigator.clipboard?.writeText(referrals.shareUrl ?? '');
                          toast.success(tReferrals('linkCopied'));
                        }}
                      >
                        {tReferrals('copyLink')}
                      </Button>
                      <Button variant="outline" size="sm" asChild>
                        <a
                          href={`https://wa.me/?text=${encodeURIComponent(
                            `${tReferrals(
                              referrals.friendReward ? 'shareTextFriend' : 'shareText',
                              {
                                business: session.tenantName,
                              },
                            )} ${referrals.shareUrl}`,
                          )}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {tReferrals('whatsapp')}
                        </a>
                      </Button>
                    </div>
                  )}
                  {referrals.rewards.length > 0 && (
                    <div className="text-sm">
                      {tReferrals('rewardsLabel')}
                      <ul className="mt-1 space-y-0.5">
                        {referrals.rewards.map((rw, i) => (
                          <li key={i}>
                            {rw.code ? (
                              <span className="font-mono text-xs">{rw.code}</span>
                            ) : (
                              <>
                                {rw.type === 'percentage'
                                  ? tReferrals('rewardPercent', { value: rw.value })
                                  : tReferrals('rewardFixed', {
                                      amount: rw.value.toLocaleString(intlLocaleForPortal(locale), {
                                        style: 'currency',
                                        currency: 'EUR',
                                      }),
                                    })}{' '}
                                <span className="text-muted-foreground">
                                  {rw.appliedAt
                                    ? rw.invoiceNumber
                                      ? tReferrals('rewardApplied', { invoice: rw.invoiceNumber })
                                      : tReferrals('rewardAppliedNoInvoice')
                                    : rw.type === 'fixed' && rw.appliedAmount > 0
                                      ? tReferrals('rewardPartial', {
                                          amount: rw.appliedAmount.toLocaleString(
                                            intlLocaleForPortal(locale),
                                            { style: 'currency', currency: 'EUR' },
                                          ),
                                        })
                                      : tReferrals('rewardPending')}
                                </span>
                              </>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {referrals.referrals.length > 0 && (
                    <ul className="text-sm text-muted-foreground">
                      {referrals.referrals.map((r, i) => (
                        <li key={i}>
                          {r.referredName} —{' '}
                          {r.status === 'converted'
                            ? tReferrals('statusConverted')
                            : r.status === 'cancelled'
                              ? tReferrals('statusCancelled')
                              : tReferrals('statusPending')}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            )}

            {pushKey && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Bell className="h-4 w-4" /> {tPush('title')}
                  </CardTitle>
                  <CardDescription>{tPush('subtitle')}</CardDescription>
                </CardHeader>
                <CardContent>
                  {pushEnabled ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-emerald-600">{tPush('enabled')}</p>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pushBusy}
                        onClick={() => void disablePush()}
                      >
                        {tPush('disable')}
                      </Button>
                    </div>
                  ) : (
                    <Button onClick={enablePush} disabled={pushBusy} variant="outline">
                      {pushBusy ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      ) : (
                        <Bell className="mr-1 h-4 w-4" />
                      )}
                      {tPush('enable')}
                    </Button>
                  )}
                </CardContent>
              </Card>
            )}
          </TabsContent>
        </Tabs>
      </div>

      {/* Barra de navegación inferior (móvil): principales + «Más» */}
      <nav className="pb-safe fixed inset-x-0 bottom-0 z-40 flex border-t border-border bg-background/95 backdrop-blur md:hidden">
        {portalPrimary.map((item) => (
          <PortalBottomItem
            key={item.value}
            item={item}
            active={tab === item.value}
            badge={navBadge(item.value)}
            onClick={() => handleNav(item.value)}
          />
        ))}
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          className="relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] text-muted-foreground"
        >
          <MoreHorizontal className="size-5" />
          {tNav('more')}
          {moreBadgeTotal > 0 && (
            <span className="absolute right-2 top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-medium text-white ring-2 ring-background">
              {moreBadgeTotal}
            </span>
          )}
        </button>
      </nav>

      {/* Cajón «Más» (móvil): el resto de secciones */}
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent side="bottom" className="rounded-t-xl">
          <SheetTitle className="mb-2">{t('nav.moreOptions')}</SheetTitle>
          <div className="grid grid-cols-3 gap-2 pb-[calc(1rem_+_env(safe-area-inset-bottom))]">
            {portalMore.map((item) => {
              const Icon = item.icon;
              const b = navBadge(item.value);
              return (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => handleNav(item.value)}
                  className={`relative flex flex-col items-center gap-1 rounded-lg border p-3 text-xs ${
                    tab === item.value ? 'border-primary bg-accent' : 'border-border'
                  }`}
                >
                  <Icon className="size-5" />
                  <span className="text-center leading-tight">{item.label}</span>
                  {b && b.count > 0 && (
                    <span
                      className={`absolute right-2 top-2 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-medium text-white ring-2 ring-background ${b.color}`}
                    >
                      {b.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </SheetContent>
      </Sheet>

      {moveOutId && (
        <MoveOutDialog
          session={session}
          contract={contracts?.find((c) => c.id === moveOutId) ?? null}
          change={moveOutChange}
          onClose={() => {
            setMoveOutId(null);
            setMoveOutChange(false);
          }}
          onConfirm={(endDate) => requestMoveOut(moveOutId, endDate)}
        />
      )}

      {/* Acceso adicional (antes window.prompt). */}
      <Dialog open={extraAccessOpen} onOpenChange={(o) => !o && setExtraAccessOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{tAccess('extraAccessDialogTitle')}</DialogTitle>
            <DialogDescription>{tAccess('extraAccessDialogDescription')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="extra-access-label">
              {tAccess('labelField')}
            </label>
            <Input
              id="extra-access-label"
              value={extraAccessLabel}
              maxLength={60}
              placeholder={tAccess('labelPlaceholder')}
              onChange={(e) => setExtraAccessLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !addingAccess && extraAccessLabel.trim())
                  void submitExtraAccess();
              }}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="col-span-2 space-y-1 text-sm">
              <span className="font-medium">{tAccess('expiresField')}</span>
              <Input
                type="date"
                value={extraAccessExpires}
                onChange={(e) => setExtraAccessExpires(e.target.value)}
                className="text-base sm:text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <span className="font-medium">{tAccess('fromField')}</span>
              <Input
                type="time"
                value={extraAccessFrom}
                onChange={(e) => setExtraAccessFrom(e.target.value)}
                className="text-base sm:text-sm"
              />
            </label>
            <label className="space-y-1 text-sm">
              <span className="font-medium">{tAccess('toField')}</span>
              <Input
                type="time"
                value={extraAccessTo}
                onChange={(e) => setExtraAccessTo(e.target.value)}
                className="text-base sm:text-sm"
              />
            </label>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setExtraAccessOpen(false)}>
              {tAccess('cancel')}
            </Button>
            <Button
              onClick={() => void submitExtraAccess()}
              disabled={addingAccess || extraAccessLabel.trim().length === 0}
            >
              {addingAccess && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {tAccess('createAccess')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Confirmación de compra del pase nocturno (antes window.confirm). */}
      <Dialog
        open={nightPassConfirmOpen}
        onOpenChange={(o) => !o && setNightPassConfirmOpen(false)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{tAccess('nightPassConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {nightPass
                ? tAccess('nightPassConfirmDescription', {
                    price: nightPass.price.toLocaleString(intlLocaleForPortal(locale), {
                      style: 'currency',
                      currency: 'EUR',
                    }),
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          {nightPass && nightPass.facilities.length > 1 && (
            <div className="space-y-1">
              <label htmlFor="night-pass-facility" className="text-sm font-medium">
                {tAccess('nightPassFacility')}
              </label>
              <select
                id="night-pass-facility"
                value={nightPassFacility}
                onChange={(e) => setNightPassFacility(e.target.value)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:text-sm"
              >
                <option value="">{tAccess('nightPassChooseFacility')}</option>
                {nightPass.facilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">{tAccess('nightPassFacilityHint')}</p>
            </div>
          )}
          {nightPass && nightPass.facilities.length === 1 && (
            <p className="text-sm text-muted-foreground">
              {tAccess('nightPassForFacility', { name: nightPass.facilities[0]!.name })}
            </p>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setNightPassConfirmOpen(false)}>
              {tAccess('cancel')}
            </Button>
            <Button onClick={() => void buyNightPass()} disabled={buyingPass}>
              {buyingPass && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {tAccess('buyAndPay')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) {
            setSetupIntent(null);
            payAfterAdd.current = null;
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{tInvoices('addDialogTitle')}</DialogTitle>
            <DialogDescription>{tInvoices('addDialogDescription')}</DialogDescription>
          </DialogHeader>
          {setupIntent && (
            <StripeSetupForm
              clientSecret={setupIntent.clientSecret}
              publishableKey={setupIntent.publishableKey}
              stripeAccount={setupIntent.stripeAccount}
              onConfirmed={registerPaymentMethod}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function PortalConsumePage() {
  return (
    <Suspense fallback={null}>
      <PortalConsumeContent />
    </Suspense>
  );
}

function MoveOutDialog({
  session,
  contract,
  change = false,
  onClose,
  onConfirm,
}: {
  session: PortalSessionDto;
  contract: PortalContractDto | null;
  /** Cambia la fecha de una baja ya pedida. */
  change?: boolean;
  onClose: () => void;
  onConfirm: (endDate: string) => Promise<void>;
}) {
  const t = useTranslations('portal.consume.contracts.moveOutDialog');
  const { locale } = usePortalLocale();
  const notice = contract?.cancellationNoticeDays ?? 15;
  const endOfMonth = contract?.moveOutEndOfMonth ?? false;
  // Fecha local (no UTC): entre las 00:00 y las 02:00 toISOString da la de ayer.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate(),
  ).padStart(2, '0')}`;
  // Ante una subida anunciada puede irse antes sin preaviso (condición 4 del contrato).
  const noNoticeUntil = contract?.upcomingPrice?.canLeaveWithoutNotice
    ? contract.upcomingPrice.date
    : null;
  // A final de mes: el último día del mes en que se cumple el preaviso (o uno posterior).
  const earliest = noNoticeUntil
    ? endOfMonth
      ? monthEndOf(today)
      : today
    : earliestMoveOutDate({ today, noticeDays: notice, endOfMonth });
  // Con la baja ya pedida puede alargarla desde su fecha, sin volver a avisar.
  const current =
    change && contract?.endDate && contract.endDate >= today ? contract.endDate : null;
  const minDate = current && current < earliest ? current : earliest;
  const maxDate = latestMoveOutDate({ today, noticeDays: notice, endOfMonth });
  const monthEnds = endOfMonth ? monthEndsFrom(minDate, 9).filter((d) => d <= maxDate) : [];
  const [sending, setSending] = useState(false);
  const initial =
    change && contract?.endDate && contract.endDate >= minDate ? contract.endDate : minDate;
  const [endDate, setEndDate] = useState(
    endOfMonth
      ? monthEnds.includes(monthEndOf(initial))
        ? monthEndOf(initial)
        : minDate
      : initial,
  );
  const longDate = (ymd: string) =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString(intlLocaleForPortal(locale), {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });

  return (
    <Dialog open={!!contract} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{change ? t('changeTitle') : t('title')}</DialogTitle>
          <DialogDescription>
            {contract ? `${contract.unitCode} · ${contract.facilityName}. ` : ''}
            {noNoticeUntil
              ? t('noNotice', { date: longDate(noNoticeUntil) })
              : t(endOfMonth ? 'descriptionEndOfMonth' : 'description', {
                  days: notice,
                  minDate: longDate(minDate),
                })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="moveout-date">
            {endOfMonth ? t('endOfMonthLabel') : t('dateLabel')}
          </label>
          {endOfMonth ? (
            <select
              id="moveout-date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm sm:text-sm"
            >
              {monthEnds.map((d) => (
                <option key={d} value={d}>
                  {longDate(d)}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="moveout-date"
              type="date"
              min={minDate}
              max={maxDate}
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm sm:text-sm"
            />
          )}
        </div>
        {contract && endDate >= minDate && endDate <= maxDate && (
          <MoveOutPreview session={session} contractId={contract.id} endDate={endDate} />
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            onClick={() => {
              setSending(true);
              void onConfirm(endDate).finally(() => setSending(false));
            }}
            disabled={sending || !endDate || endDate < minDate || endDate > maxDate}
          >
            {sending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t('confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
