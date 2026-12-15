'use client';

import { ArrowDown, ArrowUp, Columns3, Download, Loader2, Plus, Save, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { NewTenantDialog } from './new-tenant-dialog';
import { TenantsBulkBar } from './tenants-bulk-bar';
import { WebIndexingPreviewDialog } from './web-indexing-preview-dialog';

import type { AdminTenantOverviewDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { churnReasonLabel } from '@/lib/admin/churn';
import { useAdminTenantsOverview } from '@/lib/admin/hooks';
import { tenantStatusLabel } from '@/lib/admin/labels';
import { useDeleteView, useSaveView, useSavedViews } from '@/lib/admin/tenant-tools-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { downloadCsv } from '@/lib/csv';

type Row = AdminTenantOverviewDto;

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  trial: 'secondary',
  active: 'default',
  suspended: 'destructive',
  cancelled: 'outline',
};

/** Una cuenta activa sin pagar (prueba o plan gratuito terminados): solo lectura. */
function isReadOnly(t: { status: string; subscriptionStatus: string | null }): boolean {
  return t.status === 'active' && t.subscriptionStatus === 'expired';
}

/** Baja: cancelado, anonimizado o suspendido por un motivo que no es el impago. */
function isChurned(t: Row): boolean {
  return (
    t.anonymized ||
    t.status === 'cancelled' ||
    (t.status === 'suspended' && !!t.churnReason && t.churnReason !== 'nonpayment')
  );
}

/** Estado de la fila: una cuenta activa sin pagar (prueba o plan gratuito terminados) va aparte. */
function rowStatusLabel(t: {
  status: string;
  subscriptionStatus: string | null;
  anonymized?: boolean;
}): string {
  if (t.anonymized) return 'Anonimizado';
  return isReadOnly(t) ? 'Solo lectura' : tenantStatusLabel(t.status);
}
function rowStatusVariant(t: {
  status: string;
  subscriptionStatus: string | null;
}): 'default' | 'secondary' | 'destructive' | 'outline' {
  return t.status === 'active' && t.subscriptionStatus === 'expired'
    ? 'outline'
    : (STATUS_VARIANT[t.status] ?? 'secondary');
}

const MODE_LABEL: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'SEPA',
  redsys: 'Tarjeta (Redsys)',
  manual: 'Manual',
};

const HEALTH: Record<string, { label: string; className: string }> = {
  healthy: {
    label: 'Sana',
    className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  },
  warm: {
    label: 'Tibia',
    className: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  },
  at_risk: {
    label: 'En riesgo',
    className: 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300',
  },
  dormant: {
    label: 'Dormida',
    className: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  },
};

/** Columnas opcionales (las fijas son tenant y estado). */
const COLUMNS = [
  { key: 'plan', label: 'Plan y cobro' },
  { key: 'monthly', label: 'Aporta/mes (sin IVA)' },
  { key: 'addons', label: 'Extras' },
  { key: 'nextCharge', label: 'Próximo cobro / deuda' },
  { key: 'health', label: 'Salud' },
  { key: 'lastLogin', label: 'Último acceso' },
  { key: 'followup', label: 'Seguimiento' },
  { key: 'usage', label: 'Uso' },
  { key: 'owner', label: 'Propietario' },
  { key: 'created', label: 'Alta' },
  { key: 'churn', label: 'Baja (fecha y motivo)' },
] as const;
type ColumnKey = (typeof COLUMNS)[number]['key'];
const DEFAULT_COLUMNS: ColumnKey[] = [
  'plan',
  'monthly',
  'addons',
  'nextCharge',
  'health',
  'lastLogin',
  'followup',
];

type SortKey =
  | 'name'
  | 'monthly'
  | 'nextCharge'
  | 'health'
  | 'lastLogin'
  | 'followup'
  | 'created'
  | 'churn';

interface Filters {
  search: string;
  status: string;
  plan: string;
  mode: string;
  addon: string;
  addonHas: 'has' | 'lacks';
  health: string;
  tag: string;
  overdue: boolean;
  trialSoon: boolean;
  noAddons: boolean;
  /** Prueba o plan terminados sin pagar (panel en solo lectura). */
  readOnly: boolean;
  /** Sin acceso del equipo en N días (0 = sin filtro). */
  noLoginDays: number;
}

const EMPTY: Filters = {
  search: '',
  status: 'all',
  plan: 'all',
  mode: 'all',
  addon: 'all',
  addonHas: 'has',
  health: 'all',
  tag: 'all',
  overdue: false,
  trialSoon: false,
  noAddons: false,
  readOnly: false,
  noLoginDays: 0,
};

interface View {
  name: string;
  filters: Filters;
  columns?: ColumnKey[] | null;
  sort?: { key: SortKey; dir: 1 | -1 } | null;
}

