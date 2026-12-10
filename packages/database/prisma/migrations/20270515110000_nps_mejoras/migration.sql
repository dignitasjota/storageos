-- Encuestas NPS: recordatorio, encuesta continua y seguimiento desde una nota baja.
ALTER TABLE "platform_nps_surveys"
  ADD COLUMN "reminder_days" INTEGER,
  ADD COLUMN "continuous" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "platform_nps_surveys_reminder_days_check"
    CHECK ("reminder_days" IS NULL OR ("reminder_days" BETWEEN 1 AND 60));

-- Una persona puede tener varias rondas en una encuesta continua (cada 6 meses).
ALTER TABLE "platform_nps_responses"
  ADD COLUMN "round" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "reminded_at" TIMESTAMPTZ(6),
  ADD COLUMN "followup_id" UUID;

ALTER TABLE "platform_nps_responses"
  ADD CONSTRAINT "platform_nps_responses_followup_fkey"
  FOREIGN KEY ("followup_id") REFERENCES "tenant_followups"("id") ON DELETE SET NULL;

DROP INDEX IF EXISTS "platform_nps_responses_survey_user_key";
CREATE UNIQUE INDEX "platform_nps_responses_survey_user_round_key"
  ON "platform_nps_responses" ("survey_id", "user_id", "round");
