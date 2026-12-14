import type { ImportFieldDef } from './columns';

/**
 * Catálogo de campos de cada importador: lo que se enseña al relacionar las
 * columnas, las cabeceras de la plantilla (las etiquetas) y su ejemplo.
 * La etiqueta también vale como cabecera al importar.
 */

const CUSTOMER_NAME = 'Nombre y apellidos o razón social';
const TENANT_CUSTOMER = 'Email o documento del inquilino';
const DATE_HINT = 'dd/mm/aaaa o aaaa-mm-dd';
const UNIT_SIZE = 'Ancho y fondo, o superficie (m²)';
const LEGACY_CUSTOMER = 'Email, documento o nombre del inquilino';
const LEGACY_AMOUNT = 'Total o base imponible';

export const CUSTOMER_IMPORT_FIELDS = [
  {
    key: 'customerType',
    label: 'Tipo de cliente',
    required: false,
    example: 'particular',
    hint: 'particular o empresa (vacío = particular)',
  },
  { key: 'firstName', label: 'Nombre', required: false, example: 'Ana', anyOf: CUSTOMER_NAME },
  {
    key: 'lastName',
    label: 'Apellidos',
    required: false,
    example: 'García López',
    anyOf: CUSTOMER_NAME,
  },
  {
    key: 'companyName',
    label: 'Razón social',
    required: false,
    example: '',
    hint: 'solo empresas',
    anyOf: CUSTOMER_NAME,
  },
  { key: 'documentType', label: 'Tipo de documento', required: false, example: 'DNI' },
  {
    key: 'documentNumber',
    label: 'Documento',
    required: false,
    example: '12345678Z',
    hint: 'DNI, NIE o CIF',
  },
  { key: 'email', label: 'Email', required: false, example: 'ana.garcia@example.com' },
  { key: 'phone', label: 'Teléfono', required: false, example: '+34 600 123 456' },
  { key: 'address', label: 'Dirección', required: false, example: 'Calle Mayor 1' },
  { key: 'city', label: 'Población', required: false, example: 'Madrid' },
  { key: 'postalCode', label: 'Código postal', required: false, example: '28001' },
  {
    key: 'country',
    label: 'País',
    required: false,
    example: 'ES',
    hint: 'código de 2 letras (vacío = ES)',
  },
  { key: 'emergencyContactName', label: 'Contacto de emergencia', required: false, example: '' },
  { key: 'emergencyContactPhone', label: 'Teléfono de emergencia', required: false, example: '' },
  { key: 'notes', label: 'Notas', required: false, example: '' },
  {
    key: 'tags',
    label: 'Etiquetas',
    required: false,
    example: 'vip;empresa',
    hint: 'separadas por punto y coma',
  },
] as const satisfies readonly ImportFieldDef[];

export const UNIT_IMPORT_FIELDS = [
  {
    key: 'facility',
    label: 'Local',
    required: true,
    example: 'Local Centro',
    hint: 'nombre exacto del local en TrasterOS',
  },
  {
    key: 'unitType',
    label: 'Tipo de trastero',
    required: true,
    example: 'Mediano',
    hint: 'nombre exacto del tipo en TrasterOS',
  },
  { key: 'code', label: 'Código', required: true, example: 'A-101' },
  { key: 'widthM', label: 'Ancho (m)', required: false, example: '2', anyOf: UNIT_SIZE },
  { key: 'depthM', label: 'Fondo (m)', required: false, example: '2,5', anyOf: UNIT_SIZE },
  {
    key: 'areaM2',
    label: 'Superficie (m²)',
    required: false,
    example: '',
    hint: 'si no hay ancho y fondo: se reparte en un cuadrado (ancho = fondo = √m²)',
    anyOf: UNIT_SIZE,
  },
  {
    key: 'heightM',
    label: 'Alto (m)',
    required: false,
    example: '2,4',
    hint: 'vacío = 2,5 m',
  },
  {
    key: 'basePriceMonthly',
    label: 'Precio mensual',
    required: false,
    example: '75',
    hint: 'sin IVA',
  },
  { key: 'notes', label: 'Notas', required: false, example: '' },
] as const satisfies readonly ImportFieldDef[];

