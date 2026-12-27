'use client';

import {
  DEFAULT_SEPA_MANDATE_BANDS,
  FEATURE_LABELS,
  SEPA_MANDATES_ADDON_SLUG,
  sepaTiersNote,
  offerableFeatures,
  type SaasAddonDto,
} from '@storageos/shared';
import { CalendarClock, History, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { bandsToDraft, draftToBands, SepaBandsEditor, type BandsDraft } from './sepa-bands-editor';

import { AdminError } from '@/components/admin/admin-error';
import { PriceChangesDialog } from '@/components/admin/price-changes/price-changes-dialog';
import { PriceHistoryList } from '@/components/admin/price-history-list';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAddonAnalytics,
  useAdminAddons,
  useAdminPlatformBillingSettings,
  useAdminSubscriptionPlans,
  useCatalogPriceHistory,
  useUpsertAddon,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';

const eur = formatEur;
const NO_FEATURE = '__none__';
const clients = (n: number) => `${n} ${n === 1 ? 'cliente' : 'clientes'}`;

/** «IVA incluido» o «+ IVA», según cómo se publican los precios. */
function useVatNote(): string {
  const billing = useAdminPlatformBillingSettings();
  if (!billing.data) return '';
  return billing.data.pricesIncludeVat ? 'IVA incluido' : '+ IVA';
}

export default function AdminAddonsPage() {
  const addons = useAdminAddons();
  // El rol soporte solo consulta: sin botones que acaban en un 403.
  const canEdit = useIsSuperadmin();
  const vatNote = useVatNote();
  const [editing, setEditing] = useState<SaasAddonDto | null>(null);
  const [creating, setCreating] = useState(false);
  const [historyOf, setHistoryOf] = useState<SaasAddonDto | null>(null);
  // Llevar el precio del catálogo a quien ya lo tiene, con fecha y aviso.
  const [priceChangesOf, setPriceChangesOf] = useState<SaasAddonDto | null>(null);
  const history = useCatalogPriceHistory('addon', historyOf?.id ?? null);

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Extras facturables</h1>
          <p className="text-sm text-muted-foreground">
            Extras recurrentes que se asignan a los clientes (dominio propio, usuarios extra, IA…).
            Si activan una función, se activa al asignarlos.
            {vatNote ? ` Precios al mes, ${vatNote}.` : ''}
          </p>
        </div>
        {canEdit && (
          <Button onClick={() => setCreating(true)}>
            <Plus className="mr-1 size-4" /> Nuevo extra
          </Button>
        )}
      </div>

      <AddonAnalyticsSection />

      {addons.isError ? (
        <AdminError onRetry={() => void addons.refetch()} />
      ) : addons.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <div className="space-y-2">
          {(addons.data ?? []).map((a) => (
            <Card key={a.id}>
              <CardContent className="flex flex-wrap items-center justify-between gap-2 pt-6">
                <div>
                  <span className="font-medium">{a.name}</span>
                  <span className="ml-2 font-mono text-xs text-muted-foreground">{a.slug}</span>
                  {a.feature && (
                    <Badge variant="secondary" className="ml-2 text-[10px]">
                      {FEATURE_LABELS[a.feature as keyof typeof FEATURE_LABELS] ?? a.feature}
                    </Badge>
                  )}
                  {!a.isActive && (
                    <Badge variant="outline" className="ml-2 text-[10px]">
                      Desactivado
                    </Badge>
                  )}
                  <Badge
                    variant="outline"
                    className={`ml-2 text-[10px] ${
                      a.stripePriceId
                        ? 'border-violet-400 text-violet-600 dark:text-violet-400'
                        : 'text-muted-foreground'
                    }`}
                    title={
                      a.stripePriceId
                        ? 'Tiene un Price recurrente en Stripe'
                        : 'El precio en Stripe se crea al pasar el extra de un cliente a «Cobrar por Stripe»'
                    }
                  >
                    {a.stripePriceId ? 'En Stripe' : 'Aún no en Stripe'}
                  </Badge>
                  {a.isSystem && (
                    <Badge
                      variant="outline"
                      className="ml-2 text-[10px]"
                      title="Lo calcula la plataforma: no se asigna ni se contrata a mano"
                    >
                      De la plataforma
                    </Badge>
                  )}
                  {a.planSlugs.length > 0 && (
                    <Badge variant="outline" className="ml-2 text-[10px]">
                      Solo en {a.planSlugs.join(', ')}
                    </Badge>
                  )}
                  {a.maxQuantity != null && (
                    <Badge variant="outline" className="ml-2 text-[10px]">
                      Máx. {a.maxQuantity}
                    </Badge>
                  )}
                  {a.description && (
                    <p className="text-xs text-muted-foreground">{a.description}</p>
                  )}
                  {a.slug === SEPA_MANDATES_ADDON_SLUG && a.amountBands && (
                    <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                      <p>
                        {sepaTiersNote({
                          group: 'addon',
                          bands: a.amountBands,
                          sepaPrice: sepaPriceOf(addons.data),
                        })}
                      </p>
                      <p>
                        {sepaTiersNote({
                          group: 'included',
                          bands: a.amountBands,
                          sepaPrice: sepaPriceOf(addons.data),
                        })}
                      </p>
                    </div>
                  )}
                  {a.priceTiers.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      Por tramos:{' '}
                      {a.priceTiers
                        .map((t) => `desde ${t.minQuantity}, ${eur(t.unitPrice)} c/u`)
                        .join(' · ')}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-muted-foreground">{clients(a.tenantCount)}</span>
                  <span className="font-semibold">
                    {a.slug === SEPA_MANDATES_ADDON_SLUG
                      ? 'Por tramos'
                      : `${eur(a.priceMonthly)}/mes`}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Historial de precios de ${a.name}`}
                    title="Historial de precios"
                    onClick={() => setHistoryOf(a)}
                  >
                    <History className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Precio a los actuales de ${a.name}`}
                    title="Precio a los actuales (con fecha y aviso)"
                    onClick={() => setPriceChangesOf(a)}
                  >
                    <CalendarClock className="size-4" />
                  </Button>
                  {canEdit && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Editar el extra ${a.name}`}
                      onClick={() => setEditing(a)}
                    >
                      <Pencil className="size-4" />
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
          {(addons.data ?? []).length === 0 && (
            <p className="rounded-md border bg-card px-4 py-10 text-center text-sm text-muted-foreground">
              Aún no hay extras. Crea el primero.
            </p>
          )}
        </div>
      )}

      <PriceChangesDialog
        kind={priceChangesOf?.slug === SEPA_MANDATES_ADDON_SLUG ? 'sepa_tiers' : 'addon'}
        item={priceChangesOf}
        canWrite={canEdit}
        onClose={() => setPriceChangesOf(null)}
      />

      <Dialog open={!!historyOf} onOpenChange={(o) => !o && setHistoryOf(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Historial de precios · {historyOf?.name}</DialogTitle>
            <DialogDescription>
              Cada cambio del precio mensual. Quien ya lo tenía conserva su precio.
            </DialogDescription>
          </DialogHeader>
          <PriceHistoryList loading={history.isLoading} rows={history.data ?? []} />
        </DialogContent>
      </Dialog>

      {(creating || editing) && (
        <AddonDialog
          sepaPrice={sepaPriceOf(addons.data)}
          addon={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/** Precio del extra «Domiciliación SEPA» del catálogo (para los totales de los tramos). */
function sepaPriceOf(list: SaasAddonDto[] | undefined): number {
  return list?.find((a) => a.slug === 'addon-sepa')?.priceMonthly ?? 9;
}

function AddonDialog({
  addon,
  onClose,
  sepaPrice,
}: {
  addon: SaasAddonDto | null;
  onClose: () => void;
  sepaPrice: number;
}) {
  const mandates = addon?.slug === SEPA_MANDATES_ADDON_SLUG;
  const [bands, setBands] = useState<BandsDraft>(
    bandsToDraft(addon?.amountBands ?? DEFAULT_SEPA_MANDATE_BANDS),
  );
  const upsert = useUpsertAddon(addon?.id);
  const ask = useConfirm();
  const [tiers, setTiers] = useState<{ minQuantity: string; unitPrice: string }[]>(
    (addon?.priceTiers ?? []).map((t) => ({
      minQuantity: String(t.minQuantity),
      unitPrice: String(t.unitPrice),
    })),
  );
  const [slug, setSlug] = useState(addon?.slug ?? '');
  const [name, setName] = useState(addon?.name ?? '');
  const [description, setDescription] = useState(addon?.description ?? '');
  const [price, setPrice] = useState(String(addon?.priceMonthly ?? 0));
  const [feature, setFeature] = useState(addon?.feature ?? NO_FEATURE);
  const [grantsUnits, setGrantsUnits] = useState(String(addon?.grantsUnits ?? ''));
  const [grantsFacilities, setGrantsFacilities] = useState(String(addon?.grantsFacilities ?? ''));
  const [grantsUsers, setGrantsUsers] = useState(String(addon?.grantsUsers ?? ''));
  const [grantsAiQueries, setGrantsAiQueries] = useState(String(addon?.grantsAiQueries ?? ''));
  const [grantsWhatsappReplies, setGrantsWhatsappReplies] = useState(
    String(addon?.grantsWhatsappReplies ?? ''),
  );
  const [grantsWebChatReplies, setGrantsWebChatReplies] = useState(
    String(addon?.grantsWebChatReplies ?? ''),
  );
  const [isActive, setIsActive] = useState(addon?.isActive ?? true);
  const [planSlugs, setPlanSlugs] = useState<string[]>(addon?.planSlugs ?? []);
  const [maxQuantity, setMaxQuantity] = useState(String(addon?.maxQuantity ?? ''));
  const plans = useAdminSubscriptionPlans({ assignable: true });

  const toNum = (s: string): number | null => (s.trim() === '' ? null : Number(s) || 0);
  const isSystem = addon?.isSystem ?? false;
  const priceValue = price.trim() === '' ? NaN : Number(price.replace(',', '.'));
  const priceInvalid = !Number.isFinite(priceValue) || priceValue < 0;

  async function save() {
    const parsedBands = mandates ? draftToBands(bands) : null;
    if (parsedBands?.error) {
      toast.error(parsedBands.error);
      return;
    }
    // Un precio vacío no es 0 €: se avisa y no se guarda.
    if (priceInvalid && !mandates) {
      toast.error('Escribe el precio mensual (0 si es gratis).');
      return;
    }
    // Cambiar el precio: quien ya lo tiene conserva el suyo.
    if (addon && addon.tenantCount > 0 && Math.abs(priceValue - addon.priceMonthly) > 0.001) {
      const ok = await ask({
        title: `¿Cambiar el precio de «${addon.name}»?`,
        description: `${clients(addon.tenantCount)} lo ${
          addon.tenantCount === 1 ? 'tiene' : 'tienen'
        } a ${eur(addon.priceMonthly)} y lo ${
          addon.tenantCount === 1 ? 'conserva' : 'conservan'
        }; el precio nuevo (${eur(priceValue)}) vale para las altas a partir de ahora.`,
        confirmLabel: 'Cambiar el precio',
      });
      if (!ok) return;
    }
    // Desactivar uno que tienen tenants: lo conservan, pero nadie más lo contrata.
    if (addon?.isActive && !isActive && addon.tenantCount > 0) {
      const ok = await ask({
        title: `¿Desactivar «${addon.name}»?`,
        description: `Lo ${addon.tenantCount === 1 ? 'tiene' : 'tienen'} ${clients(
          addon.tenantCount,
        )}: lo conservan y se les sigue cobrando, pero no se podrá contratar de nuevo.`,
        confirmLabel: 'Desactivar',
        destructive: true,
      });
      if (!ok) return;
    }
    const priceTiers = tiers
      .filter((t) => t.minQuantity.trim() !== '' && t.unitPrice.trim() !== '')
      .map((t) => ({ minQuantity: Number(t.minQuantity), unitPrice: Number(t.unitPrice) }));
    try {
      await upsert.mutateAsync({
        ...(parsedBands?.bands ? { amountBands: parsedBands.bands } : {}),
        priceTiers,
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim(),
        priceMonthly: priceValue,
        feature: feature === NO_FEATURE ? '' : feature,
        grantsUnits: toNum(grantsUnits),
        grantsFacilities: toNum(grantsFacilities),
        grantsUsers: toNum(grantsUsers),
        grantsAiQueries: toNum(grantsAiQueries),
        grantsWhatsappReplies: toNum(grantsWhatsappReplies),
        grantsWebChatReplies: toNum(grantsWebChatReplies),
        planSlugs,
        // Un número entero de 1 en adelante; vacío o 0 = sin límite.
        maxQuantity:
          maxQuantity.trim() === '' || Math.floor(Number(maxQuantity)) < 1
            ? null
            : Math.floor(Number(maxQuantity)),
        isActive,
      });
      toast.success('Extra guardado.');
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{addon ? 'Editar extra' : 'Nuevo extra'}</DialogTitle>
          <DialogDescription>
            {mandates
              ? 'Lo calcula la plataforma con los clientes domiciliados (mandatos SEPA activos) del tenant: se cambian el nombre, la descripción y los tramos.'
              : isSystem
                ? 'Lo calcula la plataforma con los trasteros del cliente: solo se cambian el nombre, la descripción y el precio.'
                : 'Lo que se cobra al mes y lo que da al cliente.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Nombre</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Identificador</Label>
              <Input
                value={slug}
                disabled={isSystem}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="dominio-propio"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Descripción</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          {mandates && <SepaBandsEditor value={bands} onChange={setBands} sepaPrice={sepaPrice} />}
          <div className={mandates ? 'hidden' : 'grid grid-cols-2 gap-3'}>
            <div className="space-y-1">
              <Label className="text-xs">Precio mensual (€)</Label>
              <Input
                inputMode="decimal"
                value={price}
                aria-invalid={priceInvalid}
                onChange={(e) => setPrice(e.target.value)}
              />
              {priceInvalid && (
                <p className="text-xs text-red-600">Escribe un precio (0 si es gratis).</p>
              )}
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Función que activa</Label>
              <Select value={feature} onValueChange={setFeature} disabled={isSystem}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_FEATURE}>Ninguna (solo cobra)</SelectItem>
                  {offerableFeatures([addon?.feature]).map((f) => (
                    <SelectItem key={f} value={f}>
                      {FEATURE_LABELS[f]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className={mandates ? 'hidden' : 'space-y-2 rounded-md border p-3'}>
            <p className="text-xs font-medium">Precio por cantidad (opcional)</p>
            <p className="text-xs text-muted-foreground">
              A partir de cierta cantidad, otro precio por unidad. Se aplica al asignarlo, al
              cambiar la cantidad y en el simulador; en Stripe se cobra el precio mensual.
            </p>
            {tiers.map((t, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  type="number"
                  className="h-8"
                  placeholder="Desde (uds.)"
                  value={t.minQuantity}
                  onChange={(e) =>
                    setTiers((list) =>
                      list.map((x, j) => (j === i ? { ...x, minQuantity: e.target.value } : x)),
                    )
                  }
                />
                <Input
                  type="number"
                  className="h-8"
                  placeholder="€ por unidad"
                  value={t.unitPrice}
                  onChange={(e) =>
                    setTiers((list) =>
                      list.map((x, j) => (j === i ? { ...x, unitPrice: e.target.value } : x)),
                    )
                  }
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Quitar tramo"
                  onClick={() => setTiers((list) => list.filter((_, j) => j !== i))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              size="sm"
              disabled={tiers.length >= 10}
              onClick={() => setTiers((list) => [...list, { minQuantity: '', unitPrice: '' }])}
            >
              <Plus className="mr-1 size-4" /> Añadir tramo
            </Button>
          </div>
          {!isSystem && (
            <>
              <div className="space-y-1 rounded-md border p-3">
                <p className="text-xs font-medium">Capacidad que aporta (por unidad)</p>
                <p className="text-xs text-muted-foreground">
                  Amplía los límites del plan. Déjalo vacío si el extra no aporta capacidad. No se
                  puede cambiar cuando ya lo tienen clientes.
                </p>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <div className="space-y-1">
                    <Label className="text-xs">Trasteros</Label>
                    <Input
                      type="number"
                      value={grantsUnits}
                      onChange={(e) => setGrantsUnits(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Locales</Label>
                    <Input
                      type="number"
                      value={grantsFacilities}
                      onChange={(e) => setGrantsFacilities(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Usuarios</Label>
                    <Input
                      type="number"
                      value={grantsUsers}
                      onChange={(e) => setGrantsUsers(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Consultas de IA al mes</Label>
                    <Input
                      type="number"
                      value={grantsAiQueries}
                      onChange={(e) => setGrantsAiQueries(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                </div>
                <p className="pt-2 text-xs font-medium">
                  Paquetes de respuestas de IA (por unidad, al mes)
                </p>
                <p className="text-xs text-muted-foreground">
                  Se suman al límite del negocio mientras el extra esté activo. Solo lo puede
                  contratar quien tiene WhatsApp Business (respuestas de WhatsApp) o el asistente IA
                  (chat de la web), y no se ofrece a quien responde siempre con su propia clave.
                </p>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="addon-grants-whatsapp" className="text-xs">
                      Respuestas de la IA de WhatsApp
                    </Label>
                    <Input
                      id="addon-grants-whatsapp"
                      type="number"
                      value={grantsWhatsappReplies}
                      onChange={(e) => setGrantsWhatsappReplies(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="addon-grants-web-chat" className="text-xs">
                      Respuestas del chat con IA de la web
                    </Label>
                    <Input
                      id="addon-grants-web-chat"
                      type="number"
                      value={grantsWebChatReplies}
                      onChange={(e) => setGrantsWebChatReplies(e.target.value)}
                      placeholder="—"
                    />
                  </div>
                </div>
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium" id="addon-plans-label">
                  Planes en los que se puede tener
                </p>
                <div
                  className="flex flex-wrap gap-3"
                  role="group"
                  aria-labelledby="addon-plans-label"
                >
                  {(plans.data ?? []).map((p) => (
                    <label key={p.slug} className="flex items-center gap-1.5 text-sm">
                      <Checkbox
                        checked={planSlugs.includes(p.slug)}
                        onCheckedChange={(v) =>
                          setPlanSlugs((cur) =>
                            v === true ? [...cur, p.slug] : cur.filter((x) => x !== p.slug),
                          )
                        }
                      />
                      {p.name}
                    </label>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  Sin marcar ninguno, en todos. Al cambiar de plan, el cliente lo pierde si su nuevo
                  plan no lo admite (con aviso).
                </p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="addon-max-quantity">Cantidad máxima por cliente</Label>
                <Input
                  id="addon-max-quantity"
                  type="number"
                  min={1}
                  step={1}
                  value={maxQuantity}
                  onChange={(e) => setMaxQuantity(e.target.value)}
                  placeholder="Sin límite"
                  className="w-32"
                />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={isActive} onCheckedChange={(v) => setIsActive(v === true)} />{' '}
                Activo (se puede asignar y contratar)
              </label>
            </>
          )}
        </div>
        <DialogFooter>
          <Button
            onClick={save}
            disabled={upsert.isPending || !name.trim() || !slug.trim() || priceInvalid}
          >
            {upsert.isPending && <Loader2 className="mr-1 size-4 animate-spin" />}
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const eurA = formatEur;

function AddonAnalyticsSection() {
  const analytics = useAddonAnalytics();
  const rows = analytics.data ?? [];
  if (analytics.isError) return <AdminError onRetry={() => void analytics.refetch()} />;
  if (rows.length === 0) return null;
  const totalRevenue = rows.reduce((s, r) => s + r.monthlyRevenue, 0);
  const totalActive = rows.reduce((s, r) => s + r.tenantsActive, 0);
  return (
    <Card>
      <CardContent className="space-y-2 pt-6">
        <div className="flex items-center justify-between">
          <p className="text-sm font-medium">Adopción del catálogo</p>
          <p className="text-xs text-muted-foreground">
            {totalActive} {totalActive === 1 ? 'cliente que paga' : 'clientes que pagan'} ·{' '}
            {eurA(totalRevenue)}/mes de MRR (sin IVA, como Métricas)
          </p>
        </div>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="p-2">Extra</th>
                <th className="p-2 text-right" title="Clientes que lo pagan (como en Métricas)">
                  Lo pagan
                </th>
                <th className="p-2 text-right">Suspendidos</th>
                <th className="p-2 text-right">MRR</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.addonId} className="border-t">
                  <td className="p-2">
                    {r.name}
                    {!r.isActive && (
                      <span className="ml-2 text-xs text-muted-foreground">(desactivado)</span>
                    )}
                  </td>
                  <td className="p-2 text-right tabular-nums">{r.tenantsActive}</td>
                  <td className="p-2 text-right tabular-nums text-muted-foreground">
                    {r.tenantsSuspended || '—'}
                  </td>
                  <td className="p-2 text-right tabular-nums font-medium">
                    {eurA(r.monthlyRevenue)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}
