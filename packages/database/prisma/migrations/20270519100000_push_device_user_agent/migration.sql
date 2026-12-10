-- Para poder decirle al usuario en qué dispositivos tiene los avisos.
ALTER TABLE "push_subscriptions" ADD COLUMN "user_agent" TEXT;