export const CONTRACT_IMPORT_FIELDS = [
  {
    key: 'customerEmail',
    label: 'Email del inquilino',
    required: false,
    example: 'ana.garcia@example.com',
    anyOf: TENANT_CUSTOMER,
  },
  {
    key: 'customerDocument',
    label: 'Documento del inquilino',
    required: false,
    example: '12345678Z',
    anyOf: TENANT_CUSTOMER,
  },
  { key: 'unitCode', label: 'Código del trastero', required: true, example: 'A-101' },
  {
    key: 'facility',
    label: 'Local',
    required: false,
    example: 'Local Centro',
    hint: 'solo si el código se repite en varios locales',
  },
  {
    key: 'startDate',
    label: 'Fecha de inicio',
    required: true,
    example: '01/01/2026',
    hint: DATE_HINT,
  },
  { key: 'endDate', label: 'Fecha de fin', required: false, example: '', hint: DATE_HINT },
  {
    key: 'priceMonthly',
    label: 'Cuota mensual',
    required: true,
    example: '75',
    hint: 'sin IVA',
  },
  {
    key: 'billingCycle',
    label: 'Periodicidad',
    required: false,
    example: 'mensual',
    hint: 'mensual, semanal o diaria (vacío = mensual)',
  },
  { key: 'depositAmount', label: 'Fianza', required: false, example: '75' },
  {
    key: 'discountAmount',
    label: 'Descuento mensual',
    required: false,
    example: '',
    hint: 'importe que se resta de la cuota',
  },
  { key: 'notes', label: 'Notas', required: false, example: 'Importado' },
] as const satisfies readonly ImportFieldDef[];

export const SEPA_MANDATE_IMPORT_FIELDS = [
  {
    key: 'customerEmail',
    label: 'Email del inquilino',
    required: false,
    example: 'ana.garcia@example.com',
    anyOf: TENANT_CUSTOMER,
  },
  {
    key: 'customerDocument',
    label: 'Documento del inquilino',
    required: false,
    example: '12345678Z',
    anyOf: TENANT_CUSTOMER,
  },
  { key: 'iban', label: 'IBAN', required: true, example: 'ES91 2100 0418 4502 0005 1332' },
  { key: 'bic', label: 'BIC', required: false, example: 'CAIXESBBXXX' },
  {
    key: 'signedAt',
    label: 'Fecha de firma',
    required: true,
    example: '15/03/2024',
    hint: DATE_HINT,
  },
  {
    key: 'reference',
    label: 'Referencia del mandato',
    required: false,
    example: 'MND-000123',
    hint: 'la del programa anterior; vacía = se genera una',
  },
  {
    key: 'alreadyCollected',
    label: 'Ya cobrado',
    required: false,
    example: 'sí',
    hint: 'sí si ya se ha cobrado algún recibo con este mandato',
  },
] as const satisfies readonly ImportFieldDef[];

const EXPENSE_AMOUNT = 'Importe o base imponible';

export const EXPENSE_IMPORT_FIELDS = [
  { key: 'expenseDate', label: 'Fecha', required: true, example: '05/10/2026', hint: DATE_HINT },
  { key: 'description', label: 'Concepto', required: true, example: 'Luz del local' },
  {
    key: 'amount',
    label: 'Importe',
    required: false,
    example: '',
    hint: 'total si no hay desglose',
    anyOf: EXPENSE_AMOUNT,
  },
  {
    key: 'baseAmount',
    label: 'Base imponible',
    required: false,
    example: '100,00',
    anyOf: EXPENSE_AMOUNT,
  },
  { key: 'vatRate', label: 'IVA (%)', required: false, example: '21' },
  { key: 'withholdingRate', label: 'Retención (%)', required: false, example: '0' },
  {
    key: 'withholdingModel',
    label: 'Modelo de retención',
    required: false,
    example: '',
    hint: '111 o 115',
  },
  { key: 'category', label: 'Categoría', required: false, example: 'Suministros' },
  { key: 'facility', label: 'Local', required: false, example: '' },
  { key: 'vendor', label: 'Proveedor', required: false, example: 'Eléctrica Ejemplo SA' },
  { key: 'vendorTaxId', label: 'NIF del proveedor', required: false, example: 'A12345674' },
  { key: 'invoiceNumber', label: 'Número de factura', required: false, example: 'E-2026-1234' },
  { key: 'paid', label: 'Pagado', required: false, example: 'sí', hint: 'sí o no (vacío = sí)' },
  { key: 'paymentMethod', label: 'Forma de pago', required: false, example: 'Domiciliación' },
  { key: 'dueDate', label: 'Vencimiento', required: false, example: '', hint: DATE_HINT },
  { key: 'notes', label: 'Notas', required: false, example: '' },
] as const satisfies readonly ImportFieldDef[];

