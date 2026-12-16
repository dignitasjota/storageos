'use client';

import {
  facilityItems,
  parseBookingLink,
  safeEventId,
  tenantFacilityId,
  type TenantItemFacility,
} from '@storageos/shared';
import { useEffect, useRef } from 'react';

import { trackEvent } from '@/lib/analytics/tenant-track';

/** Lo que se anuncia en la página: la promoción o el cupón de la web, o una landing. */
export interface TrackedPromotion {
  id: string;
  name: string;
  coupon?: string | null;
}

/**
 * Comercio electrónico de Google Analytics en las páginas que enseñan tamaños:
 * el listado (`view_item_list`), la promoción (`view_promotion`) y, mirando los
 * enlaces de reserva que se pulsan, el tamaño elegido (`select_item`) y la
 * promoción usada (`select_promotion`). Así vale para todas las plantillas sin
 * tocarlas. Sin permiso del visitante no sale nada (lo decide `trackEvent`).
 */
export function CommerceTracker({
  list,
  facilities,
  promotion,
}: {
  /** Dónde está el listado: `home`, `facility`, `city`, `prices` o `promo`. */
  list: string;
  facilities: TenantItemFacility[];
  promotion?: TrackedPromotion | null;
}) {
  const data = useRef({ facilities, promotion });
  data.current = { facilities, promotion };
  const sent = useRef(false);

  useEffect(() => {
    if (!sent.current) {
      sent.current = true;
      const items = facilityItems(data.current.facilities);
      const only = data.current.facilities.length === 1 ? data.current.facilities[0] : null;
      if (items.length > 0) {
        trackEvent(
          'view_item_list',
          { item_list_id: list, facility_id: only ? tenantFacilityId(only) : null },
          { wait: true, items },
        );
      }
      const promo = data.current.promotion;
      if (promo) trackEvent('view_promotion', promotionParams(promo, list), { wait: true });
    }

    const onClick = (e: MouseEvent) => {
      const href = (e.target as Element | null)?.closest?.('a[href]')?.getAttribute('href');
      if (!href) return;
      const link = parseBookingLink(href, window.location.origin, data.current.facilities);
      if (!link) return;
      if (link.item) {
        trackEvent(
          'select_item',
          {
            item_list_id: list,
            facility_id: link.facility ? tenantFacilityId(link.facility) : null,
          },
          { items: [link.item] },
        );
      }
      const promo = data.current.promotion;
      if (promo && link.coupon) trackEvent('select_promotion', promotionParams(promo, list));
    };
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, [list]);

  return null;
}

function promotionParams(promo: TrackedPromotion, slot: string) {
  return {
    promotion_id: safeEventId(promo.id) ?? null,
    promotion_name: promo.name,
    creative_slot: slot,
    coupon: promo.coupon ?? null,
  };
}
