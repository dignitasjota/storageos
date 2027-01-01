# =============================================================================
# Copias de seguridad y recuperación (perfil `backup` del stack). Lleva dentro
# las herramientas: antes se instalaban de internet en cada arranque.
# Misma versión mayor de PostgreSQL que el servicio `postgres`.
# =============================================================================
FROM postgres:16-alpine

RUN apk add --no-cache gnupg rclone curl jq

COPY deploy/backup/bin/ /usr/local/bin/
COPY deploy/backup/lib.sh /usr/local/lib/backup/lib.sh
COPY deploy/backup/prepare-database.sql /usr/local/lib/backup/prepare-database.sql
COPY scripts/app-role-privileges.sql /usr/local/lib/backup/app-role-privileges.sql
# Datos de staging (docs/STAGING.md): sin `APP_ENV=staging` y la marca de su base, no hacen nada.
COPY scripts/staging/ /usr/local/lib/storageos/staging/
COPY scripts/rehearsal/anonymize.sql /usr/local/lib/storageos/rehearsal/anonymize.sql
COPY scripts/app-role-privileges.sql /usr/local/lib/storageos/app-role-privileges.sql
RUN printf '#!/bin/sh\nexec /usr/local/lib/storageos/staging/staging-db "$@"\n' > /usr/local/bin/staging-db \
  && chmod +x /usr/local/bin/staging-db /usr/local/lib/storageos/staging/staging-db
RUN chmod +x /usr/local/bin/backup-* /usr/local/bin/restore-*

ENTRYPOINT ["/usr/local/bin/backup-loop"]
CMD []
