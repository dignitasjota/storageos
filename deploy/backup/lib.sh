# Funciones comunes de la copia y la recuperación (se carga con `.`).
set -u
set -o pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups}"

log() { printf '[backup] %s %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() {
  log "ERROR: $*" >&2
  exit 1
}

# Mismo criterio que la aplicación: ante un valor raro, el freno se da por puesto.
recovering() {
  case "$(printf '%s' "${RECOVERY_MODE:-}" | tr 'A-Z' 'a-z' | tr -d ' ')" in
    '' | false | 0 | off | no) return 1 ;;
    *) return 0 ;;
  esac
}

require_vars() {
  missing=''
  # Nombres con prefijo: en `sh` no hay variables locales.
  for _var in "$@"; do
    eval "_value=\${$_var:-}"
    [ -n "$_value" ] || missing="$missing $_var"
  done
  [ -z "$missing" ] || die "faltan variables en el stack:$missing"
}

# Destino fuera del servidor (Backblaze B2 u otro compatible con S3) y origen MinIO.
configure_remotes() {
  require_vars PGHOST PGUSER PGPASSWORD PGDATABASE \
    BACKUP_GPG_PASSPHRASE B2_ENDPOINT B2_BUCKET B2_ACCESS_KEY_ID B2_SECRET_ACCESS_KEY
  export RCLONE_CONFIG=/dev/null
  export RCLONE_CONFIG_OFFSITE_TYPE=s3
  export RCLONE_CONFIG_OFFSITE_PROVIDER=Other
  export RCLONE_CONFIG_OFFSITE_ENDPOINT="$B2_ENDPOINT"
  export RCLONE_CONFIG_OFFSITE_REGION="${B2_REGION:-us-west-000}"
  export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$B2_ACCESS_KEY_ID"
  export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$B2_SECRET_ACCESS_KEY"
  # La clave de la copia no necesita permiso para crear depósitos.
  export RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
  REMOTE="offsite:${B2_BUCKET}"
}

# Los ficheros viajan cifrados, nombres incluidos.
configure_files_remotes() {
  configure_remotes
  require_vars MINIO_ROOT_USER MINIO_ROOT_PASSWORD
  export RCLONE_CONFIG_SOURCE_TYPE=s3
  export RCLONE_CONFIG_SOURCE_PROVIDER=Minio
  export RCLONE_CONFIG_SOURCE_ENDPOINT="${MINIO_URL:-http://minio:9000}"
  export RCLONE_CONFIG_SOURCE_ACCESS_KEY_ID="$MINIO_ROOT_USER"
  export RCLONE_CONFIG_SOURCE_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD"
  export RCLONE_CONFIG_VAULT_TYPE=crypt
  export RCLONE_CONFIG_VAULT_REMOTE="${REMOTE}/files"
  RCLONE_CONFIG_VAULT_PASSWORD="$(rclone obscure "${BACKUP_FILES_PASSWORD:-$BACKUP_GPG_PASSPHRASE}")"
  export RCLONE_CONFIG_VAULT_PASSWORD
  BUCKETS="${BACKUP_BUCKETS:-storageos-uploads storageos-invoices storageos-plans storageos-reports storageos-public}"
}

gpg_pass() {
  # La contraseña entra por un descriptor, no por la línea de órdenes.
  gpg --batch --yes --quiet --no-symkey-cache --pinentry-mode loopback --passphrase-fd 3 "$@" 3<<PASS
${BACKUP_GPG_PASSPHRASE}
PASS
}

# Lee el volcado cifrado con pg_restore y apura la tubería: `--list` solo lee el
# índice y, sin esto, gpg muere al escribir el resto.
pg_restore_from() {
  source_file="$1"
  shift
  gpg_pass --decrypt "$source_file" | {
    status=0
    pg_restore "$@" || status=$?
    cat >/dev/null
    exit "$status"
  }
}

# record <database|files> <bytes> <objetos> <nombre> <error>
# Con error vacío es un éxito. La aplicación avisa si no hay ninguno reciente.
record() {
  psql -X -q -v ON_ERROR_STOP=1 \
    -v kind="$1" -v size="$2" -v count="$3" -v object="$4" -v error="$5" >/dev/null <<'SQL' ||
INSERT INTO backup_status AS s
  (kind, last_attempt_at, last_success_at, last_size_bytes, last_object_count, last_object, last_error)
VALUES (
  :'kind', now(),
  CASE WHEN :'error' = '' THEN now() END,
  NULLIF(:'size', '')::bigint, NULLIF(:'count', '')::integer,
  NULLIF(:'object', ''), NULLIF(left(:'error', 500), '')
)
ON CONFLICT (kind) DO UPDATE SET
  last_attempt_at = now(),
  last_success_at = COALESCE(EXCLUDED.last_success_at, s.last_success_at),
  last_size_bytes = COALESCE(EXCLUDED.last_size_bytes, s.last_size_bytes),
  last_object_count = COALESCE(EXCLUDED.last_object_count, s.last_object_count),
  last_object = COALESCE(EXCLUDED.last_object, s.last_object),
  last_error = EXCLUDED.last_error;
SQL
    log "no se ha podido anotar el resultado en la base de datos"
}
