-- Analítica y publicidad de la web de cada negocio: Google Tag Manager, Google Ads
-- y qué se mide. Lo que había (GA4 directo) sigue igual.
ALTER TABLE "tenants"
  ADD COLUMN "web_analytics_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "gtm_container_id" TEXT,
  ADD COLUMN "ga4_via_gtm" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "google_ads_id" TEXT,
  ADD COLUMN "web_ecommerce_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "web_attribution_enabled" BOOLEAN NOT NULL DEFAULT true;
