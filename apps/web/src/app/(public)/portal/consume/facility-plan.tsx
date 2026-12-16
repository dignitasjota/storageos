'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';

import type { PortalFacilityPlanDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Plano de una planta con un trastero resaltado. */
export function FacilityPlan({ plan, label }: { plan: PortalFacilityPlanDto; label: string }) {
  const size = Math.max(14, Math.round(plan.width / 40));
  return (
    <div className="space-y-1">
      <p className="font-medium">{label}</p>
      <svg
        viewBox={`0 0 ${plan.width} ${plan.height}`}
        className="h-auto w-full rounded-md border bg-muted/30"
        role="img"
        aria-label={label}
      >
        {plan.imageUrl && (
          <image href={plan.imageUrl} x={0} y={0} width={plan.width} height={plan.height} />
        )}
        {plan.units.map((u) => (
          <g key={u.code}>
            <rect
              x={u.x}
              y={u.y}
              width={u.width}
              height={u.height}
              rx={3}
              className={
                u.mine
                  ? 'fill-primary stroke-primary'
                  : 'fill-background/60 stroke-muted-foreground/40'
              }
              strokeWidth={u.mine ? 3 : 1}
            />
            {u.mine && (
              // La letra crece con el plano: en uno grande se seguiría leyendo.
              <text
                x={u.x + u.width / 2}
                y={u.y + u.height / 2}
                textAnchor="middle"
                dominantBaseline="central"
                className="fill-primary-foreground font-semibold"
                style={{ fontSize: size }}
              >
                {u.code}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** «Ver en el plano» de un trastero libre. */
export function UnitPlanButton({ session, unitId }: { session: PortalSessionDto; unitId: string }) {
  const t = useTranslations('portal.consume.facility');
  const [state, setState] = useState<PortalFacilityPlanDto | 'closed' | 'none' | 'loading'>(
    'closed',
  );

  async function toggle() {
    if (state !== 'closed') {
      setState('closed');
      return;
    }
    setState('loading');
    try {
      const res = await portalApiFetch<{ plan: PortalFacilityPlanDto | null }>(
        `/portal/me/units/${unitId}/plan`,
        { headers: { Authorization: `Bearer ${session.accessToken}` }, requiresAuth: false },
      );
      setState(res.plan ?? 'none');
    } catch {
      setState('none');
    }
  }

  return (
    <div className="space-y-1">
      <Button type="button" variant="ghost" size="sm" className="h-7 px-2" onClick={toggle}>
        {state === 'closed' ? t('showPlan') : t('hidePlan')}
      </Button>
      {state === 'none' && <p className="text-xs text-muted-foreground">{t('noPlan')}</p>}
      {typeof state === 'object' && (
        <FacilityPlan plan={state} label={t('planTitle', { floor: state.floorName })} />
      )}
    </div>
  );
}
