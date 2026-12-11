'use client';

import {
  formatSpainDateTime,
  SECURITY_EVENT_LABELS,
  securityReasonLabel,
  type SecurityEventDto,
  type SecurityEventTypeValue,
  type SecurityPersonDto,
} from '@storageos/shared';
import Link from 'next/link';

import { Badge } from '@/components/ui/badge';

type Variant = 'default' | 'secondary' | 'destructive' | 'outline';

const QUIET: SecurityEventTypeValue[] = [
  'login_failed_email_not_found',
  'login_failed_wrong_password',
  'portal_login_failed',
];
const LIMITS: SecurityEventTypeValue[] = [
  'login_failed_throttled',
  'register_throttled',
  'password_reset_throttled',
];

function variantOf(type: SecurityEventTypeValue): Variant {
  if (QUIET.includes(type)) return 'secondary';
  if (LIMITS.includes(type)) return 'outline';
  return 'destructive';
}

export function EventTypeBadge({ type, count }: { type: SecurityEventTypeValue; count?: number }) {
  return (
    <Badge variant={variantOf(type)}>
      {SECURITY_EVENT_LABELS[type] ?? type}
      {count !== undefined && <span className="ml-1">×{count}</span>}
    </Badge>
  );
}

const DETAIL_LABELS: Record<string, string> = {
  tenantId: 'Negocio (id)',
  userId: 'Usuario (id)',
  sessionId: 'Sesión (id)',
  invitationId: 'Invitación (id)',
  revokedSessionsCount: 'Sesiones cerradas',
  omitted: 'Repeticiones no anotadas',
};

/** El detalle guardado, en una línea. */
export function detailOf(ev: SecurityEventDto): string {
  return [
    ev.userAgent ? `Navegador: ${ev.userAgent}` : '',
    ...Object.entries(ev.rawMetadata ?? {}).map(
      ([key, value]) => `${DETAIL_LABELS[key] ?? key}: ${String(value)}`,
    ),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function TenantLink({ id, name }: { id: string; name: string | null }) {
  return (
    <Link href={`/admin/tenants/${id}`} className="text-primary hover:underline">
      {name ?? 'Ver negocio'}
    </Link>
  );
}

const PERSON_KIND: Record<SecurityPersonDto['kind'], string> = {
  team: 'Equipo',
  customer: 'Inquilino',
  super_admin: 'Panel admin',
};

export function PeopleList({ people }: { people: SecurityPersonDto[] }) {
  if (people.length === 0) {
    return <p className="text-muted-foreground">No corresponde a ninguna cuenta.</p>;
  }
  return (
    <ul className="space-y-1">
      {people.map((p) => (
        <li key={p.id} className="break-all">
          {p.name} · {p.email} · {PERSON_KIND[p.kind]}
          {p.tenantId && (
            <>
              {' '}
              · <TenantLink id={p.tenantId} name={p.tenantName} />
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Una lista corta de eventos, legible en el móvil. */
export function MiniEventList({ events }: { events: SecurityEventDto[] }) {
  return (
    <ul className="divide-y rounded border">
      {events.map((ev) => (
        <li key={ev.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 p-2">
          <span className="text-muted-foreground">{formatSpainDateTime(ev.occurredAt)}</span>
          <EventTypeBadge type={ev.eventType} />
          {ev.emailAttempted && <span className="break-all">{ev.emailAttempted}</span>}
          {ev.ipAddress && <span className="break-all font-mono">{ev.ipAddress}</span>}
          {ev.tenantId && <TenantLink id={ev.tenantId} name={ev.tenantName} />}
          {ev.reason && (
            <span className="text-muted-foreground">{securityReasonLabel(ev.reason)}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