const PRESET_VIEWS: View[] = [
  { name: 'Con deuda', filters: { ...EMPTY, overdue: true } },
  { name: 'Pruebas que acaban esta semana', filters: { ...EMPTY, trialSoon: true } },
  { name: 'Pagan por SEPA', filters: { ...EMPTY, mode: 'sepa' } },
  { name: 'Activos sin extras', filters: { ...EMPTY, status: 'active', noAddons: true } },
  { name: 'En riesgo o dormidos', filters: { ...EMPTY, health: 'risk' } },
];

const VIEWS_KEY = 'storageos.admin.tenantViews';
const COLUMNS_KEY = 'storageos.admin.tenantColumns';
const DAY = 86_400_000;

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeStorage(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* sin almacenamiento: no se guarda */
  }
}

const eur = (n: number) =>
  n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('es-ES') : '—');
function daysAgo(iso: string | null): number | null {
  return iso ? Math.floor((Date.now() - new Date(iso).getTime()) / DAY) : null;
}

function matches(t: Row, f: Filters): boolean {
  const q = f.search.trim().toLowerCase();
  if (
    q &&
    ![
      t.name,
      t.slug,
      t.ownerEmail ?? '',
      t.ownerPhone ?? '',
      t.taxId ?? '',
      t.billingEmail ?? '',
      ...t.tags,
    ].some((v) => v.toLowerCase().includes(q))
  ) {
    return false;
  }
  if (f.status !== 'all' && t.status !== f.status) return false;
  if (f.plan !== 'all' && t.planSlug !== f.plan) return false;
  if (f.mode !== 'all') {
    if (f.mode === 'exempt' ? !t.billingExempt : t.billingMode !== f.mode || t.billingExempt) {
      return false;
    }
  }
  if (f.addon !== 'all') {
    const has = t.addons.some((a) => a.slug === f.addon && !a.suspended);
    if (f.addonHas === 'has' ? !has : has) return false;
  }
  if (f.health !== 'all') {
    // La salud solo compara a los que pagan: en prueba la puntuación es de
    // activación (otra escala) y llenaría «En riesgo» de pruebas recién creadas.
    if (t.healthKind !== 'health') return false;
    if (f.health === 'risk') {
      if (t.healthLevel !== 'at_risk' && t.healthLevel !== 'dormant') return false;
    } else if (t.healthLevel !== f.health) return false;
  }
  if (f.tag !== 'all' && !t.tags.includes(f.tag)) return false;
  if (f.overdue && !t.overdueSince) return false;
  if (f.trialSoon) {
    if (t.status !== 'trial' || !t.trialEndsAt) return false;
    const left = new Date(t.trialEndsAt).getTime() - Date.now();
    if (left > 7 * DAY) return false;
  }
  if (f.noAddons && t.addons.some((a) => !a.suspended)) return false;
  if (f.readOnly && !isReadOnly(t)) return false;
  if (f.noLoginDays > 0) {
    const ago = daysAgo(t.lastTeamLoginAt);
    if (ago !== null && ago < f.noLoginDays) return false;
  }
  return true;
}

function sortValue(t: Row, key: SortKey): number | string {
  switch (key) {
    case 'name':
      return t.name.toLowerCase();
    case 'monthly':
      return t.monthly;
    case 'nextCharge':
      return t.overdueSince
        ? new Date(t.overdueSince).getTime() - 1e13
        : t.nextChargeAt
          ? new Date(t.nextChargeAt).getTime()
          : Number.MAX_SAFE_INTEGER;
    case 'health':
      // Las pruebas (activación) van detrás de los clientes.
      return t.healthKind === 'health' ? (t.healthScore ?? 999) : 1000 + (t.healthScore ?? 0);
    case 'lastLogin':
      return t.lastTeamLoginAt ? new Date(t.lastTeamLoginAt).getTime() : 0;
    case 'followup':
      return t.nextFollowup ? new Date(t.nextFollowup.dueDate).getTime() : Number.MAX_SAFE_INTEGER;
    case 'created':
      return new Date(t.createdAt).getTime();
    case 'churn':
      return t.canceledAt ? new Date(t.canceledAt).getTime() : 0;
  }
}

/**
 * Tenants del panel super admin: una fila por tenant con lo que aporta, sus
 * extras, el próximo cobro o la deuda, la salud, el último acceso del equipo y
 * el siguiente seguimiento. Filtros, orden y columnas en el navegador; vistas
 * guardadas en este navegador.
 */
