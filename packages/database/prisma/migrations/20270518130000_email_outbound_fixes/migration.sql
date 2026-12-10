-- Qué correos salieron por el proveedor de respaldo (antes se deducía mal por
-- el nombre del proveedor).
ALTER TABLE "platform_email_logs" ADD COLUMN "via_fallback" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "communications" ADD COLUMN "via_fallback" BOOLEAN NOT NULL DEFAULT false;

-- Los ajustes de correo son un solo registro: se quitan los de más (se conserva
-- el más antiguo, que es el que se venía leyendo) y se impide crear otro.
DELETE FROM "platform_email_settings"
 WHERE "id" <> (
   SELECT "id" FROM "platform_email_settings" ORDER BY "created_at" ASC, "id" ASC LIMIT 1
 );
CREATE UNIQUE INDEX "platform_email_settings_singleton" ON "platform_email_settings" ((true));
