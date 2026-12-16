'use client';

import { Loader2, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import { reportInterest } from './portal-interest';

import type { InsurancePlanDto, PortalContractDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

const NONE = 'none';

/** Prima mensual con IVA incluido (España: 21% por defecto). */
function monthlyWithTax(plan: InsurancePlanDto): number {
  return plan.monthlyPrice * (1 + plan.taxRate / 100);
}

export function InsuranceCard({
  session,
  contracts,
  onContractsChange,
}: {
  session: PortalSessionDto;
  contracts: PortalContractDto[];
  onContractsChange: (c: PortalContractDto[]) => void;
}) {
  const t = useTranslations('portal.consume.insurance');
  const { locale } = usePortalLocale();
  const [plans, setPlans] = useState<InsurancePlanDto[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // El cambio se confirma: afecta a lo que paga.
  const [asking, setAsking] = useState<{ contract: PortalContractDto; value: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    portalApiFetch<InsurancePlanDto[]>('/portal/me/insurance-plans', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then((p) => {
        if (cancelled) return;
        setPlans(p);
        // Mira el seguro con algún trastero sin proteger: señal para el equipo.
        if (p.length > 0 && contracts.some((c) => !c.insurancePlanId)) {
          reportInterest(session.accessToken, 'insurance');
        }
      })
      .catch(() => {
        /* opcional */
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al abrir
  }, [session.accessToken]);

  function fmt(n: number): string {
    return n.toLocaleString(intlLocaleForPortal(locale), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  const date = (ymd: string) =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString(intlLocaleForPortal(locale), {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });

  function question(): string {
    if (!asking) return '';
    const plan = plans?.find((p) => p.id === asking.value);
    if (!plan) {
      return asking.contract.insuranceRemovalDate
        ? t('confirmRemove', { date: date(asking.contract.insuranceRemovalDate) })
        : t('confirmRemoveNow');
    }
    if (plan.id === asking.contract.insurancePlanId) return t('confirmKeep', { name: plan.name });
    return t('confirmAdd', { name: plan.name, price: fmt(monthlyWithTax(plan)) });
  }

  async function apply(contractId: string, value: string) {
    const planId = value === NONE ? null : value;
    setBusyId(contractId);
    try {
      const updated = await portalApiFetch<PortalContractDto[]>(
        `/portal/me/contracts/${contractId}/insurance`,
        {
          method: 'PUT',
          json: { planId },
          headers: { Authorization: `Bearer ${session.accessToken}` },
          requiresAuth: false,
        },
      );
      onContractsChange(updated);
      setAsking(null);
      toast.success(planId ? t('protectedSuccess') : t('cancelledSuccess'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('updateError'));
    } finally {
      setBusyId(null);
    }
  }

  const active = contracts.filter((c) => c.status === 'active' || c.status === 'ending');
  if (!plans || plans.length === 0 || active.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-muted-foreground" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          {plans.map((p) => (
            <div key={p.id} className="rounded-md border p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{p.name}</span>
                <span className="tabular-nums">
                  {t('monthlyPrice', { price: fmt(monthlyWithTax(p)) })}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('coverageUpTo', { amount: p.coverageAmount.toFixed(0) })}
                {p.description ? ` · ${p.description}` : ''}
              </p>
            </div>
          ))}
        </div>

        <div className="space-y-2">
          {active.map((c) => (
            <div
              key={c.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            >
              <div className="text-sm">
                <p className="font-medium">
                  {c.unitCode} · {c.facilityName}
                </p>
                <p className="text-xs text-muted-foreground">
                  {c.insurancePlanName
                    ? t('protectedWith', { plan: c.insurancePlanName })
                    : t('notProtected')}
                </p>
                {c.insuranceEndsOn && c.insurancePlanId && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    {t('endsOn', { date: date(c.insuranceEndsOn) })}{' '}
                    <button
                      type="button"
                      className="font-medium underline"
                      onClick={() => setAsking({ contract: c, value: c.insurancePlanId! })}
                    >
                      {t('keep')}
                    </button>
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2">
                {busyId === c.id && <Loader2 className="h-4 w-4 animate-spin" />}
                <Select
                  value={c.insuranceEndsOn ? NONE : (c.insurancePlanId ?? NONE)}
                  onValueChange={(v) => setAsking({ contract: c, value: v })}
                  disabled={busyId === c.id}
                >
                  <SelectTrigger className="w-[180px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t('noneOption')}</SelectItem>
                    {plans.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {t('planOption', { name: p.name, price: fmt(monthlyWithTax(p)) })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ))}
        </div>
      </CardContent>
      <Dialog open={!!asking} onOpenChange={(o) => !o && setAsking(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('confirmTitle')}</DialogTitle>
            <DialogDescription>{question()}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAsking(null)}>
              {t('cancel')}
            </Button>
            <Button
              disabled={busyId !== null}
              onClick={() => asking && void apply(asking.contract.id, asking.value)}
            >
              {busyId !== null && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
