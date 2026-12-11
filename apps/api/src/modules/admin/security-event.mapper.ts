import type { SecurityEventWithTenant } from '../security-events/security-events.service';
import type { SecurityEventDto } from '@storageos/shared';

export function toSecurityEventDto(row: SecurityEventWithTenant): SecurityEventDto {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    eventType: row.eventType,
    emailAttempted: row.emailAttempted,
    tenantSlugAttempted: row.tenantSlugAttempted,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    reason: row.reason,
    rawMetadata:
      row.rawMetadata !== null &&
      typeof row.rawMetadata === 'object' &&
      !Array.isArray(row.rawMetadata)
        ? (row.rawMetadata as Record<string, unknown>)
        : null,
    tenantId: row.tenant?.id ?? null,
    tenantName: row.tenant?.name ?? null,
  };
}
