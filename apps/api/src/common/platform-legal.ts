import {
  DEFAULT_LEGAL_DOCUMENTS,
  LEGAL_PLACEHOLDERS,
  fillLegalPlaceholders,
  type LegalDocumentDto,
  type LegalFillDataDto,
  type LegalSlug,
} from '@storageos/shared';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** Datos fiscales de Facturación SaaS para rellenar los huecos de los textos. */
export async function legalFillData(admin: PrismaAdminService): Promise<LegalFillDataDto> {
  const b = await admin.platformBillingSettings.findFirst();
  const fields: Record<string, string | null | undefined> = {
    taxId: b?.taxId,
    address: [b?.address, b?.postalCode, b?.city].filter(Boolean).join(', ') || null,
    city: b?.city,
  };
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const p of LEGAL_PLACEHOLDERS) {
    const v = fields[p.field]?.trim();
    if (v) values[p.key] = v;
    else missing.push(p.label);
  }
  if (b?.legalName?.trim()) values['**TrasterOS**'] = `**${b.legalName.trim()}**`;
  return { values, missing };
}

/**
 * El texto que se está publicando: el guardado en el panel o, si no se ha
 * guardado ninguno, el de serie con los datos fiscales que haya.
 */
export async function publishedLegalDocument(
  admin: PrismaAdminService,
  slug: LegalSlug,
): Promise<LegalDocumentDto> {
  const row = await admin.platformLegalDocument.findUnique({ where: { slug } });
  if (row) {
    return { slug, title: row.title, content: row.content, updatedAt: row.updatedAt.toISOString() };
  }
  const def = DEFAULT_LEGAL_DOCUMENTS[slug];
  const { values } = await legalFillData(admin);
  return {
    slug,
    title: def.title,
    content: fillLegalPlaceholders(def.content, values),
    updatedAt: null,
  };
}

/**
 * La versión guardada del texto que se está publicando (la crea si no existe):
 * así queda el texto exacto de lo que alguien acepta, aunque venga de serie.
 */
export async function ensureCurrentLegalVersion(
  admin: PrismaAdminService,
  slug: LegalSlug,
): Promise<{ id: string; title: string; content: string; createdAt: Date }> {
  const doc = await publishedLegalDocument(admin, slug);
  return admin.$transaction(async (tx) => {
    // Dos altas a la vez no crean dos versiones iguales.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`legal-version:${slug}`}))`;
    const existing = await tx.platformLegalVersion.findFirst({
      where: { slug, title: doc.title, content: doc.content },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return (
      existing ??
      tx.platformLegalVersion.create({
        data: { slug, title: doc.title, content: doc.content, createdAt: new Date() },
      })
    );
  });
}
