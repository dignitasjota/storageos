#!/usr/bin/env sh
# Comprueba un despliegue: el API responde con la base de datos y Redis, el
# worker late y API, worker y web son del mismo commit.
#
#   sh scripts/check-deploy.sh https://api.trasteros.pro https://trasteros.pro [commit]
#
# Con [commit] (completo o sus primeros caracteres) exige además esa versión.
set -u

api=${1:-}
web=${2:-}
expected=${3:-}
if [ -z "$api" ] || [ -z "$web" ]; then
  echo "Uso: sh scripts/check-deploy.sh <url del API> <url de la web> [commit]" >&2
  exit 2
fi

failed=0
fail() {
  echo "FALLO  $*"
  failed=1
}

# Deja en $body la respuesta de una dirección y en $version su versión.
get() {
  body=$(curl -fsS --max-time 15 "$1" 2>/dev/null) || body=""
  version=$(printf '%s' "$body" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
}

get "${api%/}/health/ready"
[ -n "$body" ] || fail "el API no está listo (${api%/}/health/ready)"
api_version=$version
migration=$(printf '%s' "$body" | sed -n 's/.*"migration":"\([^"]*\)".*/\1/p')

# El worker tarda un poco más en arrancar: hasta un minuto.
attempt=0
while :; do
  get "${api%/}/health/worker"
  attempt=$((attempt + 1))
  [ "$version" = "$api_version" ] && [ -n "$body" ] && break
  [ "$attempt" -ge 7 ] && break
  sleep 10
done
[ -n "$body" ] || fail "el worker no late (${api%/}/health/worker)"
worker_version=$version

get "${web%/}/api/version"
[ -n "$body" ] || fail "la web no responde (${web%/}/api/version)"
web_version=$version

echo "API     ${api_version:-sin versión}"
echo "Worker  ${worker_version:-sin versión}"
echo "Web     ${web_version:-sin versión}"
echo "Última migración: ${migration:-desconocida}"

[ -n "$api_version" ] || fail "el API no dice su versión"
[ "$api_version" = "$worker_version" ] || fail "el worker no es de la misma versión que el API"
[ "$api_version" = "$web_version" ] || fail "la web no es de la misma versión que el API"
if [ -n "$expected" ]; then
  case "$api_version" in
    "$expected"*) ;;
    *) fail "se esperaba el commit $expected" ;;
  esac
fi

[ "$failed" -eq 0 ] && echo "Despliegue correcto."
exit "$failed"
