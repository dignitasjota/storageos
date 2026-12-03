-- Seguros: cada contrato guarda los periodos en que tuvo seguro (qué plan, con
-- qué prima y cobertura, desde y hasta), para saber qué unidades están
-- aseguradas en una fecha y hacer el resumen mensual de seguros. La prima,
-- la cobertura y el IVA se congelan como en el contrato.
--
-- `starts_with_contract`: el periodo empieza con el contrato (se puso al darlo
-- de alta o antes de firmarlo). Si luego cambia la fecha de inicio (borrador
-- editado, apertura de un local), el periodo la sigue.
CREATE TABLE contract_insurance_periods (
  id                    UUID NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contract_id           UUID NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  insurance_plan_id     UUID REFERENCES insurance_plans(id) ON DELETE SET NULL,
  plan_name             TEXT NOT NULL,
  monthly_premium       DECIMAL(10, 2) NOT NULL,
  coverage_amount       DECIMAL(12, 2) NOT NULL DEFAULT 0,
  tax_rate              DECIMAL(5, 2) NOT NULL DEFAULT 21,
  starts_on             DATE NOT NULL,
  ends_on               DATE,
  starts_with_contract  BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT contract_insurance_periods_pkey PRIMARY KEY (id),
  CONSTRAINT contract_insurance_periods_dates_check CHECK (ends_on IS NULL OR ends_on >= starts_on)
);

-- Un solo periodo abierto por contrato.
CREATE UNIQUE INDEX contract_insurance_periods_open_key
  ON contract_insurance_periods (contract_id) WHERE ends_on IS NULL;
CREATE INDEX contract_insurance_periods_contract_idx
  ON contract_insurance_periods (contract_id, starts_on);
CREATE INDEX contract_insurance_periods_tenant_idx
  ON contract_insurance_periods (tenant_id, starts_on);

ALTER TABLE contract_insurance_periods ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON contract_insurance_periods FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON contract_insurance_periods TO storageos_app;

-- Relleno: cada contrato con seguro tiene un periodo desde su fecha de inicio
-- con la prima congelada. Los terminados o cancelados lo cierran en su fecha
-- de fin (o el día en que acabaron, en hora de Madrid). No se sabe si antes
-- tuvo otro plan: ese historial empieza hoy.
INSERT INTO contract_insurance_periods (
  tenant_id, contract_id, insurance_plan_id, plan_name, monthly_premium,
  coverage_amount, tax_rate, starts_on, ends_on, starts_with_contract
)
SELECT c.tenant_id, c.id, c.insurance_plan_id, p.name, c.insurance_price,
       p.coverage_amount, p.tax_rate, c.start_date, x.ends_on, true
FROM contracts c
JOIN insurance_plans p ON p.id = c.insurance_plan_id
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN c.status = 'ended'
      THEN COALESCE(c.end_date, (c.ended_at AT TIME ZONE 'Europe/Madrid')::date)
    WHEN c.status = 'cancelled'
      THEN COALESCE(c.end_date, (c.cancelled_at AT TIME ZONE 'Europe/Madrid')::date, c.start_date)
  END AS ends_on
) x
WHERE c.insurance_price IS NOT NULL
  AND c.deleted_at IS NULL
  AND (x.ends_on IS NULL OR x.ends_on >= c.start_date);

-- Baja: el día en que el inquilino avisó (el preaviso cuenta desde él). Los
-- contratos con la baja pedida antes de esto toman el día en que se pidió.
ALTER TABLE contracts ADD COLUMN notice_received_on DATE;
UPDATE contracts
SET notice_received_on = (ending_requested_at AT TIME ZONE 'Europe/Madrid')::date
WHERE ending_requested_at IS NOT NULL AND status IN ('ending', 'ended');
