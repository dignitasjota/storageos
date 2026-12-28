import type {
  AutomationActionTypeValue,
  AutomationRunStatusValue,
  AutomationTriggerValue,
  CommunicationChannelValue,
  CommunicationDirectionValue,
  CommunicationStatusValue,
  LeadSourceValue,
  LeadLostReason,
  LeadStatusValue,
  MessageTemplateKindValue,
} from './schemas';

export interface LeadDto {
  id: string;
  /** Consentimiento expreso para comunicaciones comerciales (null = no lo dio). */
  marketingConsentAt: string | null;
  marketingOptOutAt: string | null;
  status: LeadStatusValue;
  source: LeadSourceValue;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  displayName: string;
  email: string | null;
  phone: string | null;
  message: string | null;
  preferredFacilityId: string | null;
  preferredFacilityName: string | null;
  preferredUnitTypeId: string | null;
  preferredUnitTypeName: string | null;
  preferredStartDate: string | null;
  estimatedDurationMonths: number | null;
  budgetMonthly: number | null;
  assignedToUserId: string | null;
  assignedToName: string | null;
  contactedAt: string | null;
  qualifiedAt: string | null;
  wonAt: string | null;
  lostAt: string | null;
  lostReason: string | null;
  lostReasonCode: LeadLostReason | null;
  convertedCustomerId: string | null;
  convertedContractId: string | null;
  convertedReservationId: string | null;
  /** Reserva online hecha desde el contacto (se gana al firmarla). */
  bookedAt: string | null;
  /** Volvió a escribir y aún no se le ha atendido. */
  returnedAt: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  /** Probabilidad de que alquile (0-100, ver `leadScore`). */
  score: number;
  scoreReasons: string[];
  createdAt: string;
  updatedAt: string;
}

/** Una fila del reporte de campañas (UTM): origen/campaña → leads y conversión. */
export interface LeadsUtmRowDto {
  source: string;
  campaign: string;
  total: number;
  won: number;
  /** Ratio won/total (0-1). */
  conversionRate: number;
}

export interface LeadsUtmKpiDto {
  rows: LeadsUtmRowDto[];
  /** Total de leads con algún UTM en el periodo. */
  totalTracked: number;
}

export interface MessageTemplateDto {
  id: string;
  code: string;
  kind: MessageTemplateKindValue;
  channel: CommunicationChannelValue;
  name: string;
  subject: string | null;
  bodyText: string;
  bodyHtml: string | null;
  locale: string;
  isActive: boolean;
  variables: string[];
  whatsappTemplateName: string | null;
  whatsappTemplateLanguage: string | null;
  whatsappTemplateVariables: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Página del historial de Comunicaciones (paginado por cursor). */
export interface CommunicationPageDto {
  items: CommunicationDto[];
  nextCursor: string | null;
}

export interface CommunicationDto {
  id: string;
  channel: CommunicationChannelValue;
  status: CommunicationStatusValue;
  direction: CommunicationDirectionValue;
  templateId: string | null;
  templateName: string | null;
  customerId: string | null;
  customerName: string | null;
  leadId: string | null;
  /** Recurso que originó el envío (para enlazarlo desde el historial). */
  contractId: string | null;
  contractNumber: string | null;
  unitId: string | null;
  unitCode: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  recipient: string;
  subject: string | null;
  bodyText: string;
  bodyHtml: string | null;
  variables: Record<string, unknown>;
  providerMessageId: string | null;
  provider: string | null;
  source: string | null;
  /** Nombre de la campaña si el envío es de una. */
  campaignName?: string | null;
  errorMessage: string | null;
  retryCount: number;
  scheduledFor: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  createdAt: string;
}

export interface AutomationRuleDto {
  id: string;
  name: string;
  trigger: AutomationTriggerValue;
  actionType: AutomationActionTypeValue;
  templateId: string | null;
  templateName: string | null;
  conditions: Record<string, unknown>;
  delayMinutes: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunDto {
  id: string;
  ruleId: string;
  ruleName: string;
  trigger: AutomationTriggerValue;
  status: AutomationRunStatusValue;
  entityType: string;
  entityId: string;
  communicationId: string | null;
  errorMessage: string | null;
  /** Regla con retraso que aún no se ha ejecutado: cuándo saldrá. */
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface WidgetFacilityDto {
  id: string;
  name: string;
  city: string | null;
  unitTypes: WidgetUnitTypeDto[];
}

export interface WidgetUnitTypeDto {
  id: string;
  name: string;
  description: string | null;
  /**
   * Cuota sin IVA que se anuncia: la del trastero más barato disponible de ese
   * tamaño en el local (el que se asigna al reservar), igual que la web; si
   * está agotado, la del más barato que tenga.
   */
  defaultPriceMonthly: number;
  /** IVA de la cuota (0 en viviendas). */
  taxRate: number;
  color: string;
  availableUnits: number;
}

/** Cifras del historial en el periodo y con los filtros elegidos. */
export interface CommunicationStatsDto {
  total: number;
  sent: number;
  delivered: number;
  bounced: number;
  failed: number;
  skipped: number;
  pending: number;
}

/** Una dirección a la que no llegan los correos (rebota o la marcaron como spam). */
export interface ProblemAddressDto {
  email: string;
  /** hard_bounce | invalid_email | blocked | complaint | soft_bounce */
  reason: string;
  label: string;
  /** Detalle del proveedor, si lo hay. */
  detail: string | null;
  since: string;
  customerId: string | null;
  customerName: string | null;
  leadId: string | null;
  leadName: string | null;
}
