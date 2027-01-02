-- La facturación nocturna mira, contrato a contrato, si el periodo ya está facturado.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "invoices_tenant_contract_period_idx" ON "invoices" ("tenant_id", "contract_id", "period_start");
