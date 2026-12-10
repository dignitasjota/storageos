-- Páginas legales de la plataforma: retirar una petición de aceptación y saber
-- si el correo de un cambio importante salió.
ALTER TABLE "platform_legal_versions"
  ADD COLUMN "withdrawn_at" TIMESTAMPTZ(6),
  ADD COLUMN "notice_sent_at" TIMESTAMPTZ(6),
  ADD COLUMN "notice_recipients" INTEGER,
  ADD COLUMN "notice_error" TEXT;

-- Los avisos anteriores se dan por enviados (no se sabe a cuántos).
UPDATE "platform_legal_versions" SET "notice_sent_at" = "created_at" WHERE "notify_tenants";

-- Lo guardado antes de que existieran las versiones: se conserva su texto.
INSERT INTO "platform_legal_versions" ("slug", "title", "content", "created_at")
SELECT d."slug", d."title", d."content", d."updated_at"
FROM "platform_legal_documents" d
WHERE NOT EXISTS (
  SELECT 1 FROM "platform_legal_versions" v
  WHERE v."slug" = d."slug" AND v."title" = d."title" AND v."content" = d."content"
);
