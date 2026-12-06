-- Baja única de las «novedades y ofertas» de TrasterOS, por dirección de correo.
-- Cubre los anuncios comerciales, el resumen mensual de novedades y los
-- correos de retención y ofertas. Global (sin tenant): REVOKE al rol de la app.
CREATE TABLE "platform_news_opt_outs" (
  "email" TEXT PRIMARY KEY,
  "opted_out_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  -- unsubscribe_link | digest_link | spam_complaint | profile | admin | migrated
  "source" TEXT NOT NULL,
  -- Quién la pidió (informativo; sin FK: la baja es de la dirección).
  "user_id" UUID,
  "super_admin_id" UUID,
  -- Correo del historial que marcó como spam (sin FK: el historial se purga).
  "email_log_id" UUID,
  CONSTRAINT "platform_news_opt_outs_email_lower" CHECK ("email" = lower(btrim("email")))
);
REVOKE ALL ON "platform_news_opt_outs" FROM storageos_app;

-- Marca de la queja de spam en el historial de correos de la plataforma.
ALTER TABLE "platform_email_logs" ADD COLUMN "complained_at" TIMESTAMPTZ(6);

-- 1) Bajas de los anuncios comerciales (por usuario) → por dirección.
INSERT INTO "platform_news_opt_outs" ("email", "opted_out_at", "source", "user_id")
SELECT DISTINCT ON (lower(btrim("email"))) lower(btrim("email")), "platform_news_opt_out_at", 'migrated', "id"
FROM "users"
WHERE "platform_news_opt_out_at" IS NOT NULL AND btrim("email") <> ''
ORDER BY lower(btrim("email")), "platform_news_opt_out_at" ASC
ON CONFLICT ("email") DO NOTHING;

-- 2) Bajas del resumen mensual de novedades (preferencia del usuario) → por dirección.
INSERT INTO "platform_news_opt_outs" ("email", "opted_out_at", "source", "user_id")
SELECT DISTINCT ON (lower(btrim("email"))) lower(btrim("email")), now(), 'migrated', "id"
FROM "users"
WHERE "email_notice_prefs" ->> 'product_updates_digest' = 'false' AND btrim("email") <> ''
ORDER BY lower(btrim("email")), "id"
ON CONFLICT ("email") DO NOTHING;
UPDATE "users" SET "email_notice_prefs" = "email_notice_prefs" - 'product_updates_digest'
WHERE "email_notice_prefs" ? 'product_updates_digest';

-- 3) Quejas de spam de correos de la plataforma: eran supresiones «solo
-- comerciales» sin tenant que cortaban las campañas de TODOS los tenants y que
-- los envíos de la plataforma no consultaban. Pasan a la baja de la dirección.
INSERT INTO "platform_news_opt_outs" ("email", "opted_out_at", "source")
SELECT DISTINCT ON (lower(btrim("email"))) lower(btrim("email")), "created_at", 'spam_complaint'
FROM "email_suppressions"
WHERE "tenant_id" IS NULL AND "scope" = 'marketing'
ORDER BY lower(btrim("email")), "created_at" ASC
ON CONFLICT ("email") DO NOTHING;
DELETE FROM "email_suppressions" WHERE "tenant_id" IS NULL AND "scope" = 'marketing';
