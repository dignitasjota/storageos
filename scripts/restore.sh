#!/bin/sh
# Sustituido por el servicio `backup` del stack (deploy/backup/). Este guion era
# para el despliegue antiguo con ficheros `.env` y ya no sirve.
echo "Usa restore-db en la consola del contenedor backup (docs/RUNBOOK.md)." >&2
exit 1