const LEAD_CONTACT = 'Nombre, email o teléfono';

export const LEAD_IMPORT_FIELDS = [
  { key: 'firstName', label: 'Nombre', required: false, example: 'Ana', anyOf: LEAD_CONTACT },
  { key: 'lastName', label: 'Apellidos', required: false, example: 'García', anyOf: LEAD_CONTACT },
  { key: 'companyName', label: 'Empresa', required: false, example: '', anyOf: LEAD_CONTACT },
  {
    key: 'email',
    label: 'Email',
    required: false,
    example: 'ana@ejemplo.com',
    anyOf: LEAD_CONTACT,
  },
  { key: 'phone', label: 'Teléfono', required: false, example: '600111222', anyOf: LEAD_CONTACT },
  { key: 'source', label: 'Origen', required: false, example: 'Idealista' },
  { key: 'facility', label: 'Local', required: false, example: '' },
  { key: 'unitType', label: 'Tamaño', required: false, example: '' },
  {
    key: 'status',
    label: 'Estado',
    required: false,
    example: 'Nuevo',
    hint: 'nuevo, contactado, cualificado o perdido',
  },
  { key: 'budget', label: 'Presupuesto', required: false, example: '60' },
  {
    key: 'message',
    label: 'Mensaje',
    required: false,
    example: 'Busca un trastero de 5 m² para muebles',
  },
  {
    key: 'date',
    label: 'Fecha de contacto',
    required: false,
    example: '01/10/2026',
    hint: DATE_HINT,
  },
] as const satisfies readonly ImportFieldDef[];

/** Importadores con relación de columnas guardable. */
/** Saldos pendientes del sistema anterior (deudas o saldos a favor). */
export const LEGACY_BALANCES_IMPORT_FIELDS = [
  {
    key: 'customerEmail',
    label: 'Email del inquilino',
    required: false,
    example: 'ana.garcia@example.com',
    anyOf: TENANT_CUSTOMER,
  },
  {
    key: 'customerDocument',
    label: 'DNI, NIE o CIF del inquilino',
    required: false,
    example: '12345678Z',
    anyOf: TENANT_CUSTOMER,
  },
  {
    key: 'contractNumber',
    label: 'Número de contrato',
    required: false,
    example: '',
    hint: 'el de TrasterOS; vacío = el único contrato vivo del inquilino',
  },
  { key: 'unitCode', label: 'Código del trastero', required: false, example: 'A-12' },
  {
    key: 'legacyNumber',
    label: 'Número de la factura original',
    required: false,
    example: 'F-2024-0153',
    hint: 'vacío = un total único por inquilino',
  },
  {
    key: 'legacyIssueDate',
    label: 'Fecha de la factura original',
    required: false,
    example: '01/11/2024',
    hint: DATE_HINT,
  },
  {
    key: 'dueDate',
    label: 'Vencimiento',
    required: false,
    example: '15/11/2024',
    hint: 'vacío = ya vencido',
  },
  { key: 'concept', label: 'Concepto', required: false, example: 'Alquiler noviembre 2024' },
  {
    key: 'amount',
    label: 'Importe pendiente con IVA',
    required: true,
    example: '60,50',
    hint: 'negativo = a favor del inquilino',
  },
  {
    key: 'balanceType',
    label: 'Tipo (deuda o a favor)',
    required: false,
    example: 'deuda',
  },
] as const satisfies readonly ImportFieldDef[];

