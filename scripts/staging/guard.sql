-- Se niega a seguir si esto no es, sin ninguna duda, la base de datos de staging.
-- La marca (`staging.environment`) la pone `staging-db roles`, que solo existe en
-- `docker-compose.staging.yml`, y va atada a ESTE servidor PostgreSQL: copiada a otro
-- (una restauración, por ejemplo) no vale. Producción no la tiene.
DO $guard$
DECLARE
  marked bigint;
  others int;
  used timestamptz;
BEGIN
  IF current_setting('staging.confirm', true) IS DISTINCT FROM current_database() THEN
    RAISE EXCEPTION 'STAGING: falta confirmar el nombre de la base (usa staging-db)';
  END IF;
  IF to_regclass('staging.environment') IS NULL THEN
    RAISE EXCEPTION 'STAGING: esta base no está marcada como staging. No se toca nada';
  END IF;
  EXECUTE 'SELECT system_identifier FROM staging.environment' INTO marked;
  IF marked IS DISTINCT FROM (SELECT system_identifier FROM pg_control_system()) THEN
    RAISE EXCEPTION 'STAGING: la marca es de otro servidor PostgreSQL. No se toca nada';
  END IF;
  SELECT count(*) INTO others FROM pg_stat_activity
   WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend';
  IF others > 0 THEN
    RAISE EXCEPTION 'STAGING: hay % conexiones abiertas. Para antes staging-api y staging-worker', others;
  END IF;
  -- Alguien usándola ahora mismo: parece la de verdad. Una recién restaurada no cuenta.
  IF current_setting('staging.just_restored', true) IS DISTINCT FROM 'yes' THEN
    SELECT max(last_used_at) INTO used FROM sessions;
    IF used > now() - interval '10 minutes' THEN
      RAISE EXCEPTION 'STAGING: la base se ha usado hace menos de 10 minutos. No se toca nada';
    END IF;
  END IF;
END
$guard$;
