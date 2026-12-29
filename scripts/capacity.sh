#!/usr/bin/env sh
# Medición de capacidad del servidor (no cambia nada). Ejecutar en el servidor,
# idealmente durante la facturación mensual, para ajustar los topes de memoria
# (`*_MEM_LIMIT`) y saber cuánto disco queda. Uso: sh scripts/capacity.sh
set -u

echo "== Memoria del servidor =="
free -h 2>/dev/null || echo "(sin «free»)"
echo
echo "== Disco =="
df -h / /var/lib/docker 2>/dev/null | awk '!seen[$0]++'
echo
echo "== Lo que ocupa Docker (imágenes, contenedores, volúmenes, caché) =="
docker system df
echo
echo "== Memoria y CPU por contenedor =="
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}'
echo
echo "== Contenedores que el sistema ha matado por falta de memoria =="
docker ps -a --format '{{.Names}}' | while read -r name; do
  if [ "$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null)" = true ]; then
    echo "  $name"
  fi
done
echo
echo "Las imágenes antiguas se liberan con «docker image prune -a» (volver a una"
echo "versión anterior obliga entonces a descargarla otra vez de GHCR)."
