import { isValidSpanishTaxId } from '@storageos/shared';

import { maskDocumentNumber } from '../mask-document';

import type { PrismaAdminService } from '../../modules/database/prisma-admin.service';

/**
 * Lo que no ve quien entra en un negocio con el rol soporte: el documento de
 * identidad de los inquilinos, esté en el campo que esté (ficha, buscador,
 * factura, texto de un contrato firmado, CSV…), y los enlaces a ficheros que lo
 * llevan.
 *
 * Se busca por valor en toda la respuesta: los documentos guardados del negocio
 * y, además, cualquier DNI o NIE válido (uno antiguo escrito en un contrato o
 * en un mensaje). El NIF del propio negocio y el de sus propietarios no se
 * tocan.
 */
export interface IdentityData {
  tenantId: string;
  /** Documentos que se ocultan, normalizados. */
  hidden: Set<string>;
  /** NIF del negocio y de los propietarios, normalizados. */
  visible: Set<string>;
}

const normalize = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Menos de cuatro cifras no es un documento («pendiente», «-»). */
const looksLikeDocument = (value: string): boolean =>
  value.length >= 5 && value.replace(/\D/g, '').length >= 4;

const PERSON_ID = /^(?:\d{8}|[XYZ]\d{7})[A-Z]$/;
const WORD = /[A-Za-z0-9]+/g;
/** Lo que puede ir dentro de un documento: «12.345.678-Z», «X 1234567 L». */
const INSIDE = /^[ .\-/]$/;
const MAX_WORDS = 5;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Carpetas del negocio con ficheros que identifican a un inquilino: lo que ha
 * subido o enviado, sus facturas, su contrato y sus anexos, el depósito de la
 * fianza y los documentos de un impago.
 */
const identityFile = (tenantId: string) =>
  new RegExp(
    `/${tenantId}/(?:(?:customers|collections|chat|whatsapp|invoices)/|contracts/(?:[0-9a-f-]{36,}\\.pdf|[0-9a-f-]{36}/(?:annexes|deposit-registry)/))`,
    'i',
  );
/** Enlaces sin sesión que descargan un PDF o un Excel con documentos. */
const PUBLIC_FILE_LINK = /(\/public\/(?:invoices|accountant-reports)\/)[A-Za-z0-9._~%-]{16,}/g;

function maskText(text: string, data: IdentityData): string {
  if (UUID.test(text) || text.startsWith('data:')) return text;
  if (text.includes('X-Amz-Signature=') && identityFile(data.tenantId).test(text.split('?')[0]!)) {
    return '';
  }
  const source = text.replace(PUBLIC_FILE_LINK, '$1enlace');
  const words = [...source.matchAll(WORD)].map((m) => ({
    value: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }));
  let out = '';
  let copied = 0;
  for (let i = 0; i < words.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(i + MAX_WORDS, words.length); j++) {
      const word = words[j]!;
      if (j > i && !INSIDE.test(source.slice(words[j - 1]!.end, word.start))) break;
      joined += word.value.toUpperCase();
      // Con el prefijo de país de un NIF intracomunitario también.
      const candidates = joined.startsWith('ES') ? [joined, joined.slice(2)] : [joined];
      if (candidates.some((c) => data.visible.has(c))) continue;
      const found = candidates.some(
        (c) => data.hidden.has(c) || (PERSON_ID.test(c) && isValidSpanishTaxId(c)),
      );
      if (!found) continue;
      const start = words[i]!.start;
      out += source.slice(copied, start) + maskDocumentNumber(source.slice(start, word.end));
      copied = word.end;
      i = j;
      break;
    }
  }
  return out + source.slice(copied);
}

export function maskIdentity(value: unknown, data: IdentityData): unknown {
  if (typeof value === 'string') return maskText(value, data);
  if (Array.isArray(value)) return value.map((v) => maskIdentity(v, data));
  if (!value || typeof value !== 'object') return value;
  // Fechas, ficheros y demás objetos con clase se dejan tal cual.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskIdentity(v, data)]),
  );
}

export async function loadIdentityData(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<IdentityData> {
  // Las fichas de propietarios y las de la plataforma no son inquilinos.
  const tenantCustomer = { ownerId: null, platformTenantId: null };
  const [customers, invoices, authorized, tenant, owners] = await Promise.all([
    admin.customer.findMany({
      where: { tenantId, documentNumber: { not: null }, ...tenantCustomer },
      select: { documentNumber: true },
    }),
    // El documento que quedó congelado en cada factura puede ser el de antes.
    admin.invoice.findMany({
      where: { tenantId, customerTaxIdSnapshot: { not: null }, customer: tenantCustomer },
      select: { customerTaxIdSnapshot: true },
      distinct: ['customerTaxIdSnapshot'],
    }),
    admin.customerAuthorizedPerson.findMany({
      where: { tenantId, documentNumber: { not: null } },
      select: { documentNumber: true },
    }),
    admin.tenant.findUnique({ where: { id: tenantId }, select: { taxId: true } }),
    admin.owner.findMany({ where: { tenantId }, select: { taxId: true } }),
  ]);
  const set = (values: (string | null | undefined)[]) =>
    new Set(values.map((v) => normalize(v ?? '')).filter(looksLikeDocument));
  return {
    tenantId,
    hidden: set([
      ...customers.map((c) => c.documentNumber),
      ...invoices.map((i) => i.customerTaxIdSnapshot),
      ...authorized.map((a) => a.documentNumber),
    ]),
    visible: set([tenant?.taxId, ...owners.map((o) => o.taxId)]),
  };
}
