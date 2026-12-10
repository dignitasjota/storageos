-- Formularios de trasteros.pro: lo que parece spam se aparta (no avisa ni entra
-- en Leads) en vez de rechazarse, y se puede recuperar desde el panel.
ALTER TABLE "platform_contact_messages" ADD COLUMN "spam_reason" TEXT;
