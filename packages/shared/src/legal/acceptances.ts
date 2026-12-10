import { z } from 'zod';

import type { LegalSlug } from './index';

/** Días que tienen que pasar para volver a recordarle lo mismo a un negocio. */
export const LEGAL_REMINDER_COOLDOWN_DAYS = 7;

export type LegalAcceptanceStatus =
  /** Aceptó esta versión. */
  | 'accepted'
  /** No esta, pero sí una posterior del mismo documento. */
  | 'later'
  /** Todavía no. */
  | 'pending';

export const LEGAL_ACCEPTANCE_STATUS_LABELS: Record<LegalAcceptanceStatus, string> = {
  accepted: 'Aceptada',
  later: 'Aceptó una posterior',
  pending: 'Pendiente',
};

export interface LegalAcceptanceRowDto {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  status: LegalAcceptanceStatus;
  acceptedAt: string | null;
  acceptedBy: string | null;
  /** Propietarios que pueden recibir el recordatorio (0 = a nadie). */
  recipients: number;
  lastReminderAt: string | null;
  /** Hasta cuándo no se puede volver a recordar (null = ya se puede). */
  remindableFrom: string | null;
}

/** Quién ha aceptado una versión y quién falta (sin la demo ni las bajas). */
export interface LegalAcceptancesDto {
  versionId: string;
  slug: LegalSlug;
  title: string;
  createdAt: string;
  /** Se sigue pidiendo aceptarla (no retirada ni sustituida por otra). */
  requested: boolean;
  accepted: number;
  pending: number;
  rows: LegalAcceptanceRowDto[];
}

export const RemindLegalAcceptanceSchema = z.object({
  /** Sin indicar, a todos los que faltan. */
  tenantIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
});
export type RemindLegalAcceptanceInput = z.infer<typeof RemindLegalAcceptanceSchema>;

export interface LegalReminderResultDto {
  /** Negocios a los que se ha escrito y número de correos. */
  tenants: number;
  emails: number;
  skipped: { tenantId: string; tenantName: string; reason: 'recently_reminded' | 'no_recipient' }[];
}

// ---- coherencia entre lo que está activo y lo que dicen los textos ----

export const LEGAL_SERVICES = ['analytics', 'whatsapp', 'telegram', 'ai'] as const;
export type LegalService = (typeof LEGAL_SERVICES)[number];

interface LegalServiceRule {
  label: string;
  /** Con que el texto nombre una de estas, vale. En minúsculas. */
  words: string[];
  /** Documentos que deberían nombrarlo. */
  slugs: LegalSlug[];
  /** Frase de partida, para copiar y revisar con la asesoría. */
  suggestion: string;
}

export const LEGAL_SERVICE_RULES: Record<LegalService, LegalServiceRule> = {
  analytics: {
    label: 'Google Analytics',
    words: ['google analytics'],
    slugs: ['privacy', 'cookies'],
    suggestion:
      'Usamos Google Analytics (Google Ireland Ltd.) para medir las visitas a la web, solo si aceptas las cookies de análisis.',
  },
  whatsapp: {
    label: 'WhatsApp',
    words: ['whatsapp'],
    slugs: ['privacy'],
    suggestion:
      'Cuando un negocio atiende por WhatsApp, los mensajes pasan por WhatsApp Business (Meta Platforms Ireland Ltd.).',
  },
  telegram: {
    label: 'Telegram',
    words: ['telegram'],
    slugs: ['privacy'],
    suggestion:
      'Los usuarios del negocio pueden recibir avisos por Telegram (Telegram Messenger), que puede incluir datos de inquilinos.',
  },
  ai: {
    label: 'Asistente con inteligencia artificial',
    words: ['inteligencia artificial', 'anthropic', 'openai', 'minimax'],
    slugs: ['privacy'],
    suggestion:
      'Las funciones de asistente usan inteligencia artificial: las preguntas y los datos necesarios para responderlas se envían al proveedor del modelo (por ejemplo, Anthropic).',
  },
};

export interface LegalCoherenceIssueDto {
  service: LegalService;
  label: string;
  /** Documentos vigentes que no lo nombran. */
  missingIn: LegalSlug[];
  suggestion: string;
}

/**
 * Servicios en marcha que los textos vigentes no nombran. Solo avisa: los
 * textos legales nunca se cambian solos.
 */
export function legalCoherenceIssues(
  active: Record<LegalService, boolean>,
  documents: Partial<Record<LegalSlug, string>>,
): LegalCoherenceIssueDto[] {
  const lower = new Map(
    Object.entries(documents).map(([slug, text]) => [slug, (text ?? '').toLowerCase()]),
  );
  return LEGAL_SERVICES.flatMap((service) => {
    if (!active[service]) return [];
    const rule = LEGAL_SERVICE_RULES[service];
    const missingIn = rule.slugs.filter((slug) => {
      const text = lower.get(slug);
      return text !== undefined && !rule.words.some((w) => text.includes(w));
    });
    return missingIn.length > 0
      ? [{ service, label: rule.label, missingIn, suggestion: rule.suggestion }]
      : [];
  });
}
