-- Anuncios del panel admin: mejoras de Comunicación (2026-12-07).

-- De dónde sale cada anuncio: `campaign` (la pantalla Anuncios) o `direct`
-- (mensaje a tenants elegidos uno a uno desde Tenants o Pruebas). El historial
-- de Anuncios enseña los primeros y los mensajes uno a uno van en su pestaña.
ALTER TABLE "platform_announcements"
  ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'campaign';

-- Los ya enviados a tenants elegidos uno a uno salieron de Tenants o Pruebas
-- (la pantalla Anuncios no elige tenants sueltos; solo los copia al duplicar).
UPDATE "platform_announcements"
SET "origin" = 'direct'
WHERE "segment" ? 'tenantIds'
  AND jsonb_typeof("segment" -> 'tenantIds') = 'array'
  AND jsonb_array_length("segment" -> 'tenantIds') > 0
  AND "status" IN ('sending', 'sent');

CREATE INDEX "platform_announcements_origin_sent_at_idx"
  ON "platform_announcements" ("origin", "sent_at");
