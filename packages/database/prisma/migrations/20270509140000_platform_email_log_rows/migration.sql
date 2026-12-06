-- «Un correo, una fila» en el historial de correos de la plataforma
-- (revisión de Comunicación, diciembre de 2026).
--
-- - `job_key`: el trabajo de la cola que lo envía. Los reintentos actualizan la
--   misma fila (antes cada intento dejaba la suya: un correo que fallaba dos
--   veces y salía a la tercera eran tres correos y una dirección «con
--   problemas»). `attempts` cuenta los intentos.
-- - `from_name`, `reply_to` y `headers`: lo que hace falta para reenviar el
--   mismo correo (remitente del comercial, respuestas al ticket o al lead,
--   `List-Unsubscribe`).
-- - `customer_id` y `lead_id`: el inquilino o contacto del tenant que nombra
--   el correo (avisos al equipo), para vaciarlo al anonimizarlo.
-- - `resend_of_id` y `last_resent_at`: reenvíos desde el panel (enlace con el
--   original y bloqueo del doble clic).
ALTER TABLE "platform_email_logs"
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "job_key" TEXT,
  ADD COLUMN "from_name" TEXT,
  ADD COLUMN "reply_to" TEXT,
  ADD COLUMN "headers" JSONB,
  ADD COLUMN "customer_id" UUID,
  ADD COLUMN "lead_id" UUID,
  ADD COLUMN "resend_of_id" UUID,
  ADD COLUMN "last_resent_at" TIMESTAMPTZ(6),
  ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();

ALTER TABLE "platform_email_logs"
  ADD CONSTRAINT "platform_email_logs_resend_of_id_fkey" FOREIGN KEY ("resend_of_id")
    REFERENCES "platform_email_logs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "platform_email_logs_job_key_key" ON "platform_email_logs" ("job_key")
  WHERE "job_key" IS NOT NULL;
CREATE INDEX "platform_email_logs_customer_id_idx" ON "platform_email_logs" ("customer_id")
  WHERE "customer_id" IS NOT NULL;
CREATE INDEX "platform_email_logs_lead_id_idx" ON "platform_email_logs" ("lead_id")
  WHERE "lead_id" IS NOT NULL;
