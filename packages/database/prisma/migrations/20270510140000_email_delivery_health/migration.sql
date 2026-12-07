-- Salud de la entrega de los correos (mejoras de Comunicación, diciembre de 2026).
--
-- Umbrales editables desde «Correos enviados → Salud»: si en los últimos 30
-- días la tasa de rebotes, de quejas de spam o de fallos de los correos de la
-- plataforma (en total o por proveedor) o de los de los tenants pasa de su
-- umbral, sale un aviso en «Hoy» del super admin. `health_min_volume` evita
-- avisos con muy pocos correos (un rebote entre tres no es una mala racha).
-- `platform_email_settings` ya es global con REVOKE: solo se añaden columnas.
ALTER TABLE "platform_email_settings"
  ADD COLUMN "health_bounce_pct" DOUBLE PRECISION NOT NULL DEFAULT 3,
  ADD COLUMN "health_complaint_pct" DOUBLE PRECISION NOT NULL DEFAULT 0.1,
  ADD COLUMN "health_failure_pct" DOUBLE PRECISION NOT NULL DEFAULT 5,
  ADD COLUMN "health_min_volume" INTEGER NOT NULL DEFAULT 50;

ALTER TABLE "platform_email_settings"
  ADD CONSTRAINT "platform_email_settings_health_pct_check" CHECK (
    "health_bounce_pct" > 0 AND "health_bounce_pct" <= 100
    AND "health_complaint_pct" > 0 AND "health_complaint_pct" <= 100
    AND "health_failure_pct" > 0 AND "health_failure_pct" <= 100
    AND "health_min_volume" >= 1
  );
