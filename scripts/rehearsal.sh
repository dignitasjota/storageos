#!/usr/bin/env sh
# Ensayo de un despliegue: restaura una copia de producción en un PostgreSQL
# desechable, la anonimiza y aplica las migraciones de la versión que se va a
# desplegar. No toca ninguna base de datos existente. Ver docs/ENSAYO.md.
#
#   sh scripts/rehearsal.sh <copia.dump> [imagen del API]
#
# <copia.dump>: formato «custom» de pg_dump, ya descifrada.
# [imagen]: por defecto ghcr.io/dignitasjota/storageos-api:latest.
# KEEP=1 deja el contenedor para mirarlo (se borra a mano).
set -eu

dump=${1:-}
image=${2:-ghcr.io/dignitasjota/storageos-api:latest}
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "Uso: sh scripts/rehearsal.sh <copia.dump> [imagen del API]" >&2
  exit 2
fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
name="trasteros-ensayo-$$"

cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then
    echo "Contenedor conservado: $name (bórralo con: docker rm -f -v $name)"
  else
    docker rm -f -v "$name" >/dev/null 2>&1 || true
  fi
}

# La imagen se descarga antes: después todo va sin red.
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"

trap cleanup EXIT INT TERM
echo "== PostgreSQL desechable (sin red ni puertos) =="
docker run -d --name "$name" --network none \
  -e POSTGRES_USER=storageos -e POSTGRES_PASSWORD=ensayo -e POSTGRES_DB=storageos \
  -e POSTGRES_APP_USER=storageos_app -e POSTGRES_APP_PASSWORD=ensayo \
  -v "$here/pg-init-prod.sh:/docker-entrypoint-initdb.d/10-init.sh:ro" \
  -v "$here/rehearsal/anonymize.sql:/anonymize.sql:ro" \
  postgres:16-alpine >/dev/null

# Por TCP: durante la preparación inicial solo escucha por el socket.
attempt=0
until docker exec "$name" pg_isready -q -h 127.0.0.1 -U storageos -d storageos; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || { docker logs "$name"; echo "PostgreSQL no arranca" >&2; exit 1; }
  sleep 1
done

psql_in() {
  docker exec -i "$name" psql -v ON_ERROR_STOP=1 -q -U storageos -d storageos "$@"
}

echo "== Restaurando =="
docker exec -i "$name" pg_restore --exit-on-error --no-owner --no-privileges \
  -U storageos -d storageos <"$dump"

echo "== Anonimizando =="
psql_in -f /anonymize.sql

before=$(psql_in -At -c 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')
echo "== Migraciones ($image) =="
start=$(date +%s)
docker run --rm --network "container:$name" \
  -e DATABASE_URL=postgresql://storageos:ensayo@127.0.0.1:5432/storageos?schema=public \
  -w /app/node_modules/@storageos/database --entrypoint node "$image" \
  /app/node_modules/prisma/build/index.js migrate deploy
end=$(date +%s)
after=$(psql_in -At -c 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')

echo
echo "Ensayo correcto: $((after - before)) migraciones nuevas en $((end - start)) s."