/** Histórico de facturación del sistema anterior (solo consulta). */
export const LEGACY_INVOICE_IMPORT_FIELDS = [
  {
    key: 'customerEmail',
    label: 'Email del inquilino',
    required: false,
    example: 'ana.garcia@example.com',
    anyOf: LEGACY_CUSTOMER,
  },
  {
    key: 'customerDocument',
    label: 'DNI/NIE/CIF del inquilino',
    required: false,
    example: '12345678Z',
    anyOf: LEGACY_CUSTOMER,
  },
  {
    key: 'customerName',
    label: 'Nombre del inquilino',
    required: false,
    example: 'Ana García',
    anyOf: LEGACY_CUSTOMER,
  },
  {
    key: 'contractNumber',
    label: 'Número de contrato (de TrasterOS)',
    required: false,
    example: '',
  },
  { key: 'unitCode', label: 'Trastero', required: false, example: 'A12' },
  { key: 'number', label: 'Número de factura', required: true, example: 'F2024/0153' },
  {
    key: 'issueDate',
    label: 'Fecha de la factura',
    required: true,
    example: '01/03/2024',
    hint: DATE_HINT,
  },
  { key: 'dueDate', label: 'Vencimiento', required: false, example: '15/03/2024' },
  { key: 'concept', label: 'Concepto', required: false, example: 'Alquiler marzo 2024' },
  {
    key: 'base',
    label: 'Base imponible',
    required: false,
    example: '50,00',
    anyOf: LEGACY_AMOUNT,
  },
  { key: 'taxAmount', label: 'IVA', required: false, example: '10,50' },
  { key: 'total', label: 'Total', required: false, example: '60,50', anyOf: LEGACY_AMOUNT },
  { key: 'amountPaid', label: 'Cobrado', required: false, example: '60,50' },
  { key: 'outstanding', label: 'Pendiente', required: false, example: '' },
  {
    key: 'status',
    label: 'Estado (pagada, pendiente o anulada)',
    required: false,
    example: 'pagada',
  },
  { key: 'paidAt', label: 'Fecha de pago', required: false, example: '10/03/2024' },
  { key: 'sourceSystem', label: 'Programa de origen', required: false, example: '' },
] as const satisfies readonly ImportFieldDef[];

/**
 * Entradas de blog (las de cada negocio y las de trasteros.pro). Entran siempre
 * en borrador y sin portada: la foto se sube después en el editor. Una entrada
 * cuya dirección ya existe se salta.
 */
export const BLOG_POST_IMPORT_FIELDS = [
  {
    key: 'title',
    label: 'Título',
    required: true,
    example: '¿Qué tamaño de trastero necesito?',
  },
  {
    key: 'content',
    label: 'Contenido',
    required: true,
    example:
      '## Cómo calcularlo\n\nMide lo que vas a guardar y suma un poco de margen para moverte dentro.',
    hint: 'en Markdown, como en el editor: ## para los subtítulos, **negrita**, listas y enlaces',
  },
  {
    key: 'excerpt',
    label: 'Resumen',
    required: false,
    example: 'Una guía rápida para elegir el tamaño de trastero sin pagar de más.',
  },
  {
    key: 'slug',
    label: 'Dirección',
    required: false,
    example: '',
    hint: 'vacía: sale del título',
  },
  {
    key: 'categories',
    label: 'Categorías',
    required: false,
    example: 'Consejos, Tamaños',
    hint: 'separadas por comas, como mucho 3',
  },
  { key: 'authorName', label: 'Autor', required: false, example: '' },
  { key: 'seoTitle', label: 'Título para Google', required: false, example: '' },
  { key: 'seoDescription', label: 'Descripción para Google', required: false, example: '' },
  {
    key: 'coverImageAlt',
    label: 'Texto alternativo de la portada',
    required: false,
    example: '',
    hint: 'la foto se sube después en el editor',
  },
] as const satisfies readonly ImportFieldDef[];

export const IMPORTERS = [
  'customers',
  'units',
  'contracts',
  'sepa-mandates',
  'expenses',
  'leads',
  'legacy-balances',
  'legacy-invoices',
  'blog-posts',
] as const;
export type Importer = (typeof IMPORTERS)[number];

/** Catálogo de cada importador. Los nuevos se añaden aquí. */
export const IMPORT_FIELDS_BY_IMPORTER: Record<Importer, readonly ImportFieldDef[]> = {
  customers: CUSTOMER_IMPORT_FIELDS,
  units: UNIT_IMPORT_FIELDS,
  contracts: CONTRACT_IMPORT_FIELDS,
  'sepa-mandates': SEPA_MANDATE_IMPORT_FIELDS,
  expenses: EXPENSE_IMPORT_FIELDS,
  leads: LEAD_IMPORT_FIELDS,
  'legacy-balances': LEGACY_BALANCES_IMPORT_FIELDS,
  'legacy-invoices': LEGACY_INVOICE_IMPORT_FIELDS,
  'blog-posts': BLOG_POST_IMPORT_FIELDS,
};

/** Clave de campo de un catálogo. */
export type ImportFieldKey<T extends readonly ImportFieldDef[]> = T[number]['key'];
