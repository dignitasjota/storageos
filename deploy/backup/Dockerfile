# =============================================================================
# Copias de seguridad y recuperación (perfil `backup` del stack). Lleva dentro
# las herramientas: antes se instalaban de internet en cada arranque.
# Misma versión mayor de PostgreSQL que el servicio `postgres`.
# =============================================================================
FROM postgres:16-alpine

RUN apk add --no-cache gnupg rclone curl jq

COPY deploy/backup/bin/ /usr/local/bin/
COPY deploy/backup/lib.sh /usr/local/lib/backup/lib.sh
RUN chmod +x /usr/local/bin/backup-*

ENTRYPOINT ["/usr/local/bin/backup-loop"]
CMD []
