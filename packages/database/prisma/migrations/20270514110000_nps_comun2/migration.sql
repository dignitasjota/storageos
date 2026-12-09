-- Encuestas NPS: el envío se puede reintentar sin perder ni duplicar correos.
-- `queued_at` = cuándo se encoló el correo de esa respuesta (null = pendiente de encolar).
ALTER TABLE "platform_nps_responses" ADD COLUMN "queued_at" TIMESTAMPTZ(6);

-- Lo ya enviado antes de esta migración se da por encolado.
UPDATE "platform_nps_responses" r
   SET "queued_at" = COALESCE(s."sent_at", r."created_at")
  FROM "platform_nps_surveys" s
 WHERE s."id" = r."survey_id" AND s."status" IN ('sent', 'closed');
