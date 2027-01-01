'use client';

import { useEffect, useState } from 'react';

import type { CSSProperties, ReactNode } from 'react';

import { REDSYS_RETURN_KEY } from '@/lib/payments/redsys';

const PORTAL_SESSION_KEY = 'storageos.portal.session';

/** La reserva desde la que se fue al banco en esta pestaña, si es de este negocio. */
function bookingPath(tenantSlug: string): string | null {
  try {
    const r = JSON.parse(sessionStorage.getItem(REDSYS_RETURN_KEY) ?? 'null') as {
      tenantSlug?: string;
      path?: string;
    } | null;
    return r?.tenantSlug === tenantSlug && r.path?.startsWith('/sign/') ? r.path : null;
  } catch {
    return null;
  }
}

/** ¿Queda guardada una sesión del área de clientes de este negocio? */
function hasPortalSession(tenantSlug: string): boolean {
  try {
    const raw = localStorage.getItem(PORTAL_SESSION_KEY);
    if (!raw) return false;
    const s = JSON.parse(raw) as {
      accessToken?: string;
      expiresAtMs?: number;
      tenantSlug?: string;
    };
    return (
      !!s.accessToken && s.tenantSlug === tenantSlug && (s.expiresAtMs ?? 0) > Date.now() + 10_000
    );
  } catch {
    return false;
  }
}

/**
 * Enlace de vuelta al área de clientes tras pagar con Redsys: con la sesión
 * todavía abierta lleva directo a sus facturas; si no, al login del negocio.
 */
export function PortalReturnLink({
  tenantSlug,
  className,
  style,
  paid = false,
  bookingLabel,
  children,
}: {
  /** Si se da, y se fue al banco desde una reserva, vuelve a ella con este texto. */
  bookingLabel?: string;
  /** Vuelve de un pago aceptado: el área de clientes comprueba que conste. */
  paid?: boolean;
  tenantSlug: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const loginHref = `/portal/login?slug=${encodeURIComponent(tenantSlug)}`;
  const [href, setHref] = useState(loginHref);
  const [toBooking, setToBooking] = useState(false);
  useEffect(() => {
    const booking = bookingLabel ? bookingPath(tenantSlug) : null;
    if (booking) {
      setHref(booking);
      setToBooking(true);
    } else if (hasPortalSession(tenantSlug)) {
      setHref(`/portal/consume?tab=facturas${paid ? '&pago=ok' : ''}`);
    }
  }, [paid, tenantSlug, bookingLabel]);
  return (
    <a href={href} className={className} style={style}>
      {toBooking ? bookingLabel : children}
    </a>
  );
}
