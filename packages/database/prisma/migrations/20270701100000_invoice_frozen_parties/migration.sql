-- Datos del emisor y del cliente congelados al emitir: el PDF de una factura que
-- ya no es borrador deja de cambiar con las fichas.

ALTER TABLE "invoices" ADD COLUMN "issuer_snapshot" JSONB;
ALTER TABLE "invoices" ADD COLUMN "recipient_snapshot" JSONB;

-- Las ya emitidas: del emisor no había nada guardado, así que quedan con los
-- datos de HOY (marcadas con `backfilled`). No se toca ningún PDF, huella ni
-- registro de Veri*Factu.
UPDATE "invoices" i
SET "issuer_snapshot" = jsonb_build_object(
  'name', t."name",
  'legalName', t."billing_legal_name",
  'taxId', t."tax_id",
  'country', t."country",
  'billingEmail', t."billing_email",
  'address', CONCAT_WS(', ',
    NULLIF(t."billing_address", ''),
    NULLIF(CONCAT_WS(' ', NULLIF(t."billing_postal_code", ''), NULLIF(t."billing_city", '')), '')
  ),
  'managedBy', NULL,
  'backfilled', true
)
FROM "tenants" t
WHERE i."tenant_id" = t."id"
  AND i."owner_id" IS NULL
  AND i."issuer_snapshot" IS NULL
  AND i."status" <> 'draft'
  AND i."invoice_number" NOT LIKE 'DRAFT-%';

-- Las de propietarios (plan Administrador).
UPDATE "invoices" i
SET "issuer_snapshot" = jsonb_build_object(
  'name', o."legal_name",
  'legalName', NULL,
  'taxId', o."tax_id",
  'country', t."country",
  'billingEmail', o."email",
  'address', CONCAT_WS(', ',
    NULLIF(o."address", ''),
    NULLIF(CONCAT_WS(' ', NULLIF(o."postal_code", ''), NULLIF(o."city", '')), '')
  ),
  'managedBy', t."name",
  'backfilled', true
)
FROM "owners" o, "tenants" t
WHERE i."owner_id" = o."id"
  AND i."tenant_id" = t."id"
  AND i."issuer_snapshot" IS NULL
  AND i."status" <> 'draft'
  AND i."invoice_number" NOT LIKE 'DRAFT-%';

-- Cliente: las que ya tienen nombre, NIF y domicilio congelados usan esos. Al
-- resto (justificantes de fianza y saldos anteriores, sobre todo) se les guarda
-- lo que dice hoy la ficha, con «Facturar a otros datos» si lo tiene.
UPDATE "invoices" i
SET "recipient_snapshot" = CASE
  WHEN COALESCE(c."bill_to_name", '') <> '' AND COALESCE(c."bill_to_tax_id", '') <> '' THEN
    jsonb_build_object(
      'customerType', 'business',
      'firstName', NULL,
      'lastName', NULL,
      'companyName', c."bill_to_name",
      'documentType', 'NIF',
      'documentNumber', c."bill_to_tax_id",
      'address', c."bill_to_address",
      'postalCode', c."bill_to_postal_code",
      'city', c."bill_to_city",
      'country', UPPER(COALESCE(c."bill_to_country", c."country", 'ES')),
      'backfilled', true
    )
  ELSE
    jsonb_build_object(
      'customerType', c."customer_type",
      'firstName', c."first_name",
      'lastName', c."last_name",
      'companyName', c."company_name",
      'documentType', c."document_type",
      'documentNumber', c."document_number",
      'address', c."address",
      'postalCode', c."postal_code",
      'city', c."city",
      'country', c."country",
      'backfilled', true
    )
  END
FROM "customers" c
WHERE i."customer_id" = c."id"
  AND i."recipient_snapshot" IS NULL
  AND i."customer_name_snapshot" IS NULL
  AND i."status" <> 'draft'
  AND i."invoice_number" NOT LIKE 'DRAFT-%';
