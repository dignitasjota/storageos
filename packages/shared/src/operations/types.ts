import type { IncidentCategory, InsuranceClaimStatus, OpsFileDto } from './daily-ops';
import type {
  IncidentSeverityValue,
  IncidentStatusValue,
  ProductSaleStatusValue,
  ProductTypeValue,
  TaskPriorityValue,
  TaskStatusValue,
  TaskTypeValue,
} from './schemas';

/** Punto del checklist instanciado en una tarea (ronda). */
export interface ChecklistItemDto {
  id: string;
  label: string;
  status: 'pending' | 'ok' | 'issue';
  note: string | null;
  /** Incidencia abierta desde este punto. */
  incidentId?: string | null;
}

export interface TaskDto {
  id: string;
  type: TaskTypeValue;
  status: TaskStatusValue;
  priority: TaskPriorityValue;
  title: string;
  description: string | null;
  facilityId: string | null;
  facilityName: string | null;
  unitId: string | null;
  unitCode: string | null;
  assignedToUserId: string | null;
  assignedToName: string | null;
  createdByUserId: string | null;
  /** Plan de mantenimiento recurrente que la generó (null si es manual). */
  maintenancePlanId: string | null;
  /** Puntos a marcar (rondas). Vacío si la tarea no tiene checklist. */
  checklist: ChecklistItemDto[];
  /** Fotos y documentos (con URL firmada solo en la ficha). */
  photos: OpsFileDto[];
  /** Gasto apuntado desde la tarea. */
  expenseId: string | null;
  /** Coste previsto del plan de mantenimiento que la generó. */
  estimatedCost: number | null;
  /** Proveedor del plan de mantenimiento que la generó. */
  supplierId: string | null;
  dueDate: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface TaskCommentDto {
  id: string;
  taskId: string;
  authorUserId: string | null;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export interface IncidentDto {
  id: string;
  status: IncidentStatusValue;
  severity: IncidentSeverityValue;
  title: string;
  description: string | null;
  facilityId: string | null;
  facilityName: string | null;
  unitId: string | null;
  unitCode: string | null;
  customerId: string | null;
  customerName: string | null;
  contractId: string | null;
  contractNumber: string | null;
  assignedToUserId: string | null;
  assignedToName: string | null;
  reportedByUserId: string | null;
  reportedByName: string | null;
  reportedByExternal: string | null;
  /** El inquilino la ve en su área de clientes. */
  visibleToCustomer: boolean;
  /** Cuándo se espera resolverla (YYYY-MM-DD). */
  expectedDate: string | null;
  /** Texto avisado a todos los inquilinos del local. */
  facilityNotice: string | null;
  category: IncidentCategory;
  /** Fotos y documentos (con URL firmada solo en la ficha). */
  photos: OpsFileDto[];
  /** Plazo de la primera respuesta, según la gravedad. */
  responseDueAt: string | null;
  firstResponseAt: string | null;
  /** Sin responder y con el plazo pasado. */
  responseOverdue: boolean;
  cost: number | null;
  expenseId: string | null;
  insuranceClaimStatus: InsuranceClaimStatus | null;
  insuranceClaimRef: string | null;
  insuranceClaimAmount: number | null;
  occurredAt: string | null;
  resolvedAt: string | null;
  dismissedAt: string | null;
  resolution: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentCommentDto {
  id: string;
  incidentId: string;
  authorUserId: string | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  visibleToCustomer: boolean;
  fromCustomer: boolean;
  photos: { id: string; filename: string; mimeType: string; url: string }[];
}

export interface ProductDto {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  type: ProductTypeValue;
  price: number;
  taxRate: number;
  isActive: boolean;
  totalStock: number;
  minStock: number | null;
  /** Algún local por debajo del mínimo (o sin stock). */
  lowStock: boolean;
  createdAt: string;
  updatedAt: string;
}

export type StockMovementKind = 'adjust' | 'set' | 'sale' | 'sale_cancelled';

export interface ProductStockMovementDto {
  id: string;
  facilityId: string;
  facilityName: string;
  delta: number;
  quantityAfter: number | null;
  kind: StockMovementKind;
  reason: string | null;
  saleId: string | null;
  userName: string | null;
  createdAt: string;
}

export interface ProductStockDto {
  id: string;
  productId: string;
  facilityId: string;
  facilityName: string;
  quantity: number;
  updatedAt: string;
}

export interface ProductSaleItemDto {
  id: string;
  productId: string;
  productName: string;
  unitPrice: number;
  quantity: number;
  taxRate: number;
  lineSubtotal: number;
  lineTotal: number;
}

export interface ProductSaleDto {
  id: string;
  facilityId: string;
  facilityName: string;
  customerId: string | null;
  customerName: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  status: ProductSaleStatusValue;
  total: number;
  /** Lo cobrado sin devolver: cancelar la venta lo devuelve (`invoices:refund`). */
  refundableAmount: number;
  notes: string | null;
  soldByUserId: string | null;
  soldByName: string | null;
  soldAt: string;
  cancelledAt: string | null;
  items: ProductSaleItemDto[];
}
