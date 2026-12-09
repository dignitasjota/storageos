-- Guías de ayuda: huella del texto original del código cuando se guardó el texto propio,
-- para avisar al super admin si el código corrige la guía después.
ALTER TABLE "platform_help_topics" ADD COLUMN "original_hash" TEXT;
