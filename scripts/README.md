# scripts/

- `pg-init-prod.sh`: crea el rol de la aplicación en una base nueva.
- `app-role-privileges.sql`: privilegios que la copia no guarda. `restore-db` los
  aplica solo; una prueba falla si no coinciden con las migraciones.
- `backup.sh` y `restore.sh`: retirados. La copia y la recuperación las hace el
  servicio `backup` del stack (`deploy/backup/`): ver `docs/RUNBOOK.md`.
