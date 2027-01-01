#!/bin/sh
# Prueba la anonimización de staging en un PostgreSQL desechable, sin datos reales.
#   sh scripts/staging/test.sh <url de administración de una base con las migraciones>
# La base queda anonimizada: usar una desechable (la de la CI, por ejemplo).
set -eu
url="${1:?uso: test.sh <url>}"
here="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
q() { psql -X -q -t -A -v ON_ERROR_STOP=1 "$url" "$@"; }
db="$(q -c 'SELECT current_database()')"
run() {
  PGOPTIONS="-c staging.confirm=$1 -c client_min_messages=warning" \
    psql -X -q -v ON_ERROR_STOP=1 -v keep_slug=guardalo -f "$here/anonymize.sql" "$url" 2>&1
}
must_fail() { # <texto esperado> <salida>
  case "$2" in *"$1"*) echo "ok: $1" ;; *) echo "FALLO: se esperaba «$1» y salió: $2"; exit 1 ;; esac
}

q >/dev/null <<'SQL'
DROP SCHEMA IF EXISTS staging CASCADE;
UPDATE sessions SET last_used_at = now() - interval '1 day';
SQL
must_fail 'falta confirmar el nombre' "$(run otra || true)"
must_fail 'no está marcada como staging' "$(run "$db" || true)"
q >/dev/null <<'SQL'
CREATE SCHEMA staging;
CREATE TABLE staging.environment (system_identifier bigint, before jsonb, pending boolean DEFAULT true, anonymized_at timestamptz);
INSERT INTO staging.environment (system_identifier) VALUES (1);
SQL
must_fail 'es de otro servidor' "$(run "$db" || true)"

q >/dev/null <<'SQL'
UPDATE staging.environment SET system_identifier = (SELECT system_identifier FROM pg_control_system());
INSERT INTO tenants (id, name, slug, updated_at, billing_email, transfer_iban, custom_domain)
VALUES ('00000000-0000-7000-8000-00000000aaaa', 'Marca Testigo', 'marca-testigo', now(), 'testigo@real.example', 'ES9121000418450200051332', 'testigo.example');
INSERT INTO customers (tenant_id, customer_type, first_name, last_name, email, phone, document_number, notes, updated_at)
VALUES ('00000000-0000-7000-8000-00000000aaaa', 'individual', 'NombreTestigo', 'ApellidoTestigo', 'inquilino.testigo@real.example', '+34611222333', '12345678Z', 'Nota Testigo', now());
INSERT INTO webhooks (tenant_id, name, url, secret)
VALUES ('00000000-0000-7000-8000-00000000aaaa', 'w', 'https://testigo.example', 'secreto-testigo');
SQL
out="$(run "$db")" || { echo "$out"; exit 1; }
left="$(q <<'SQL'
CREATE TEMP TABLE found (place text);
DO $$ DECLARE c record; n bigint; BEGIN
  FOR c IN SELECT table_name t, column_name k FROM information_schema.columns WHERE table_schema = 'public'
    AND data_type IN ('text', 'character varying', 'jsonb', 'ARRAY') LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE %I::text ~* ''testigo|611222333|12345678Z''', c.t, c.k) INTO n;
    IF n > 0 THEN INSERT INTO found VALUES (c.t || '.' || c.k); END IF;
  END LOOP; END $$;
SELECT * FROM found;
SQL
)"
[ -z "$left" ] || { echo "FALLO: datos reales en: $left"; exit 1; }
[ "$(q -c 'SELECT anonymized_at IS NOT NULL AND NOT pending FROM staging.environment')" = t ] || { echo 'FALLO: sin marcar'; exit 1; }
# Repetible: la segunda vez también termina bien.
out="$(run "$db")" || { echo "$out"; exit 1; }
q -c 'DROP SCHEMA staging CASCADE' >/dev/null
echo 'ok: anonimizada dos veces, sin datos reales y con todas las filas'