export default function AdminTenantsPage() {
  const overview = useAdminTenantsOverview();
  const ask = useConfirm();
  const canEdit = useIsSuperadmin();
  const [newOpen, setNewOpen] = useState(false);
  const [indexOpen, setIndexOpen] = useState(false);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  // `?plan=<slug>` (desde Planes) abre la lista filtrada por ese plan.
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const plan = query.get('plan');
    const status = query.get('status');
    if (plan) setFilters((f) => ({ ...f, plan }));
    if (status) setFilters((f) => ({ ...f, status }));
    if (query.get('sort') === 'created') setSort({ key: 'created', dir: -1 });
  }, []);
  // Por defecto, los de peor salud primero (los que piden atención).
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'health', dir: 1 });
  const [columns, setColumns] = useState<ColumnKey[]>(DEFAULT_COLUMNS);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Pestaña: los clientes de ahora o las bajas (canceladas, anonimizadas…).
  const [tab, setTab] = useState<'live' | 'churned'>('live');
  // Vistas guardadas en el servidor (las ve el mismo super admin en cualquier navegador).
  const savedViews = useSavedViews();
  const saveViewMut = useSaveView();
  const deleteViewMut = useDeleteView();
  const views = savedViews.data ?? [];

  useEffect(() => {
    setColumns(readStorage<ColumnKey[]>(COLUMNS_KEY, DEFAULT_COLUMNS));
  }, []);

  // Las vistas que había en este navegador pasan al servidor una sola vez.
  const migrated = useRef(false);
  useEffect(() => {
    if (migrated.current || !savedViews.data) return;
    migrated.current = true;
    const local = readStorage<View[]>(VIEWS_KEY, []);
    if (local.length === 0) return;
    void Promise.all(
      local.map((v) =>
        saveViewMut.mutateAsync({
          name: v.name,
          filters: v.filters as unknown as Record<string, unknown>,
        }),
      ),
    )
      .then(() => {
        try {
          localStorage.removeItem(VIEWS_KEY);
        } catch {
          /* sin almacenamiento */
        }
      })
      .catch(() => undefined);
  }, [savedViews.data, saveViewMut]);

  const all = useMemo(() => overview.data ?? [], [overview.data]);
  const planOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of all) if (t.planSlug) m.set(t.planSlug, t.planName ?? t.planSlug);
    return [...m.entries()];
  }, [all]);
  const addonOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of all) for (const a of t.addons) m.set(a.slug, a.name);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [all]);
  const tagOptions = useMemo(() => [...new Set(all.flatMap((t) => t.tags))].sort(), [all]);

  const churnedCount = useMemo(() => all.filter(isChurned).length, [all]);
  const rows = useMemo(() => {
    const list = all.filter(
      (t) => (tab === 'churned' ? isChurned(t) : !isChurned(t)) && matches(t, filters),
    );
    return list.sort((a, b) => {
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      return (va < vb ? -1 : va > vb ? 1 : 0) * sort.dir;
    });
  }, [all, filters, sort, tab]);

  // Al cambiar el filtro, la selección anterior deja de tener sentido.
  useEffect(() => setSelected(new Set()), [filters]);

  if (overview.isError) return <AdminError onRetry={() => void overview.refetch()} />;

  const totals = {
    // Solo lo que se cobra de verdad: tenants activos (no pruebas ni suspendidos).
    monthly: rows.filter((t) => t.status === 'active').reduce((s, t) => s + t.monthly, 0),
    overdue: rows.filter((t) => t.overdueSince).length,
  };
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) =>
    setFilters((f) => ({ ...f, [k]: v }));
  // En «Bajas» se ve siempre la fecha y el motivo.
  const show = (k: ColumnKey) => columns.includes(k) || (k === 'churn' && tab === 'churned');
  const allSelected = rows.length > 0 && rows.every((t) => selected.has(t.id));
  const activeFilters = JSON.stringify(filters) !== JSON.stringify(EMPTY);

  function toggleSort(key: SortKey) {
    setSort((s) =>
      s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === 'name' ? 1 : -1 },
    );
  }
  function toggleColumn(k: ColumnKey) {
    const next = show(k) ? columns.filter((c) => c !== k) : [...columns, k];
    setColumns(next);
    writeStorage(COLUMNS_KEY, next);
  }
  async function saveView() {
    const res = await ask({
      title: 'Guardar vista',
      description:
        'Se guarda con los filtros, las columnas y el orden actuales, y la verás en cualquier navegador.',
      input: { label: 'Nombre de la vista', placeholder: 'p. ej. Candidatos a WhatsApp' },
      confirmLabel: 'Guardar',
    });
    const name = res ? res.value : '';
    if (!name?.trim()) return;
    try {
      await saveViewMut.mutateAsync({
        name: name.trim(),
        filters: filters as unknown as Record<string, unknown>,
        columns,
        sort,
      });
      toast.success('Vista guardada.');
    } catch {
      toast.error('No se pudo guardar la vista.');
    }
  }
  function deleteView(id: string) {
    deleteViewMut.mutate(id);
  }
  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function exportCsv() {
    downloadCsv('tenants.csv', [
      [
        'Nombre',
        'Slug',
        'Estado',
        'Plan',
        'Modo de cobro',
        'Exenta',
        'Aporta/mes (sin IVA)',
        'Pagaría/mes en prueba (sin IVA)',
        'Extras',
        'Próximo cobro',
        'Debe desde',
        'Salud',
        'Último acceso',
        'Seguimiento',
        'Locales',
        'Trasteros',
        'Contratos activos',
        'Email propietario',
        'Teléfono propietario',
        'NIF',
        'Email de facturación',
        'Alta',
        'Fin prueba',
        'Etiquetas',
        'Baja',
        'Motivo de baja',
      ],
      ...rows.map((t) => [
        t.name,
        t.slug,
        rowStatusLabel(t),
        t.planName ?? '',
        t.billingMode ? (MODE_LABEL[t.billingMode] ?? t.billingMode) : '',
        t.billingExempt ? 'Sí' : 'No',
        t.monthly.toFixed(2).replace('.', ','),
        t.wouldPay !== null ? t.wouldPay.toFixed(2).replace('.', ',') : '',
        t.addons.map((a) => (a.suspended ? `${a.name} (suspendido)` : a.name)).join(', '),
        day(t.nextChargeAt),
        t.overdueSince ? day(t.overdueSince) : '',
        t.healthScore ?? '',
        day(t.lastTeamLoginAt),
        t.nextFollowup ? `${day(t.nextFollowup.dueDate)} ${t.nextFollowup.title}` : '',
        t.facilities,
        t.units,
        t.activeContracts,
        t.ownerEmail ?? '',
        t.ownerPhone ?? '',
        t.taxId ?? '',
        t.billingEmail ?? '',
        day(t.createdAt),
        day(t.trialEndsAt),
        t.tags.join(', '),
        t.canceledAt ? day(t.canceledAt) : '',
        t.churnReason ? churnReasonLabel(t.churnReason) : '',
      ]),
    ]);
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Tenants</h1>
          <p className="text-sm text-muted-foreground">
            {rows.length} {rows.length === 1 ? 'tenant' : 'tenants'} · los que pagan aportan{' '}
            <span className="font-medium text-foreground">{eur(totals.monthly)}/mes</span> sin IVA
            (el MRR de los tenants que se ven)
            {totals.overdue > 0 && (
              <>
                {' '}
                · <span className="font-medium text-destructive">{totals.overdue} con deuda</span>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                Vistas
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel>Vistas rápidas</DropdownMenuLabel>
              {PRESET_VIEWS.map((v) => (
                <DropdownMenuItem key={v.name} onSelect={() => setFilters(v.filters)}>
                  {v.name}
                </DropdownMenuItem>
              ))}
              {views.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>Mis vistas</DropdownMenuLabel>
                  {views.map((v) => (
                    <DropdownMenuItem
                      key={v.id}
                      onSelect={() => {
                        setFilters({ ...EMPTY, ...(v.filters as Partial<Filters>) });
                        if (v.columns?.length) {
                          const cols = v.columns.filter((c): c is ColumnKey =>
                            COLUMNS.some((x) => x.key === c),
                          );
                          setColumns(cols);
                          writeStorage(COLUMNS_KEY, cols);
                        }
                        if (v.sort) setSort(v.sort as { key: SortKey; dir: 1 | -1 });
                      }}
                      className="justify-between"
                    >
                      <span className="truncate">{v.name}</span>
                      <button
                        type="button"
                        aria-label={`Borrar la vista ${v.name}`}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteView(v.id);
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </DropdownMenuItem>
                  ))}
                </>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void saveView()}>
                <Save className="mr-2 size-4" /> Guardar la vista actual
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <Columns3 className="mr-1.5 size-4" /> Columnas
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {COLUMNS.map((c) => (
                <DropdownMenuCheckboxItem
                  key={c.key}
                  checked={show(c.key)}
                  onCheckedChange={() => toggleColumn(c.key)}
                  onSelect={(e) => e.preventDefault()}
                >
                  {c.label}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="outline" size="sm" onClick={() => setIndexOpen(true)}>
            Indexación en Google
          </Button>
          <Button variant="outline" size="sm" onClick={exportCsv} disabled={rows.length === 0}>
            <Download className="mr-1.5 size-4" /> CSV
          </Button>
          {canEdit && (
            <Button size="sm" onClick={() => setNewOpen(true)}>
              <Plus className="mr-1.5 size-4" /> Nuevo tenant
            </Button>
          )}
        </div>
        <NewTenantDialog open={newOpen} onClose={() => setNewOpen(false)} />
        <WebIndexingPreviewDialog open={indexOpen} onClose={() => setIndexOpen(false)} />
      </div>

      <div className="flex gap-1 border-b">
        {(
          [
            ['live', 'Clientes'],
            ['churned', `Bajas${churnedCount ? ` (${churnedCount})` : ''}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setTab(key);
              if (key === 'churned') setSort({ key: 'churn', dir: -1 });
            }}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${
              tab === key
                ? 'border-primary font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={filters.search}
          onChange={(e) => set('search', e.target.value)}
          placeholder="Buscar por nombre, NIF, email, teléfono o etiqueta…"
          className="w-full sm:max-w-xs"
        />
        <FilterSelect
          value={filters.status}
          onChange={(v) => set('status', v)}
          options={[
            ['all', 'Todos los estados'],
            ['trial', 'Prueba'],
            ['active', 'Activos'],
            ['suspended', 'Suspendidos'],
            ...(tab === 'churned' ? ([['cancelled', 'Cancelados']] as [string, string][]) : []),
          ]}
        />
        <FilterSelect
          value={filters.plan}
          onChange={(v) => set('plan', v)}
          options={[['all', 'Todos los planes'], ...planOptions]}
        />
        <FilterSelect
          value={filters.mode}
          onChange={(v) => set('mode', v)}
          options={[
            ['all', 'Cualquier cobro'],
            ['stripe', 'Stripe'],
            ['sepa', 'SEPA'],
            ['redsys', 'Tarjeta (Redsys)'],
            ['manual', 'Manual'],
            ['exempt', 'Exentas'],
          ]}
        />
        {addonOptions.length > 0 && (
          <div className="flex items-center gap-1">
            <FilterSelect
              value={filters.addonHas}
              onChange={(v) => set('addonHas', v as 'has' | 'lacks')}
              options={[
                ['has', 'Con el extra'],
                ['lacks', 'Sin el extra'],
              ]}
              width="w-[140px]"
            />
            <FilterSelect
              value={filters.addon}
              onChange={(v) => set('addon', v)}
              options={[['all', 'Cualquier extra'], ...addonOptions]}
            />
          </div>
        )}
        <FilterSelect
          value={filters.health}
          onChange={(v) => set('health', v)}
          options={[
            ['all', 'Cualquier salud'],
            ['healthy', 'Sanas'],
            ['warm', 'Tibias'],
            ['risk', 'En riesgo o dormidas'],
          ]}
        />
        {tagOptions.length > 0 && (
          <FilterSelect
            value={filters.tag}
            onChange={(v) => set('tag', v)}
            options={[
              ['all', 'Todas las etiquetas'],
              ...tagOptions.map((t) => [t, t] as [string, string]),
            ]}
          />
        )}
        <Toggle checked={filters.overdue} onChange={(v) => set('overdue', v)} label="Con deuda" />
        <Toggle
          checked={filters.trialSoon}
          onChange={(v) => set('trialSoon', v)}
          label="Prueba acaba ≤ 7 días"
        />
        <Toggle
          checked={filters.noAddons}
          onChange={(v) => set('noAddons', v)}
          label="Sin extras"
        />
        <Toggle
          checked={filters.readOnly}
          onChange={(v) => set('readOnly', v)}
          label="Solo lectura"
        />
        <FilterSelect
          value={String(filters.noLoginDays)}
          onChange={(v) => set('noLoginDays', Number(v))}
          options={[
            ['0', 'Cualquier acceso'],
            ['7', 'Sin acceso en 7 días'],
            ['14', 'Sin acceso en 14 días'],
            ['30', 'Sin acceso en 30 días'],
            ['60', 'Sin acceso en 60 días'],
          ]}
        />
        {activeFilters && (
          <Button variant="ghost" size="sm" onClick={() => setFilters(EMPTY)}>
            Quitar filtros
          </Button>
        )}
      </div>

      <TenantsBulkBar
        selected={[...selected]}
        trialCount={rows.filter((t) => selected.has(t.id) && t.status === 'trial').length}
        suspendedCount={rows.filter((t) => selected.has(t.id) && t.status === 'suspended').length}
        cancelledCount={rows.filter((t) => selected.has(t.id) && t.status === 'cancelled').length}
        onClear={() => setSelected(new Set())}
      />

      {overview.isLoading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          No hay tenants que coincidan con el filtro.
        </div>
      ) : (
        <>
          {/* Móvil: una tarjeta por tenant con lo esencial. */}
          <ul className="space-y-2 md:hidden">
            {rows.map((t) => (
              <TenantCard
                key={t.id}
                t={t}
                selected={selected.has(t.id)}
                onToggle={() => toggle(t.id)}
              />
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-md border bg-card md:block">
            <table className="w-full min-w-[900px] text-sm">
              <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="w-8 px-3 py-2">
                    <Checkbox
                      aria-label="Seleccionar todos"
                      checked={allSelected ? true : selected.size > 0 ? 'indeterminate' : false}
                      onCheckedChange={() =>
                        setSelected(allSelected ? new Set() : new Set(rows.map((t) => t.id)))
                      }
                    />
                  </th>
                  <SortHead label="Tenant" k="name" sort={sort} onSort={toggleSort} />
                  <th className="px-3 py-2 font-medium">Estado</th>
                  {show('plan') && <th className="px-3 py-2 font-medium">Plan y cobro</th>}
                  {show('monthly') && (
                    <SortHead
                      label="Aporta/mes (sin IVA)"
                      k="monthly"
                      sort={sort}
                      onSort={toggleSort}
                      right
                    />
                  )}
                  {show('addons') && <th className="px-3 py-2 font-medium">Extras</th>}
                  {show('nextCharge') && (
                    <SortHead
                      label="Próximo cobro"
                      k="nextCharge"
                      sort={sort}
                      onSort={toggleSort}
                    />
                  )}
                  {show('health') && (
                    <SortHead label="Salud" k="health" sort={sort} onSort={toggleSort} />
                  )}
                  {show('lastLogin') && (
                    <SortHead label="Último acceso" k="lastLogin" sort={sort} onSort={toggleSort} />
                  )}
                  {show('followup') && (
                    <SortHead label="Seguimiento" k="followup" sort={sort} onSort={toggleSort} />
                  )}
                  {show('usage') && <th className="px-3 py-2 font-medium">Uso</th>}
                  {show('owner') && <th className="px-3 py-2 font-medium">Propietario</th>}
                  {show('created') && (
                    <SortHead label="Alta" k="created" sort={sort} onSort={toggleSort} />
                  )}
                  {show('churn') && (
                    <SortHead label="Baja" k="churn" sort={sort} onSort={toggleSort} />
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <TenantRow
                    key={t.id}
                    t={t}
                    show={show}
                    selected={selected.has(t.id)}
                    onToggle={() => toggle(t.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function TenantCard({
  t,
  selected,
  onToggle,
}: {
  t: Row;
  selected: boolean;
  onToggle: () => void;
}) {
  const login = daysAgo(t.lastTeamLoginAt);
  const trialLeft = t.trialEndsAt
    ? Math.ceil((new Date(t.trialEndsAt).getTime() - Date.now()) / DAY)
    : null;
  return (
    <li
      className={`rounded-lg border bg-card p-3 text-sm ${selected ? 'border-primary bg-primary/5' : ''}`}
    >
      <div className="flex items-start gap-3">
        <Checkbox
          className="mt-1"
          checked={selected}
          onCheckedChange={onToggle}
          aria-label={`Seleccionar ${t.name}`}
        />
        <Link href={`/admin/tenants/${t.id}`} className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate font-medium">{t.name}</div>
              <div className="truncate text-xs text-muted-foreground">{t.slug}</div>
            </div>
            <Badge variant={rowStatusVariant(t)} className="shrink-0">
              {rowStatusLabel(t)}
            </Badge>
          </div>
          {isChurned(t) && (
            <p className="mt-1 text-xs text-muted-foreground">
              Baja{t.canceledAt ? ` el ${day(t.canceledAt)}` : ''}
              {t.churnReason ? ` · ${churnReasonLabel(t.churnReason)}` : ''}
            </p>
          )}
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <div>
              <dt className="text-muted-foreground">Plan</dt>
              <dd>
                {t.planName ?? '—'}
                {t.billingExempt
                  ? ' · exenta'
                  : t.billingMode
                    ? ` · ${MODE_LABEL[t.billingMode] ?? t.billingMode}`
                    : ''}
              </dd>
            </div>
            <div className="text-right">
              <dt className="text-muted-foreground">Aporta/mes (sin IVA)</dt>
              <dd className="font-medium tabular-nums">
                <MonthlyValue t={t} />
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t.status === 'trial' ? 'Prueba' : 'Próximo cobro'}
              </dt>
              <dd>
                {t.status === 'trial' && !t.overdueSince && trialLeft !== null ? (
                  <span className={trialLeft <= 3 ? 'text-destructive' : ''}>
                    {trialLeft > 0 ? `Quedan ${trialLeft} d` : 'Vencida'}
                  </span>
                ) : (
                  <NextCharge t={t} />
                )}
              </dd>
            </div>
            <div className="text-right">
              <dt className="text-muted-foreground">Último acceso</dt>
              <dd className={login === null || login > 14 ? 'text-destructive' : ''}>
                {login === null ? 'Nunca' : login === 0 ? 'Hoy' : `Hace ${login} d`}
              </dd>
            </div>
          </dl>
          {t.healthLevel && (
            <span className="mt-2 inline-block">
              <HealthBadge t={t} />
            </span>
          )}
        </Link>
      </div>
    </li>
  );
}

function TenantRow({
  t,
  show,
  selected,
  onToggle,
}: {
  t: Row;
  show: (k: ColumnKey) => boolean;
  selected: boolean;
  onToggle: () => void;
}) {
  const router = useRouter();
  const login = daysAgo(t.lastTeamLoginAt);
  const followDue = t.nextFollowup
    ? new Date(t.nextFollowup.dueDate).getTime() <= Date.now()
    : false;
  const trialLeft = t.trialEndsAt
    ? Math.ceil((new Date(t.trialEndsAt).getTime() - Date.now()) / DAY)
    : null;
  return (
    <tr
      className={`cursor-pointer border-b last:border-0 hover:bg-muted/30 ${selected ? 'bg-primary/5' : ''}`}
      onClick={(e) => {
        // La fila entera abre la ficha, salvo los clics en la casilla o en un enlace.
        const el = e.target as HTMLElement;
        if (el.closest('a,button,input,[role="checkbox"],label')) return;
        if (window.getSelection()?.toString()) return;
        if (e.metaKey || e.ctrlKey) window.open(`/admin/tenants/${t.id}`, '_blank');
        else router.push(`/admin/tenants/${t.id}`);
      }}
    >
      <td className="px-3 py-2 align-top">
        <Checkbox
          checked={selected}
          onCheckedChange={onToggle}
          aria-label={`Seleccionar ${t.name}`}
        />
      </td>
      <td className="px-3 py-2 align-top">
        <Link href={`/admin/tenants/${t.id}`} className="font-medium hover:underline">
          {t.name}
        </Link>
        <div className="text-xs text-muted-foreground">{t.slug}</div>
        {t.tags.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {t.tags.map((tag) => (
              <span key={tag} className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                {tag}
              </span>
            ))}
          </div>
        )}
      </td>
      <td className="px-3 py-2 align-top">
        <Badge variant={rowStatusVariant(t)}>{rowStatusLabel(t)}</Badge>
        {t.status === 'trial' && trialLeft !== null && (
          <div
            className={`mt-1 text-xs ${trialLeft <= 3 ? 'text-destructive' : 'text-muted-foreground'}`}
          >
            {trialLeft > 0 ? `Quedan ${trialLeft} d` : 'Vencida'}
          </div>
        )}
      </td>
      {show('plan') && (
        <td className="px-3 py-2 align-top">
          <div>{t.planName ?? '—'}</div>
          <div className="text-xs text-muted-foreground">
            {t.billingExempt
              ? 'Exenta'
              : t.billingMode
                ? (MODE_LABEL[t.billingMode] ?? t.billingMode)
                : '—'}
          </div>
        </td>
      )}
      {show('monthly') && (
        <td
          className={`px-3 py-2 text-right align-top tabular-nums ${
            t.monthly > 0 ? 'font-medium' : 'text-muted-foreground'
          }`}
          title={
            t.monthly > 0 || t.billingExempt
              ? undefined
              : 'No aporta: en prueba, sin pagar, suspendida o cancelada'
          }
        >
          <MonthlyValue t={t} />
        </td>
      )}
      {show('addons') && (
        <td className="max-w-[220px] px-3 py-2 align-top">
          {t.addons.length === 0 ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            <div className="flex flex-wrap gap-1">
              {t.addons.map((a) => (
                <span
                  key={a.slug}
                  title={a.suspended ? 'Suspendido por impago' : undefined}
                  className={`rounded px-1.5 py-0.5 text-[10px] ${
                    a.suspended
                      ? 'bg-red-100 text-red-800 line-through dark:bg-red-950 dark:text-red-300'
                      : 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300'
                  }`}
                >
                  {a.name}
                </span>
              ))}
            </div>
          )}
        </td>
      )}
      {show('nextCharge') && (
        <td className="whitespace-nowrap px-3 py-2 align-top">
          <NextCharge t={t} />
        </td>
      )}
      {show('health') && (
        <td className="px-3 py-2 align-top">
          {t.healthLevel ? (
            <HealthBadge t={t} />
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          )}
        </td>
      )}
      {show('lastLogin') && (
        <td
          className={`whitespace-nowrap px-3 py-2 align-top text-xs ${
            login === null || login > 14 ? 'text-destructive' : 'text-muted-foreground'
          }`}
        >
          {login === null ? 'Nunca' : login === 0 ? 'Hoy' : `Hace ${login} d`}
        </td>
      )}
      {show('followup') && (
        <td className="max-w-[200px] px-3 py-2 align-top text-xs">
          {t.nextFollowup ? (
            <>
              <div className={followDue ? 'font-medium text-destructive' : ''}>
                {day(t.nextFollowup.dueDate)}
              </div>
              <div className="truncate text-muted-foreground">{t.nextFollowup.title}</div>
            </>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>
      )}
      {show('usage') && (
        <td className="whitespace-nowrap px-3 py-2 align-top text-xs text-muted-foreground">
          {t.facilities} loc. · {t.units} trast. · {t.activeContracts} contr.
        </td>
      )}
      {show('owner') && (
        <td className="px-3 py-2 align-top text-xs">
          <div className="truncate">{t.ownerEmail ?? '—'}</div>
          {t.ownerPhone && (
            <a href={`tel:${t.ownerPhone}`} className="text-muted-foreground hover:underline">
              {t.ownerPhone}
            </a>
          )}
        </td>
      )}
      {show('created') && (
        <td className="whitespace-nowrap px-3 py-2 align-top text-xs text-muted-foreground">
          {day(t.createdAt)}
        </td>
      )}
      {show('churn') && (
        <td className="whitespace-nowrap px-3 py-2 align-top text-xs">
          {t.canceledAt
            ? day(t.canceledAt)
            : t.cancelScheduledAt
              ? `El ${day(t.cancelScheduledAt)}`
              : '—'}
          <div className="text-muted-foreground">
            {t.churnReason ? churnReasonLabel(t.churnReason) : ''}
            {t.anonymized ? ' · anonimizado' : ''}
          </div>
        </td>
      )}
    </tr>
  );
}

function SortHead({
  label,
  k,
  sort,
  onSort,
  right,
}: {
  label: string;
  k: SortKey;
  sort: { key: SortKey; dir: 1 | -1 };
  onSort: (k: SortKey) => void;
  right?: boolean;
}) {
  const active = sort.key === k;
  return (
    <th className={`px-3 py-2 font-medium ${right ? 'text-right' : ''}`}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 hover:text-foreground ${active ? 'text-foreground' : ''}`}
      >
        {label}
        {active &&
          (sort.dir === 1 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </th>
  );
}

function FilterSelect({
  value,
  onChange,
  options,
  width = 'w-[170px]',
}: {
  value: string;
  onChange: (v: string) => void;
  options: [string, string][];
  width?: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={`h-9 ${width}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([v, label]) => (
          <SelectItem key={v} value={v}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={`h-9 rounded-md border px-3 text-sm transition-colors ${
        checked
          ? 'border-primary bg-primary/10 text-primary'
          : 'text-muted-foreground hover:bg-accent'
      }`}
      aria-pressed={checked}
    >
      {label}
    </button>
  );
}

/** Lo que aporta al mes (sin IVA); en prueba, 0 y lo que pagaría al acabarla. */
/** Próximo cobro: deuda, baja al acabar el periodo o fecha (vencida en ámbar). */
function NextCharge({ t }: { t: AdminTenantOverviewDto }) {
  if (t.overdueSince) {
    return <span className="font-medium text-destructive">Debe desde {day(t.overdueSince)}</span>;
  }
  if (t.cancelsAt) {
    return <span className="text-muted-foreground">Se da de baja el {day(t.cancelsAt)}</span>;
  }
  if (!t.nextChargeAt) return <>—</>;
  const at = new Date(t.nextChargeAt);
  const today = new Date();
  if (at.toDateString() === today.toDateString()) {
    return <span className="text-amber-700 dark:text-amber-400">Vence hoy</span>;
  }
  if (at.getTime() < today.getTime()) {
    return (
      <span className="text-amber-700 dark:text-amber-400">Vencido el {day(t.nextChargeAt)}</span>
    );
  }
  return <>{day(t.nextChargeAt)}</>;
}

/** Salud de un cliente, o activación de una prueba (otra escala, en gris). */
function HealthBadge({ t }: { t: AdminTenantOverviewDto }) {
  if (!t.healthLevel) return null;
  if (t.healthKind === 'activation') {
    return (
      <span
        className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
        title="En prueba: mide la puesta en marcha, no la salud de un cliente"
      >
        Activación {t.healthScore}
      </span>
    );
  }
  return (
    <span className={`rounded px-1.5 py-0.5 text-xs ${HEALTH[t.healthLevel]?.className ?? ''}`}>
      {t.healthScore} · {HEALTH[t.healthLevel]?.label}
    </span>
  );
}

function MonthlyValue({ t }: { t: AdminTenantOverviewDto }) {
  if (t.billingExempt) return <>—</>;
  if (t.wouldPay !== null) {
    return (
      <span className="block">
        {eur(0)}
        <span className="block text-xs font-normal text-muted-foreground">
          pagaría {eur(t.wouldPay)}
        </span>
      </span>
    );
  }
  return <>{eur(t.monthly)}</>;
}
