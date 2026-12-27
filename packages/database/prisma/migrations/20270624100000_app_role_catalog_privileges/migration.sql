-- El rol de la aplicación no escribe en el catálogo de planes y extras (lo hacen
-- el panel y el arranque con el rol administrador) ni usa el historial de
-- migraciones. Vuelta atrás: GRANT de lo retirado.
REVOKE INSERT, UPDATE, DELETE ON TABLE "subscription_plans", "subscription_addons" FROM storageos_app;

-- En una base sombra el historial puede no existir.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE "_prisma_migrations" FROM storageos_app;
  END IF;
END
$$;
