-- Qué pasó con el aviso al propietario de una sesión de soporte con cambios:
-- 'pending' | 'sent' | 'failed' | 'recent' (ya se le había avisado hace nada).
-- Nulo: no tocaba avisar (solo lectura, demostración o sesión anterior).
ALTER TABLE "impersonation_logs"
  ADD COLUMN "owner_notice_status" TEXT,
  ADD COLUMN "owner_notice_at" TIMESTAMPTZ(6);
