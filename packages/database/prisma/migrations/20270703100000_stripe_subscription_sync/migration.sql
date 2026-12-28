-- Avisos de Stripe de la suscripción a la plataforma: solo el último aviso en
-- tratamiento escribe, y solo una sesión de Checkout abierta por tenant.
ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "stripe_checkout_session_id" TEXT,
  ADD COLUMN "stripe_sync_ticket" INTEGER NOT NULL DEFAULT 0;
