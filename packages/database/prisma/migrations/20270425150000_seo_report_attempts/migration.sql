-- SEO Avanzado (revisión 2): un informe programado que falla se reintenta
-- (como mucho 4 intentos) sin volver a mandarlo a quien ya lo recibió.
ALTER TABLE "seo_reports" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 1;
