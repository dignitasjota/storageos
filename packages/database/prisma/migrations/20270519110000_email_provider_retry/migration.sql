-- Reenvío automático por el otro proveedor cuando el primero rechaza un correo
-- después de aceptarlo. `auto_retried_at` marca los dos: el original y el
-- reenvío (así ninguno se vuelve a reenviar).
ALTER TABLE "platform_email_logs" ADD COLUMN "auto_retried_at" TIMESTAMPTZ(6);
ALTER TABLE "communications" ADD COLUMN "auto_retried_at" TIMESTAMPTZ(6);
-- Proveedor por el que debe salir el reenvío de un correo a un inquilino.
ALTER TABLE "communications" ADD COLUMN "retry_provider" TEXT;
