# DEPLOYMENT

> Estado al cierre de **Fase 8C**: pipeline de despliegue productivo completo sobre VPS único con Docker, Nginx Proxy Manager y backups cifrados. Sin staging dedicado todavía (pendiente Fase 8D).

## Topología

```
                            Internet (HTTPS 443)
                                   │
                          ┌────────▼────────┐
                          │  Nginx Proxy    │  (SSL Let's Encrypt)
                          │  Manager (NPM)  │
                          └────┬───────┬────┘
                               │       │
                  app.dominio  │       │  api.dominio
                               │       │
                       ┌───────▼─┐  ┌──▼──────┐
                       │   web   │  │   api   │
                       │ Next 15 │  │ NestJS  │
                       │  :3000  │  │  :3001  │
                       └────┬────┘  └────┬────┘
                            │            │
                            └─────┬──────┘
                                  │  storageos-net
                  ┌───────────────┼───────────────┐
                  │               │               │
            ┌─────▼─────┐  ┌──────▼──────┐  ┌────▼─────┐
            │ postgres  │  │    redis    │  │  minio   │
            │    :5432  │  │     :6379   │  │  :9000   │
            └───────────┘  └─────────────┘  └──────────┘
              postgres-       redis-           minio-
                data           data             data    (volúmenes)
```

- VPS único Hetzner CX22 (Debian 12, 2 vCPU, 4 GB RAM, 40 GB SSD) como mínimo recomendado.
- Solo NPM expone puertos al host (80/443). El resto vive en la red interna `storageos-net`.
- Backups cifrados con GPG hacia Backblaze B2 (S3-compatible).
- Email transaccional via Resend (no autohospedamos SMTP).

---

## 1. Preparación del VPS

### 1.1 Provisión inicial

```bash
# Desde tu máquina local: genera una clave SSH si aún no la tienes
ssh-keygen -t ed25519 -C "storageos-prod"

# Sube la pública al VPS (la primera vez vía consola del proveedor con password root)
ssh-copy-id root@<vps-ip>
ssh root@<vps-ip>
```

### 1.2 Crear usuario sin privilegios

```bash
adduser deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh
chmod 600 /home/deploy/.ssh/authorized_keys
```

### 1.3 Hardening SSH

Editar `/etc/ssh/sshd_config`:

```
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
PermitEmptyPasswords no
X11Forwarding no
```

```bash
systemctl reload ssh
# Probar en OTRA terminal: ssh deploy@<vps-ip>  ANTES de cerrar la actual.
```

### 1.4 Firewall UFW

```bash
apt update && apt install -y ufw
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp     # SSH
ufw allow 80/tcp     # HTTP (LE challenge + redirect a 443)
ufw allow 443/tcp    # HTTPS
ufw enable
ufw status verbose
```

### 1.5 Updates automáticos

```bash
apt install -y unattended-upgrades
dpkg-reconfigure -plow unattended-upgrades
```

### 1.6 Swap (recomendado para CX22 con 4 GB)

```bash
fallocate -l 4G /swapfile
chmod 600 /swapfile
mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

---

## 2. Instalar Docker + Compose v2

```bash
# Repo oficial
apt update && apt install -y ca-certificates curl gnupg lsb-release
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
  https://download.docker.com/linux/debian $(lsb_release -cs) stable" \
  > /etc/apt/sources.list.d/docker.list

apt update
apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Permitir a deploy ejecutar docker sin sudo
usermod -aG docker deploy
# Re-login para que el grupo aplique:
exit && ssh deploy@<vps-ip>

docker --version
docker compose version
```

---

## 3. Portainer (opcional, gestión visual)

```bash
docker volume create portainer_data
docker run -d \
  -p 127.0.0.1:9443:9443 \
  --name portainer \
  --restart=always \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v portainer_data:/data \
  portainer/portainer-ce:latest
```

Luego exponer `portainer.tu-dominio.com` via NPM (paso 4) con SSL. NUNCA abrir 9443 al exterior directamente.

---

## 4. Nginx Proxy Manager

NPM es la única puerta de entrada HTTPS.

### 4.1 Stack dedicado

```bash
mkdir -p /opt/npm && cd /opt/npm
cat > docker-compose.yml <<'YAML'
name: npm

services:
  npm:
    image: jc21/nginx-proxy-manager:latest
    restart: unless-stopped
    ports:
      - '80:80'
      - '443:443'
      - '127.0.0.1:81:81'   # admin UI: tunel SSH o exposicion via NPM mismo
    volumes:
      - ./data:/data
      - ./letsencrypt:/etc/letsencrypt
    networks:
      - storageos-net

networks:
  storageos-net:
    external: true
YAML

# Crear la red ANTES (también la crea docker-compose.prod.yml, da igual qué orden):
docker network create storageos-net || true

docker compose up -d
```

### 4.2 Primer login

- Tunel SSH a la admin UI: `ssh -L 8181:127.0.0.1:81 deploy@<vps-ip>` y abrir `http://localhost:8181`.
- Credenciales por defecto: `admin@example.com` / `changeme`. Cambiarlas inmediatamente.

### 4.3 Proxy hosts

Crear dos proxy hosts:

| Domain               | Scheme | Forward Hostname | Forward Port | Cache | Block Common Exploits | Websockets |
| -------------------- | ------ | ---------------- | ------------ | ----- | --------------------- | ---------- |
| `app.tu-dominio.com` | http   | `web`            | 3000         | yes   | yes                   | yes        |
| `api.tu-dominio.com` | http   | `api`            | 3001         | no    | yes                   | yes        |

En cada uno, pestaña **SSL** → Request a new SSL Certificate con Let's Encrypt + Force SSL + HTTP/2.

**IP real del cliente (`TRUST_PROXY_HOPS`)**: NPM añade `X-Forwarded-For`, y la API
lo usa gracias a Express `trust proxy` con `TRUST_PROXY_HOPS` (default `1` = solo NPM
delante). Si pones otro proxy delante de NPM (p. ej. Cloudflare en modo proxy) súbelo a
`2`. Tiene que ser el nº **exacto**: de menos, todas las peticiones comparten la IP de NPM
(el rate limit pasa a ser global: 5 logins/min para toda la plataforma) y los audit logs
registran siempre la misma IP; de más, un cliente puede falsificar su IP con la cabecera.
Comprobación: en `audit_logs.ip_address` deben aparecer IPs públicas, no `172.x.x.x`.

Para `api.tu-dominio.com` añadir un **Custom location** específico para `/webhooks/stripe` con `Request body size` aumentado a 5MB y sin caché (Stripe envía raw body firmado).

---

## 5. Clonar repo y configurar `.env.prod`

```bash
cd /opt
git clone https://github.com/<tu-org>/storageos.git
cd storageos
git checkout main   # o el tag concreto que vayas a desplegar
```

### 5.1 Generar secretos

```bash
# JWTs (3 secretos independientes)
openssl rand -base64 64 | tr -d '\n'    # JWT_ACCESS_SECRET
openssl rand -base64 64 | tr -d '\n'    # JWT_2FA_PENDING_SECRET
openssl rand -base64 64 | tr -d '\n'    # SUPER_ADMIN_JWT_SECRET

# AES-256-GCM master key (32 bytes en base64 exacto)
openssl rand -base64 32

# Passwords de servicios
openssl rand -base64 24    # POSTGRES_PASSWORD (rol admin)
openssl rand -base64 24    # POSTGRES_APP_PASSWORD (rol app, RLS)
openssl rand -base64 24    # REDIS_PASSWORD
openssl rand -base64 24    # MINIO_ROOT_PASSWORD
openssl rand -base64 24    # BACKUP_GPG_PASSPHRASE
```

### 5.2 Crear `/opt/storageos/.env.prod`

La **plantilla completa y mantenida** vive en la raíz del repo como
[`.env.prod.example`](../.env.prod.example) — es la fuente única de verdad
(derivada de `apps/api/src/config/env.schema.ts`, el compose de prod y los
scripts de backup). Cópiala y rellena cada `<PLACEHOLDER>`:

```bash
cd /opt/storageos
cp .env.prod.example .env.prod
$EDITOR .env.prod   # pega los secretos generados en 5.1

chmod 600 /opt/storageos/.env.prod
chown deploy:deploy /opt/storageos/.env.prod
```

Notas:

- Variables marcadas `[OBLIGATORIO]` en la plantilla: el API valida el entorno
  con Zod al arrancar y **no levanta** si falta o es inválida alguna.
- `RELEASE_TAG` etiqueta las imágenes; ponlo al tag de git que despliegas
  (o `main`).
- Para el **primer arranque** puedes empezar con `AEAT_MODE=stub` y claves
  **Stripe test** (`sk_test_`/`pk_test_`), validar todo, y luego cambiar a
  `sandbox`/`production` y claves `live`.
- El compose sobreescribe `DATABASE_URL`, `DATABASE_ADMIN_URL`, `REDIS_*`,
  `MINIO_ENDPOINT/PORT/USE_SSL` y `ENABLE_WORKERS_IN_API` con los hostnames
  internos; aun así déjalas coherentes en el fichero (las usan el servicio
  `migrate`, los backups y clientes manuales).

---

## 6. Primer arranque

```bash
cd /opt/storageos

# 6.1 Crear la red si no existe (NPM la habrá creado ya en su stack)
docker network create storageos-net 2>/dev/null || true

# 6.2 Build de las imagenes (puede tardar 5-10 min la primera vez)
docker compose -f docker-compose.prod.yml --env-file .env.prod build

# 6.3 Arrancar SOLO las dependencias para que las migraciones tengan donde correr
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d postgres redis minio

# 6.4 Esperar a que postgres este healthy
docker compose -f docker-compose.prod.yml --env-file .env.prod ps

# 6.5 Crear el rol restringido storageos_app + extensiones requeridas
docker compose -f docker-compose.prod.yml --env-file .env.prod exec postgres \
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$POSTGRES_APP_USER') THEN
    CREATE ROLE $POSTGRES_APP_USER LOGIN PASSWORD '$POSTGRES_APP_PASSWORD';
  END IF;
END\$\$;
GRANT CONNECT ON DATABASE $POSTGRES_DB TO $POSTGRES_APP_USER;
GRANT USAGE ON SCHEMA public TO $POSTGRES_APP_USER;
SQL

# 6.6 Aplicar migraciones Prisma (servicio one-shot)
docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm migrate

# 6.7 Conceder permisos al rol app sobre las tablas recién creadas
docker compose -f docker-compose.prod.yml --env-file .env.prod exec postgres \
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $POSTGRES_APP_USER;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $POSTGRES_APP_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO $POSTGRES_APP_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO $POSTGRES_APP_USER;
SQL

# 6.8 Crear los buckets MinIO (OPCIONAL desde 2026-09-26: el `api` los crea al
#     arrancar y deja `storageos-public` como lectura anónima; esto solo lo adelanta)
# IMPORTANTE: `storageos-public` es PUBLIC-READ (anonymous download) porque
# sirve las imágenes de los locales en la landing pública sin auth. Los demás
# buckets quedan PRIVADOS (guardan documentos de clientes y PDFs de contratos).
docker compose -f docker-compose.prod.yml --env-file .env.prod exec minio \
  /bin/sh -c "
    mc alias set local http://localhost:9000 \$MINIO_ROOT_USER \$MINIO_ROOT_PASSWORD &&
    mc mb --ignore-existing local/storageos-uploads &&
    mc mb --ignore-existing local/storageos-invoices &&
    mc mb --ignore-existing local/storageos-plans &&
    mc mb --ignore-existing local/storageos-reports &&
    mc mb --ignore-existing local/storageos-public &&
    mc anonymous set download local/storageos-public
  "

# 6.9 Levantar api + web
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d api web

# 6.10 Comprobar logs
docker compose -f docker-compose.prod.yml --env-file .env.prod logs -f api web
```

---

## 6B. Despliegue alternativo: Portainer (Git stack, 100% automático)

Si prefieres no usar SSH, `docker-compose.portainer.yml` está pensado para
desplegarse desde Portainer como **stack de tipo Repository**, con las
variables en la sección _Environment variables_ de Portainer (no `.env.prod`).
Automatiza los tres pasos imperativos del arranque:

- **Rol Postgres + extensiones + default privileges** → `scripts/pg-init-prod.sh`
  (init de Postgres, solo en BD virgen). Gracias al `ALTER DEFAULT PRIVILEGES`,
  las tablas que cree `migrate` (rol admin) heredan los permisos del rol app
  automáticamente — sin paso de grants manual.
- **Migraciones** → servicio `migrate`; `api`/`worker` esperan con
  `service_completed_successfully`.
- **Buckets MinIO** → los crea el propio `api` al arrancar (`FilesService.onModuleInit`)
  y deja `storageos-public` como lectura anónima (solo `GetObject`, sin listado).
  Antes lo hacía el init-container `createbuckets` con la imagen `minio/mc`,
  retirado el 2026-09-26 porque MinIO dejó de publicar sus imágenes (Docker Hub
  denegaba el pull: `pull access denied for minio/mc`).

### Pasos

1. **Commitea y pushea** `docker-compose.portainer.yml` y `scripts/pg-init-prod.sh`
   (Portainer clona el repo; los lee de ahí).
2. En Portainer: **Stacks → Add stack → Repository**.
   - Repository URL: tu repo. Reference: `refs/heads/main` (o el tag).
   - Compose path: `docker-compose.portainer.yml`.
3. **Environment variables**: añade las del bloque `x-app-env`/servicios marcadas
   `${...}` sin default — como mínimo: `POSTGRES_USER/PASSWORD/DB`,
   `POSTGRES_APP_USER/PASSWORD`, `REDIS_PASSWORD`, `MINIO_ROOT_USER/PASSWORD`,
   `JWT_ACCESS_SECRET`, `JWT_2FA_PENDING_SECRET`, `MASTER_ENCRYPTION_KEY`,
   `SUPER_ADMIN_JWT_SECRET`, `NEXT_PUBLIC_API_URL`, `WEB_BASE_URL`,
   `ALLOWED_ORIGINS`, `COOKIE_DOMAIN`. Las demás tienen default (las cambias
   cuando actives Stripe/Resend/AEAT). **No** definas `SENTRY_DSN` ni
   `SECURITY_ALERT_EMAIL` vacías (validación de formato estricta: o un valor
   válido, o ausentes).
4. **Deploy**. Portainer construye las imágenes (api/worker/web), levanta la
   infra, corre el init de Postgres + `migrate`, y arranca api/web/worker
   (el `api` crea los buckets). `migrate` queda en `exited (0)`: es normal.
   Si el stack venía de una versión con `createbuckets`, Portainer puede dejar
   ese contenedor huérfano en `exited`: se puede borrar sin más.
5. Conecta NPM a la red (la otra app sigue en `npm-net`):
   `docker network connect storageos-net <contenedor-npm>`.

### Notas

- Los secretos viven en Portainer (su BD), **nunca** en el repo.
- Para actualizar a mano: **Pull and redeploy** con **Re-pull image** marcado
  (ver §6C para el automático). El servidor **no compila**: las imágenes de
  api, worker y web las compila GitHub Actions en cada fusión a `main` y las
  sube a `ghcr.io/dignitasjota/storageos-<servicio>` (§124); el compose las
  descarga (`pull_policy: always`). Antes se compilaban aquí y, con 4 GB, el
  servidor se quedaba sin memoria y la web dejaba de responder.
- Para volver a una versión anterior: variable del stack
  `IMAGE_TAG=sha-<commit>` y redeploy (vacía = `latest`).
- El `migrate dev` nunca; aquí solo corre `migrate deploy` (idempotente).

---

## 6C. Redespliegue tras cada merge (manual en Portainer)

Desde la #1041 **no hay redespliegue automático**: se quitó el workflow
`.github/workflows/deploy.yml` y el secreto `PORTAINER_WEBHOOK_URL` ya no se usa
(si sigue guardado en GitHub, se puede borrar).

Cada merge a `main` sigue compilando y subiendo las imágenes
(«Imágenes Docker (GHCR)», `images.yml`). Para ponerlas en producción:

1. En GitHub → **Actions**, comprueba que «Imágenes Docker (GHCR)» terminó en
   verde para el commit que quieres desplegar.
2. En Portainer, abre el **stack** → **Update the stack** con **Re-pull image**
   activado (las imágenes van con `pull_policy: always`). Portainer descarga
   las imágenes nuevas y reinicia los contenedores; no compila nada.
3. Las migraciones se aplican solas al arrancar el API.
4. Recarga el panel con **Ctrl/Cmd + Shift + R**.

### Si el web sigue saliendo viejo

Comprueba en GitHub → Actions que «Imágenes Docker (GHCR)» terminó en verde
para ese commit y que el redeploy descargó la imagen (Portainer → Images:
`storageos-web` con fecha de hoy). Recarga con **Ctrl/Cmd + Shift + R**.

---

## 7. Bootstrap: planes de suscripción + super admin

`pnpm db:seed` (que crea planes y datos demo) **no puede correr en producción**:
usa `tsx` + los fuentes TS, que no están en la imagen compilada. En su lugar
hay un script de bootstrap idempotente, `apps/api/src/scripts/bootstrap.ts`,
que se compila a `dist/scripts/bootstrap.js` dentro de la imagen del API y:

1. Siembra los planes `free`/`starter`/`pro`. **Imprescindible**: el registro
   de un tenant exige el plan `starter`; sin él, falla con
   _"Configuracion de planes incompleta"_.
2. Crea la serie de facturación por defecto (`A`, prefijo `FA`) en los tenants
   que no tienen ninguna (el registro ya la crea desde el 2026-10-22).
3. Crea el super admin inicial **si** defines `BOOTSTRAP_SUPERADMIN_EMAIL` y
   `BOOTSTRAP_SUPERADMIN_PASSWORD` (no resetea la password si el admin ya
   existe).

### 7.1 Automático (recomendado, Portainer)

`docker-compose.portainer.yml` incluye un servicio one-shot `bootstrap` que
corre tras `migrate` en cada deploy. Define en las _Environment variables_ de
Portainer (ver `.env.prod.example`):

```ini
BOOTSTRAP_SUPERADMIN_EMAIL=tu@correo.com
BOOTSTRAP_SUPERADMIN_PASSWORD=<contraseña fuerte>
BOOTSTRAP_SUPERADMIN_NAME=Owner
```

En el redeploy verás en sus logs `[bootstrap] planes OK: free, starter, pro` y
`[bootstrap] super admin OK: ...`. Es idempotente: correr de nuevo no duplica.

### 7.2 Manual (CLI / consola del contenedor)

```bash
docker exec \
  -e BOOTSTRAP_SUPERADMIN_EMAIL=tu@correo.com \
  -e BOOTSTRAP_SUPERADMIN_PASSWORD='contraseña fuerte' \
  $(docker ps -qf name=api | head -1) node dist/scripts/bootstrap.js
```

(Sin las dos env de super admin, solo siembra los planes.)

Luego entra en `https://app.tu-dominio.com/admin/login`, cambia la contraseña y
**activa el 2FA**.

---

## 8. Verificación

```bash
# Health del API a través de NPM (HTTPS)
curl -sS https://api.tu-dominio.com/health
# -> {"status":"ok","timestamp":"..."}

# Web responde HTML
curl -sS -o /dev/null -w "%{http_code}\n" https://app.tu-dominio.com
# -> 200

# Headers de seguridad
curl -sSI https://app.tu-dominio.com | grep -iE 'strict-transport|x-frame|x-content-type'

# Registro funciona
curl -sS -X POST https://api.tu-dominio.com/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"test@test.com","password":"Test12345!","name":"Test","tenantName":"Test","tenantSlug":"test-tenant"}'
```

---

## 9. Releases (actualizaciones)

```bash
cd /opt/storageos

# 1. Bajar nuevo código y fijar release tag
git fetch --tags
git checkout v0.5.0
sed -i 's/^RELEASE_TAG=.*/RELEASE_TAG=v0.5.0/' .env.prod

# 2. Reconstruir imágenes (cache de capas acelera mucho)
docker compose -f docker-compose.prod.yml --env-file .env.prod build api web

# 3. Aplicar migraciones ANTES del rolling restart
docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm migrate

# 4. Recrear contenedores con la nueva imagen
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d api web

# 5. Limpiar imagenes huérfanas
docker image prune -f
```

Para hacer rollback: `git checkout <tag-anterior>` + repetir build + restart. Los datos persisten en los volúmenes nombrados.

---

## 10. Backups

Ver `scripts/README.md` para los scripts. Resumen:

- `scripts/backup.sh` cifra el dump con GPG y lo sube a Backblaze B2.
- Cron sugerido `0 3 * * *` (3 AM Europe/Madrid).
- Retención local 30 días, remota ilimitada (gestionada en B2 con object lock).

```bash
# Cron del usuario deploy
crontab -e
# Añadir:
0 3 * * * /opt/storageos/scripts/backup.sh >> /var/log/storageos-backup.log 2>&1
```

### 10.1. Backup DENTRO del stack (recomendado — sin depender del crontab del host)

Además de `scripts/backup.sh` (que corre en el host y usa `docker compose exec`),
el compose de producción incluye un servicio **`backup`** (perfil `backup`, opt-in)
que respalda **Postgres** a diario **desde dentro del stack** — sobrevive a un
reprovisionamiento del host y no depende de que alguien configure el crontab. Se
conecta directo a `postgres` por la red interna (sin docker socket): `pg_dump`
custom → cifrado GPG AES-256 → subida a Backblaze B2 (S3-compatible), con
retención local `BACKUP_RETENTION_DAYS`.

Activar (Portainer: añadir `backup` a **COMPOSE_PROFILES** en el Environment del
stack; o CLI):

```bash
COMPOSE_PROFILES=backup docker compose -f docker-compose.prod.yml up -d backup
docker compose logs -f backup   # ver "[backup] subido a B2"
```

Variables necesarias (Environment del stack o `.env.prod`): `BACKUP_GPG_PASSPHRASE`,
`B2_ENDPOINT`, `B2_BUCKET`, `B2_REGION`, `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY`
(y opcionales `BACKUP_RETENTION_DAYS`, `BACKUP_INTERVAL_SECONDS`). El servicio
respalda **Postgres** (los datos transaccionales críticos); para respaldar además
los **archivos de MinIO** (documentos, PDFs) usa `scripts/backup.sh` desde el host
(paso 4 del script) o añade un sidecar de sincronización a B2.

> El intervalo por defecto es 24 h desde el arranque del servicio. Para forzar un
> backup inmediato: `docker compose restart backup`.

---

## 10.4. Email con Brevo (recomendado)

La app envía por la **API transaccional de Brevo** (`EMAIL_PROVIDER=brevo`). Una
sola cuenta de la plataforma sirve para todos los tenants.

1. En Brevo → **Senders, domains & dedicated IPs → Domains**, añade `trasteros.pro`
   y pon en el DNS los registros que indica (código de verificación, DKIM y
   DMARC). Pulsa **Authenticate** hasta que salga verificado.
2. Brevo → **SMTP & API → API keys** → crea una clave.
3. Variables de Portainer (en `api` **y** `worker`, que es quien envía las colas):
   ```
   EMAIL_PROVIDER=brevo
   BREVO_API_KEY=xkeysib-...
   EMAIL_FROM_NAME=TrasterOS
   EMAIL_FROM_ADDRESS=no-reply@trasteros.pro
   ```
4. Redeploy y prueba con «¿Olvidaste la contraseña?».

**Brevo y Resend a la vez** (para sumar los cupos gratuitos de ambos): pon
`BREVO_API_KEY` **y** `RESEND_API_KEY`, y autentica `trasteros.pro` en los dos
(cada uno usa sus propios registros DKIM; conviven). En el panel de super admin
→ **Comunicación → Correo saliente** eliges el principal y si, al fallar (p. ej.
cupo diario agotado), se reintenta con el otro; hay un botón de correo de
prueba. El cambio se aplica en menos de un minuto en `api` y `worker`.
`EMAIL_PROVIDER` queda como valor por defecto si en el panel no se elige nada
(déjala en `brevo`; si la quitas vale `smtp`, que en producción no tiene
servidor).

**Dominio propio de correo de cada tenant** (funcionalidad «Dominio propio»):
el tenant indica su dominio en Ajustes → Correo; la app lo da de alta en la
**misma cuenta Brevo de la plataforma** (`BREVO_API_KEY`) y le muestra los
registros DNS. Al verificarlo, sus correos a inquilinos salen desde
`<dirección>@<su-dominio>` y **siempre por Brevo** (aunque en el panel el
principal sea Resend). Un cron diario verifica los pendientes y avisa si uno
verificado deja de estarlo (vuelve al remitente de la plataforma). Sin
`BREVO_API_KEY` la opción responde 503.

- Además de los registros de Brevo, el tenant publica un TXT propio
  `_trasteros.<dominio>` = `trasteros-verification=<código>`: Brevo solo prueba
  que el dominio apunta a nuestra cuenta, no de qué tenant es. Sin ese TXT no se
  verifica (evita que un tenant use el dominio de otro).
- Si el dominio ya existía en la cuenta Brevo (p. ej. creado a mano), se adopta
  (la app consulta primero si existe; Brevo no avisa de duplicados al crear).
- Los nombres de los registros se muestran **relativos al dominio**
  (`_trasteros`, `brevo1._domainkey`, `@` para la raíz), que es lo que piden los
  paneles DNS: añaden el dominio solos.
- Con un dominio ya puesto, el tenant no puede cambiarlo desde el formulario:
  tiene que quitarlo y añadir el nuevo (y volver a poner sus DNS).
- La app **nunca borra dominios de Brevo** (ni al quitarlos ni al cambiarlos):
  si fue un error, volver a añadirlo no obliga a rehacer los DNS. Los que ya no
  usa ningún tenant aparecen en el panel admin → Comunicación → Correo saliente
  → «Dominios en Brevo sin uso», con un botón para borrarlos de Brevo.

**Avisos de entrega (recomendado).** Brevo y Resend aceptan un correo y pueden
rechazarlo o rebotarlo después (p. ej. remitente sin autenticar): sin estos
avisos la app lo da por enviado. Con ellos, cada comunicación pasa a
«entregada», «rebotada» o «fallida», el tenant recibe un aviso en la app y los
rechazos de correos de la plataforma llegan al super admin. Las URLs están en el
panel admin → Correo saliente → «Avisos de entrega».

- **Brevo** → Transactional → Settings → Webhook → URL
  `https://api.trasteros.pro/webhooks/email-events/brevo?token=<EMAIL_WEBHOOK_TOKEN>`,
  eventos Delivered, Hard bounce, Invalid email, Blocked y Error. En Portainer,
  `EMAIL_WEBHOOK_TOKEN` = un valor aleatorio largo (el mismo de la URL).
- **Resend** → Webhooks → Add endpoint
  `https://api.trasteros.pro/webhooks/email-events/resend`, eventos
  `email.delivered`, `email.bounced`, `email.failed`, `email.complained`,
  `email.suppressed`; su «Signing secret»
  (`whsec_…`) va en `RESEND_WEBHOOK_SECRET`.
- Sin la variable, el endpoint responde 404 (el aviso queda desactivado).

**Alternativa por SMTP** (mismo resultado): `EMAIL_PROVIDER=smtp`,
`SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_USER=<login SMTP de
Brevo>`, `SMTP_PASSWORD=<clave SMTP>`, `SMTP_SECURE=false`. Sin `SMTP_USER` el
envío SMTP va sin autenticación ni TLS (solo vale para Mailpit en local).

**Remitente de los correos a inquilinos**: los que un tenant envía a sus
inquilinos (recordatorios, campañas, automatizaciones, enlaces del portal, lista
de espera, ofertas de retención) salen con **el nombre del tenant** como
remitente visible, desde `EMAIL_FROM_ADDRESS`, y las respuestas van al email de
facturación del tenant (o al del propietario). Los correos de cuenta y los
avisos de la plataforma al tenant salen como `EMAIL_FROM_NAME`.

## 10.5. Setup de Resend producción

Necesario **antes** del primer envío real desde producción. Sin SPF/DKIM/DMARC, los emails caen en spam o se rechazan.

### 10.5.1 Crear cuenta y dominio en Resend

1. Ir a https://resend.com/signup, crear cuenta con el email del owner.
2. Ir a **Domains** → **Add Domain** → introducir `tu-dominio.com` (NO el subdominio del email).
3. Resend muestra 3 registros DNS que hay que añadir en tu proveedor (Cloudflare, Namecheap, Hetzner DNS, etc.):

   | Tipo  | Host                | Valor                                               | Notas         |
   | ----- | ------------------- | --------------------------------------------------- | ------------- |
   | TXT   | `send`              | `v=spf1 include:amazonses.com ~all`                 | SPF           |
   | CNAME | `resend._domainkey` | `<valor que da Resend>`                             | DKIM          |
   | TXT   | `_dmarc`            | `v=DMARC1; p=none; rua=mailto:dmarc@tu-dominio.com` | DMARC monitor |

   El subdominio `send.tu-dominio.com` se usa como `from` de los emails.

4. En el panel de Resend pulsa **Verify**. Tarda 1-30 minutos según el TTL DNS.

### 10.5.2 Crear API key

1. **API Keys** → **Create API Key** → nombre `storageos-prod`, dominio `tu-dominio.com`, permission `sending_access`.
2. Copia el `re_xxxxx`. Solo se muestra una vez.

### 10.5.3 Configurar `.env.prod`

```env
EMAIL_PROVIDER=resend
EMAIL_FROM_NAME=TrasterOS
EMAIL_FROM_ADDRESS=no-reply@send.tu-dominio.com   # el subdominio que verificaste
RESEND_API_KEY=re_xxxxxxxx
```

Reinicia la api: `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d api`.

### 10.5.4 Verificar el envío

```bash
curl -X POST https://api.tu-dominio.com/auth/password/forgot \
  -H 'Content-Type: application/json' \
  -d '{"email":"tu-email-personal@gmail.com","tenantSlug":"tu-tenant"}'
```

Si recibes el email en gmail/outlook (no en spam), el setup está bien. Revisa el header `Authentication-Results` — debe decir `spf=pass dkim=pass dmarc=pass`.

### 10.5.5 Endurecer DMARC (después de 7 días sin problemas)

```dns
_dmarc TXT  "v=DMARC1; p=quarantine; rua=mailto:dmarc@tu-dominio.com; pct=100"
```

Y eventualmente `p=reject`.

### 10.5.6 Webhooks de Resend (post-MVP)

Resend puede notificar `delivered`/`bounced`/`complained` para que actualicemos `communications.status`. Configurarlo cuando exista el endpoint `POST /webhooks/resend` (pendiente backlog post-MVP).

---

## 11. Activar Veri\*Factu en producción

A partir de **2026-07-01** entra en vigor el RD 1007/2023 (Veri\*Factu). Cualquier factura emitida por un tenant español debe enviarse al AEAT en tiempo real. La Fase 10 cierra esta integración con cliente real (mTLS + SOAP) por tenant. Pasos para activarla en una instalación productiva.

### 11.1. Pre-requisitos del tenant

- Cada tenant debe disponer de un **certificado digital** válido para AEAT:
  - **FNMT-CERES** persona física o jurídica (gratuito, descarga desde la sede de FNMT).
  - **Camerfirma**, **ANCERT**, **EDICOM** o cualquier otro PSC reconocido por AEAT.
  - Formato: PKCS#12 (`.p12` o `.pfx`) con clave privada exportable + password.
  - Periodo de validez: como mínimo 3 meses por delante.
- El **NIF del certificado debe coincidir** con `tenants.tax_id` (validación implícita al firmar registros).

### 11.2. Subir certificado al panel

- El owner del tenant accede a `/settings/billing/verifactu` (rol-gated `owner|manager`).
- Pulsa "Subir certificado", selecciona el `.p12`/`.pfx`, introduce la password del certificado, elige `environment` (`sandbox` o `production`).
- El backend parsea el PKCS#12 con `node-forge`, valida vigencia, extrae `CN`/`NIF`/`issuer`, cifra el binario con `MASTER_ENCRYPTION_KEY` (AES-256-GCM) y persiste en `tenant_aeat_credentials`. La password se cifra con el mismo mecanismo.
- El badge muestra estado (vigente, próximo a expirar < 30d, expirado) y permite revocarlo con confirmación.

### 11.3. Cambiar `AEAT_MODE` a `sandbox` o `production`

En `/opt/storageos/.env.prod` añadir/ajustar:

```env
# Veri*Factu modo real (sandbox = preproducción AEAT, production = real)
AEAT_MODE=sandbox

# Endpoints oficiales AEAT
AEAT_SANDBOX_ENDPOINT=https://prewww1.aeat.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/SistemaFacturacionV1
AEAT_PRODUCTION_ENDPOINT=https://www1.agenciatributaria.gob.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/SistemaFacturacionV1
AEAT_TIMEOUT_MS=30000
```

Los datos del sistema informático (fabricante Urbanbox Soluciones SL, TrasterOS, código y versión) no son variables: van en `VERIFACTU_SYSTEM` (`packages/shared/src/billing/verifactu.ts`) y tienen que coincidir con la declaración responsable (§110).

Reinicia el contenedor API para recoger los cambios:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --force-recreate api
```

> `AEAT_MODE=stub` sigue disponible para entornos de demo internos (sin envío real, hashes/QR sintéticos).

### 11.4. Verificar el flujo

1. Emite una factura desde el panel (`/invoices/new` → `issue`).
2. En `/invoices/[id]`, el `<VerifactuBadge>` muestra:
   - `Pendiente` durante los primeros segundos mientras el worker procesa.
   - `Aceptada (CSV: <código>)` con badge verde cuando AEAT responde correctamente.
3. Si aparece `Rechazada` o `Error de envío`, abre el modal "Ver respuesta AEAT" para diagnosticar el error.

### 11.5. Monitoreo

- Logs estructurados con `pino` y tags `[Verifactu]`, `[RealAeatClient]`, `[VerifactuProcessor]`.
- En Grafana/Loki (cuando estén montados): filtro `service="api" component=~"Verifactu.*"`.
- Cola BullMQ visible en BullBoard si está montado (Fase 8); job `send-to-aeat` con `attempts: 3` y backoff exponencial de 60s base.
- `aeat_status` por factura visible en BD. Query útil para diagnosticar rechazos:

  ```sql
  SELECT invoice_number, aeat_status, aeat_sent_at, aeat_response->>'message'
  FROM invoices
  WHERE tenant_id = '...' AND aeat_status IN ('error', 'rejected')
  ORDER BY aeat_sent_at DESC
  LIMIT 50;
  ```

### 11.6. Reenviar manualmente

- En `/invoices/[id]`, botón "Reenviar a AEAT" disponible cuando `aeatStatus IN (NULL, 'error', 'rejected')`.
- Llama a `POST /billing/invoices/:id/resend-aeat` → resetea el estado y reencola el job en la cola `verifactu`.
- Útil tras incidencias del lado AEAT o tras corregir datos del cliente (NIF, dirección).

### 11.7. Incidencias conocidas

- **Mantenimiento AEAT**: la sede tiene ventanas de mantenimiento programadas (ver `https://sede.agenciatributaria.gob.es/Sede/incidencias-comunicaciones.html`). Durante una ventana, los envíos pueden fallar; el retry BullMQ los recoge automáticamente.
- **Versión del sistema informático**: si cambia la parte de facturación (campos, huella, formato del registro), sube `VERIFACTU_SYSTEM.version` en `packages/shared/src/billing/verifactu.ts` y firma la declaración responsable de esa versión.
- **NIF mal formado**: si AEAT rechaza con error de validación, verifica que `customers.documentNumber` esté bien formateado (DNI sin guiones, CIF con letra inicial + 8 dígitos). El builder XML escapa pero no normaliza.
- **Certificado caducado**: si el certificado del tenant expira, todas las facturas quedan en `error` con mensaje `cert_expired`. El tenant debe subir uno nuevo desde `/settings/billing/verifactu`. Las facturas en error se pueden reenviar manualmente una vez actualizado.

---

## 12. Activar separación API/worker en producción (Sub-bloque 14A.1)

Por defecto, el API y el worker comparten el mismo grafo de módulos, lo que significa que ambos procesos ejecutarían los `@Cron` y los `@Processor` BullMQ. Si esto se deja activo en producción, los crons (facturación recurrente diaria, dunning, alertas de seguridad...) se disparan DOS veces y generan facturas, emails y bloqueos duplicados.

El flag `ENABLE_WORKERS_IN_API` controla este comportamiento.

### 12.1. Configuración

1. **En `.env.prod` del API**, asegurarse de que está:

   ```ini
   # API HTTP-only: no ejecuta workers BullMQ ni crons.
   ENABLE_WORKERS_IN_API=false
   ```

   `docker-compose.prod.yml` ya lo fija defensivamente en el servicio `api` por si se olvida en `.env.prod`. El worker NO necesita esta variable: su `main.ts` la fuerza a `'true'` antes de cualquier import, así que siempre registra Processors y Crons aunque comparta `.env.prod` con el API.

2. **Verificar que `apps/worker` está corriendo**:

   ```bash
   docker compose -f docker-compose.prod.yml ps worker
   # Estado esperado: Up (healthy)
   ```

3. **Comprobar logs**:

   ```bash
   docker compose -f docker-compose.prod.yml logs -f worker
   # Debes ver: "TrasterOS worker started"
   ```

### 12.2. Riesgo si el worker está caído

Si `ENABLE_WORKERS_IN_API=false` y el contenedor `worker` está caído, los jobs encolados por el API (facturas a Veri\*Factu, comunicaciones, etc.) se acumulan en Redis SIN procesarse. No se pierden — BullMQ los conserva — pero no se ejecutan hasta que el worker vuelva.

Mitigación: el panel de admin (`/admin`) muestra el contador de jobs `waiting` por cola; pasar de cero a >50 sostenido es señal de worker parado. Como cinturón adicional:

```bash
# Conexión rapida a Redis para inspeccionar colas BullMQ.
docker compose -f docker-compose.prod.yml exec redis \
  redis-cli -a "$REDIS_PASSWORD" LLEN bull:verifactu:wait
```

### 12.3. Rollback

Si por cualquier motivo necesitas que el API vuelva a ejecutar los workers (por ejemplo, durante una migración en la que el contenedor `worker` no está disponible), basta con:

```bash
# 1. Editar /opt/storageos/.env.prod -> ENABLE_WORKERS_IN_API=true
# 2. Recrear solo el API (el worker no se ve afectado, pero conviene
#    pararlo para no duplicar):
docker compose -f docker-compose.prod.yml stop worker
docker compose -f docker-compose.prod.yml up -d api
```

Cuando se restaure el worker, revertir `ENABLE_WORKERS_IN_API` a `false` y `up -d` ambos servicios.

---

## 12B. Verificar cobros SEPA (Stripe test mode)

El cobro por domiciliación SEPA usa el mismo `StripeGateway` que tarjeta (payment method `sepa_debit`). Antes de pasar a claves live, validar el ciclo completo en test mode:

1. **Claves test**: `STRIPE_SECRET_KEY=sk_test_...` + `STRIPE_PUBLISHABLE_KEY=pk_test_...` en el `.env` del API.
2. **Webhook local**: `stripe listen --forward-to localhost:4000/webhooks/stripe` (Stripe CLI); copiar el `whsec_...` que imprime a `STRIPE_WEBHOOK_SECRET`.
3. **Registrar IBAN**: en el panel, ficha del cliente → pestaña **Pagos** → "Añadir método de pago" → pestaña SEPA del formulario. IBANs de test de Stripe para España (doc oficial: https://docs.stripe.com/payments/sepa-debit/accept-a-payment):
   - `ES0700120345030000067890` — el cobro **liquida OK** (en segundos en test mode).
   - `ES9121000418450200051332` — el cobro **falla** al liquidar (`payment_intent.payment_failed`).
   - `ES5000120345030000067892` — **dispute inmediato** (`charge.dispute.created`), que debe revertir el pago y devolver la factura a `overdue`.
4. **Cobrar**: factura `issued` → "Cobrar (auto)". El toast debe avisar "Cobro SEPA iniciado…" y el payment quedar `processing`.
5. **Confirmar**: al llegar el webhook, la factura pasa a `paid` (o el payment a `failed`). Con el IBAN de chargeback, verificar que el payment vuelve a `failed` con `failureReason: disputed: ...` y la factura a `overdue`.

El mandato SEPA lo muestra el formulario de Stripe (texto legal estándar); en el flujo staff el operador debe tener el mandato firmado por el cliente (papel o contrato) antes de registrar el IBAN.

**Self-service desde el portal**: el inquilino puede registrar su propio IBAN/tarjeta y pagar facturas pendientes desde el portal (magic link → card "Método de pago" → "Añadir IBAN o tarjeta"; el mandato SEPA lo acepta online el propio pagador en el formulario). Para validarlo en test mode: pedir magic link con el email del customer de prueba, añadir un IBAN de test y pulsar "Pagar" en una factura `issued` — debe quedar `processing` y resolverse vía webhook igual que el flujo staff.

**Cobro automático al emitir** (opt-in por tenant): activar el switch "Cobro automático" en `/settings/billing` (solo owner). Para validarlo en test mode: con el flag activo y un customer con IBAN de test guardado, emitir una factura — sin tocar ningún botón debe aparecer un payment `processing` (cola BullMQ `payments`; en producción la consume el worker, así que el worker debe estar arriba). Las facturas de customers sin método quedan `issued` sin error (skip con log `[auto-charge] skip`).

---

## 12C. Stripe live (producción) — cobro de las suscripciones

La cuenta de Stripe es **la de la plataforma** y cobra la cuota de los tenants (plan + extras). Los tenants que quieran cobrar con tarjeta por Stripe conectan **su propia cuenta** (Stripe Connect, §12D): ese dinero va a su cuenta, no a la tuya. `TENANT_CARD_PAYMENTS_ENABLED` se queda en `false` (no ponerla en Portainer): con ella, los cobros de los tenants sin cuenta conectada irían a la cuenta de la plataforma.

1. **Activar la cuenta** en Stripe (datos fiscales y bancarios) y pasar el dashboard a **modo live**.
2. **Productos y precios**: en Stripe → Product catalog, un producto por plan (Starter, Pro, Administrador) con un precio recurrente mensual y, si se ofrece, otro anual, en EUR. Si los precios de `/admin/plans` son «IVA incluido» (Facturación SaaS → ajustes), el precio de Stripe es el final; si son «+IVA», el precio sin IVA (la app crea sola el TaxRate del IVA y lo añade a las suscripciones nuevas). Copiar cada `price_...` en `/admin/plans` (Stripe Price ID mensual / anual). Los extras no necesitan nada: su precio se crea solo al pasarlos a «Cobrar por Stripe».
3. **Portal de cliente**: Settings → Billing → Customer portal → guardar la configuración en modo live (sin ella el botón «Gestionar suscripción» falla). Permitir actualizar el método de pago, ver facturas y cancelar; no permitir cambiar de plan desde el portal (el cambio lo hace la app).
4. **Claves** → Portainer, variables del servicio **api**: `STRIPE_SECRET_KEY=sk_live_...` y `STRIPE_PUBLISHABLE_KEY=pk_live_...` (el web no necesita nada: el pago se hace en la página de Stripe Checkout).
5. **Webhook** (Developers → Webhooks → Add endpoint), URL `https://api.<dominio>/webhooks/stripe`, eventos:
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.payment_succeeded`, `invoice.payment_failed`
   - `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`
   - Copiar el **Signing secret** (`whsec_...`) → `STRIPE_WEBHOOK_SECRET` (api).
6. **Nginx Proxy Manager**: la _Custom location_ de `/webhooks/stripe` con `Request body size` ≥ 5MB y sin caché (Stripe firma el cuerpo tal cual).
7. **Redeploy** del stack para que el api coja las variables.
8. **Prueba**: con un tenant de prueba, Ajustes → Suscripción → Suscribirse → pagar. Comprobar en Stripe que la entrega del webhook da `200` y en el panel admin que el tenant pasa a `active` con el periodo, el pago aparece en su pestaña Pagos y se emite su factura. Luego reembolsar desde Stripe y comprobar que la factura recibe su abono.

> Los tenants exentos o con pago manual/SEPA no pasan por Stripe. Un tenant que ya paga por Stripe cambia de plan desde la app (con prorrateo); para pasarlo a transferencia, «Pasar a pago manual» en su ficha.

---

## 12D. Stripe Connect — los tenants cobran con tarjeta en su propia cuenta

Cada tenant conecta su cuenta de Stripe (tipo Express) desde Configuración → Cobros y elige si la tarjeta se cobra con Redsys o con Stripe. Los cobros se hacen **en su cuenta** y la plataforma se queda la comisión (`/admin/payments`, 2 % por defecto).

1. **Activar Connect** en la cuenta de Stripe de la plataforma (Connect → Get started): plataforma de tipo «marketplace/plataforma», cuentas **Express**, país España. Rellenar el perfil de la plataforma (nombre, web, icono y color: es lo que ve el tenant en el registro de Stripe).
2. **Webhook de Connect** (Developers → Webhooks → Add endpoint → «Events on Connected accounts»), URL `https://api.<dominio>/webhooks/stripe-connect`, eventos:
   - `account.updated`, `account.application.deauthorized`
   - `payment_intent.succeeded`, `payment_intent.payment_failed`
   - `charge.refunded`, `charge.dispute.created`
   - Copiar su **Signing secret** → `STRIPE_CONNECT_WEBHOOK_SECRET` (api). Es distinto del de §12C.
3. **Nginx Proxy Manager**: la misma _Custom location_ que `/webhooks/stripe` (cuerpo ≥ 5MB, sin caché) también para `/webhooks/stripe-connect`.
4. **Redeploy** y prueba con un tenant: Configuración → Cobros → «Conectar Stripe» → completar el registro → al volver, «Lista para cobrar» → elegir Stripe → en el portal del inquilino, guardar una tarjeta y pagar una factura. En el panel de Stripe del tenant debe verse el cobro y en el de la plataforma la comisión (Connect → Collected fees).

> Las disputas de un cobro de una cuenta Express las paga la cuenta del tenant, pero si su saldo no cubre la pérdida la responde la plataforma (así funciona Express).

---

## 12E. Redsys con pago por referencia (cobro automático con el TPV del tenant)

Para que la tarjeta guardada en Redsys se cobre sola cada mes:

1. El tenant pide a **su banco** que active en su TPV virtual el **pago por referencia** (también lo llaman «pago con referencia», «tokenización» o COF) y las operaciones **sin el cliente presente (MIT)** por la API REST. Sin eso, Redsys rechaza los cobros automáticos.
2. En Configuración → Cobros → Redsys marca «Pago por referencia» y, en la misma pantalla, el **cobro automático** al emitir (y si quiere, los reintentos).
3. El inquilino, al pagar con tarjeta desde el portal o al firmar la reserva, deja marcada «Guardar mi tarjeta…». A partir de ahí las cuotas se cobran solas; si el banco la rechaza o caduca, el cobro queda fallido, el inquilino recibe el aviso y entra el proceso de impago.

No hay variables nuevas en producción (el endpoint REST de Redsys sale del entorno test/live del tenant).

---

## 13. Observabilidad (mínima)

- **Sentry**: definir `SENTRY_DSN` en `.env.prod` (misma variable para `api` y `worker`; ambos la leen en su `instrument.ts`). Sin DSN, Sentry es un no-op. El API reporta los errores 5xx desde `HttpExceptionFilter`; el worker captura unhandled rejections/exceptions. Opcional: `SENTRY_TRACES_SAMPLE_RATE` (default `0`, solo errores).
- **Uptime Kuma**: contenedor adicional monitoreando `https://app.tu-dominio.com`, `https://api.tu-dominio.com/health/ready` y `https://api.tu-dominio.com/health/worker`. `/health/ready` comprueba Postgres + Redis (503 con `details` si algo cae); `/health/worker` comprueba el heartbeat que el proceso de workers escribe en Redis cada minuto (503 `worker_stale` si lleva >3 min sin latir — worker caído o colgado, los crons no corren). `/health` es solo liveness.
- **Colas BullMQ**: página `/admin/queues` del panel super admin con counts por cola (waiting/active/failed/...) y los últimos jobs fallidos con su motivo. Los failed se retienen 30 días en Redis.
- **Logs**: `docker compose ... logs -f api` para inspección puntual, o el stack Loki + Grafana de abajo para agregación + dashboards + alertas.

### 13.1 Loki + Grafana + Promtail (logs agregados + dashboards + alertas)

Stack **autohospedado y opcional** (perfil `observability`, apagado por defecto). Los logs no salen del VPS. Config versionada en [`observability/`](../observability/) (ver su `README.md`).

- **Qué hace**: Promtail descubre los contenedores por el socket de Docker y envía sus logs a Loki, etiquetados por servicio (`api`/`worker`/`web`). Grafana provisiona automáticamente datasources (Loki + Postgres), el dashboard **TrasterOS — Overview** y dos reglas de alerta.
- **Dashboard**: volumen de logs por servicio, errores API/worker (24h), violaciones CSP (24h), intentos de login fallidos (sobre `security_events`), top emails/IP con login fallido, y logs de errores + violaciones CSP recientes.
- **Alertas por email** (contact point provisionado, reutiliza tu SMTP):
  - _Pico de violaciones CSP_ — > 50 en 5 min.
  - _Pico de errores API/worker_ — > 20 logs de error en 5 min.
  - El brute-force de login ya lo alerta `SecurityAlertsService` por separado; Grafana añade visibilidad histórica.
- **Activar**:
  - Compose directo: `docker compose -f docker-compose.prod.yml --profile observability up -d`.
  - Portainer: añade `COMPOSE_PROFILES=observability` en la sección Environment del stack y vuelve a desplegar.
- **Exponer Grafana**: Proxy Host en NPM (`grafana.tu-dominio.com` → `grafana:3000`). **No** publiques Loki ni Promtail.
- **Variables nuevas** (Portainer / `.env.prod`): `GF_ADMIN_PASSWORD` (obligatoria), `GF_SERVER_ROOT_URL`, `GF_ALERT_EMAIL` (cae a `SECURITY_ALERT_EMAIL`), y para que envíe emails `GF_SMTP_ENABLED=true` + `GF_SMTP_HOST` + `GF_SMTP_USER` + `GF_SMTP_PASSWORD` + `GF_SMTP_FROM_ADDRESS`. El datasource Postgres reutiliza `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB` (solo `SELECT`).
- **Coste**: ~300-500 MB RAM extra. Si el VPS va justo, deja el perfil apagado y usa `logs -f` puntual.

---

## 15. Activar WhatsApp Business (Meta Cloud API)

El envío de WhatsApp (recordatorios de dunning, avisos) usa el `WhatsAppProvider` abstracto. En dev/test el provider es `stub` (solo loggea). Para enviar de verdad:

1. **Alta en Meta**: crear una app en [Meta for Developers](https://developers.facebook.com/) con el producto **WhatsApp**, asociar un **número de teléfono de empresa** y obtener su `Phone number ID`.
2. **Token permanente**: generar un _System User_ con un token de acceso permanente con permisos `whatsapp_business_messaging`.
3. **Variables** (Portainer / `.env.prod`):
   - `WHATSAPP_PROVIDER=meta_waba`
   - `WHATSAPP_FROM_PHONE_ID=<phone number id>`
   - `WHATSAPP_ACCESS_TOKEN=<token permanente>`
   - Redeploy del `api` (y `worker`).
4. **Plantillas aprobadas (clave)**: los mensajes **iniciados por el negocio** (dunning, avisos proactivos) SOLO se pueden enviar con una **plantilla aprobada** por Meta — el texto libre únicamente vale dentro de la ventana de 24h tras un mensaje del cliente. Da de alta y aprueba las plantillas en _WhatsApp Manager → Plantillas_ antes de usarlas.
5. **Conectar la plantilla WABA a una `message_template`** (Layer B): en la plantilla de TrasterOS del canal `whatsapp`, rellena por API (`PATCH /v1/message-templates/:id`):
   - `whatsappTemplateName`: nombre exacto de la plantilla aprobada en Meta.
   - `whatsappTemplateLanguage`: código de idioma (e.g. `es`).
   - `whatsappTemplateVariables`: lista **ordenada** de nombres de variable que mapean a los parámetros posicionales `{{1}}`, `{{2}}`… de la plantilla.
     Al encolar un envío `whatsapp` con esa plantilla, el outbox snapshotea nombre/idioma y resuelve los parámetros posicionales, y `MetaWabaProvider` envía por plantilla. Sin `whatsappTemplateName` se envía como texto libre (solo válido dentro de la ventana de 24h).

> Estado: provider real (`MetaWabaProvider`) + selección por `WHATSAPP_PROVIDER` + envío por plantilla aprobada conectado al outbox y a `message_templates` (Layer B). Tests: `meta-waba-provider.spec` 4/4 + `whatsapp-template-util.spec` 3/3. Pendiente menor: editor de plantillas en el panel (hoy los campos WABA se fijan por API/seed; el catálogo del frontend es de solo lectura).

---

## 16. Integración contable Holded

Copia contable de las facturas en el Holded de cada tenant (no requiere variables de entorno; la API key se configura por tenant desde el panel). **TrasterOS emite las facturas y las registra en Veri\*Factu; Holded solo las contabiliza.** Usa la API v2 de Holded (`https://api.holded.com/api/v2`, `Authorization: Bearer`): la v1 está obsoleta y las claves nuevas (`pat_…`) solo funcionan con la v2.

1. En Holded: **Configuración → Numeración** → crear una serie de **facturas** y otra de **rectificativas** solo para TrasterOS y marcarlas **«No enviar a Verifactu»**. Imprescindible: si Holded enviara también estas facturas, quedarían registradas dos veces en la AEAT.
2. En Holded: **Configuración → Desarrolladores → API** → crear una API key (`pat_…`).
3. En TrasterOS: **Ajustes → Facturación → Contabilidad — Holded** → pegar la API key y **Guardar** → elegir las dos series (solo se pueden elegir las marcadas «No enviar a Verifactu»; el API lo comprueba contra Holded y rechaza las demás con `holded_series_not_excluded`) → marcar «Copiar las facturas a Holded automáticamente» → **Guardar** → **Probar conexión**.
4. Hasta que haya una serie de facturas elegida **no se envía nada** (la tarjeta lo indica).

Qué se copia:

- **Factura emitida** → factura aprobada en la serie elegida, con el contacto (buscado por NIF/email o creado) y cada línea con la clave de IVA de Holded de su porcentaje (`s_iva_21`, …). El **número legal de TrasterOS** va en la descripción y en las notas internas (en Holded el número es el de su serie).
- **Simplificada (F2, sin cliente)** → al contacto genérico «Clientes varios (facturas simplificadas)».
- **Rectificativa con importe negativo** → rectificativa (credit note) en la serie de rectificativas, indicando la factura que rectifica. Sin esa serie no se copia (queda el error en la tarjeta).
- **Cobro** → pago registrado en la factura de Holded (`payments.holded_synced_at` evita duplicarlo).
- **Anulación** → factura cancelada en Holded (`invoices.holded_cancelled_at`).

> La API key se guarda **cifrada** (AES-256-GCM) en `holded_settings`. La copia es best-effort sobre los eventos de factura emitida/cobrada/anulada; los fallos quedan en «Último error» y se reintentan con **«Enviar pendientes»** (facturas sin copiar, cobros y anulaciones pendientes) o con el botón de cada factura. Las anulaciones que lanza el worker (bookings impagados) se recogen con «Enviar pendientes».

## 17. Pago con tarjeta — Redsys (TPV bancario)

Permite a los inquilinos pagar facturas con tarjeta vía la pasarela alojada del banco. Config por tenant (no requiere variables salvo `API_BASE_URL`).

1. **`API_BASE_URL`** (variable de entorno del API): URL pública del API, p. ej. `https://api.tu-dominio.com`. Redsys envía ahí la notificación servidor-a-servidor (`/webhooks/redsys`).
2. En TrasterOS: **Ajustes → Facturación → Pago con tarjeta — Redsys** → introducir **código de comercio (FUC)**, **terminal**, **clave secreta** del comercio (la da el banco), **entorno** (Pruebas/Producción) y activar. La clave se guarda **cifrada** (AES-256-GCM).
3. El inquilino paga desde su **portal** ("Pagar con tarjeta") o el staff desde la factura ("Pagar con Redsys"): se genera un formulario firmado (`HMAC_SHA256_V1`) y el navegador se redirige a la pasarela del banco.
4. Al completar el pago, Redsys hace POST a `/webhooks/redsys`; TrasterOS **verifica la firma** y marca la factura pagada (idempotente). El cliente vuelve a `/pay/redsys/ok` o `/pay/redsys/ko`.

> En el panel del banco/Redsys hay que configurar la **clave secreta del comercio** y, si aplica, la URL de notificación. Entorno de pruebas: `sis-t.redsys.es`; producción: `sis.redsys.es` (lo elige el campo "entorno"). Verificación de firma + flujo testeados (`redsys-signature` 5/5, `redsys.e2e` 4/4); el pago real se valida en el entorno de pruebas del banco.

---

## 18. Dominio propio por tenant (white-label)

Un tenant del plan **`pro`** (o con la feature `custom_domain` activada por override) puede servir su web pública bajo **su propio dominio** (`trasteros-garcia.com`) en vez de `app.tu-dominio.com/s/garcia`. La landing, las páginas por local y la reserva (`/reservar`, o `/reservar/<centro>` con el local ya elegido, p. ej. `/reservar/mislata`; en inglés `…/l/en`) se sirven bajo su marca, y hay direcciones fijas para campañas (Google Ads): `/precios` y `/contacto` (la web de una página bajando sola a esa sección, con título propio) y `/<local>` (la página de cada local); el panel del staff y el portal siguen en el dominio de la plataforma.

**Cómo funciona**: el middleware del web (`apps/web/src/middleware.ts`) mira la cabecera `Host`. Si no es el de la plataforma (`NEXT_PUBLIC_SITE_URL`), consulta `GET /public/landing/resolve-domain?host=<host>` (con caché 60 s); si el dominio está **verificado**, reescribe internamente `/` → `/s/<slug>` (la URL del usuario queda limpia) y redirige el panel/admin al dominio de la plataforma. El CORS del API permite además los dominios verificados.

### 18.1 Flujo de alta (por dominio)

1. **El tenant** introduce su dominio en **Ajustes → Marca del portal y la web pública → Dominio propio** (`/settings/branding`). Queda **pendiente de activación** (`custom_domain_verified_at` nulo). Requiere el plan/feature (si no, 403).
2. **El tenant** crea en su proveedor de DNS un registro que apunte su dominio al VPS:
   - `A` → la IP pública del VPS (recomendado para el dominio raíz), o
   - `CNAME` → `app.tu-dominio.com` (para un subdominio como `www.` o `reservas.`).
3. **El super admin**, cuando el DNS ya resuelve al VPS, crea el **Proxy Host en NPM** para ese dominio:

   | Domain                 | Scheme | Forward Hostname | Forward Port | Cache | Block Common Exploits | Websockets |
   | ---------------------- | ------ | ---------------- | ------------ | ----- | --------------------- | ---------- |
   | `trasteros-garcia.com` | http   | `web`            | 3000         | yes   | yes                   | yes        |

   Pestaña **SSL** → Request a new SSL Certificate (Let's Encrypt) + Force SSL + HTTP/2. **No** hace falta un Proxy Host para el API: el navegador del inquilino llama al `api.tu-dominio.com` de siempre (el CORS ya permite el dominio custom una vez verificado).

4. **El super admin** entra en **`/admin/custom-domains`** (menú → Tenants → Dominios propios), comprueba el dominio en la lista de pendientes y pulsa **Activar**. A partir de ahí, `resolve-domain` lo resuelve y la web del tenant se sirve bajo su dominio (propagación ≤ 60 s por la caché del middleware).

Para desactivarlo: botón **Desactivar** en `/admin/custom-domains` (o el tenant lo borra en su branding). El dominio deja de servirse en ≤ 60 s.

### 18.2 Requisitos e infra

- **No hay wildcard posible** (son dominios de terceros): cada dominio necesita su propio Proxy Host + certificado Let's Encrypt. Let's Encrypt limita a ~50 certificados por semana y por dominio registrable — suficiente para el alta manual.
- El certificado **solo emite si el DNS ya resuelve al VPS**; por eso el flujo es pending → (DNS + NPM) → activar. Si NPM falla al emitir el certificado, casi siempre es que el DNS aún no ha propagado (esperar y reintentar).
- El dominio se guarda en minúsculas y es **único** a nivel de plataforma (409 `domain_taken` si otro tenant lo reclama).

### 18.3 Troubleshooting

- **La web del tenant carga la landing de la plataforma / 404**: el dominio no está verificado (`/admin/custom-domains` → Activar) o el Host no llega bien (revisar el Proxy Host y que `NEXT_PUBLIC_SITE_URL` sea el dominio de plataforma, no el custom).
- **CORS bloquea las llamadas al API desde el dominio custom**: el dominio no está verificado (el CORS solo permite los `custom_domain_verified_at` no nulos) — activar y esperar ≤ 5 min (caché del CORS).
- **Cambió el dominio y dejó de funcionar**: cambiar el dominio en el branding **resetea la verificación** → hay que reconfigurar el Proxy Host + reactivar.

> **Pendiente (v2)**: automatizar la creación del Proxy Host + certificado vía la API de NPM al activar, y verificación DNS por registro TXT sin intervención del admin. El email saliente sigue usando el dominio de la plataforma (SPF/DKIM por tenant es un bloque aparte).

---

## 19. Dominio de producción de la PLATAFORMA (`trasteros.pro`) + checklist de cambio de dominio

> Desde 2026-07-16 la plataforma vive en **`trasteros.pro`** (web) y
> **`api.trasteros.pro`** (API). Esta sección documenta el checklist completo
> para un cambio de dominio de plataforma y los 2 gotchas que costaron el
> primer despliegue.

### 19.1 DNS + Nginx Proxy Manager

Por cada hostname hace falta **su registro A y su Proxy Host con certificado
propio** (NPM emite un cert por hostname, no wildcard):

| Hostname            | A →        | Proxy Host (Scheme http) | SSL                       |
| ------------------- | ---------- | ------------------------ | ------------------------- |
| `trasteros.pro`     | IP del VPS | `web:3000`               | Let's Encrypt + Force SSL |
| `api.trasteros.pro` | IP del VPS | `api:3001`               | Let's Encrypt + Force SSL |

### 19.2 Variables del stack (Portainer)

| Variable                 | Valor                                                | Nota                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEXT_PUBLIC_API_URL`    | `https://api.trasteros.pro`                          | **Origen pelado, SIN `/v1`** (el frontend lo añade). ⚠️ Build-time, ver 19.3                                                                                 |
| `NEXT_PUBLIC_SITE_URL`   | `https://trasteros.pro`                              | Canonical/OG/sitemap. ⚠️ Build-time                                                                                                                          |
| `MINIO_PUBLIC_URL` (web) | el mismo que el API                                  | Fotos de las webs optimizadas (`next/image`, AVIF/WebP por tamaño de pantalla). El compose se lo pasa al build del web; vacío = sin optimizar. ⚠️ Build-time |
| `WEB_BASE_URL`           | `https://trasteros.pro`                              | Enlaces en emails                                                                                                                                            |
| `API_BASE_URL`           | `https://api.trasteros.pro`                          | Notificaciones Redsys / URLs absolutas                                                                                                                       |
| `ALLOWED_ORIGINS`        | `https://trasteros.pro`                              | CORS del API                                                                                                                                                 |
| `COOKIE_DOMAIN`          | `.trasteros.pro`                                     | Cookie de refresh                                                                                                                                            |
| `COOKIE_SAMESITE`        | `lax`                                                | Web y API comparten dominio raíz (same-site)                                                                                                                 |
| `COOKIE_SECURE`          | `true`                                               | HTTPS                                                                                                                                                        |
| `MINIO_PUBLIC_URL`       | `https://files.trasteros.pro` (o el que sirva MinIO) | URLs públicas de ficheros                                                                                                                                    |

Tras cambiarlas: **reiniciar api y worker** (las leen en runtime).

> **`MINIO_PUBLIC_URL` es también la URL con la que se firman las subidas y descargas del navegador** (planos, fotos, documentos, PDFs privados). Debe ser **https**, apuntar a la raíz de MinIO (Proxy Host en NPM, p. ej. `files.trasteros.pro` → `minio:9000`, sin ruta extra) y el proxy debe reenviar el `Host` original (NPM lo hace por defecto). Si falta o apunta a otro sitio, el navegador intenta subir a `http://minio:9000/…` y la CSP lo bloquea («violates … connect-src»).

### 19.3 ⚠️ Gotcha 1 — `NEXT_PUBLIC_*` se hornean en el bundle en `next build`

Las `NEXT_PUBLIC_*` son **build-args del Dockerfile del web** (quedan inline en
el JS del cliente). Cambiarlas en Portainer **NO afecta al contenedor en
marcha**: hay que **reconstruir la imagen del web** (redeploy con pull efectivo
— el webhook de deploy ya invalida la capa `COPY`; si no hay commits nuevos,
forzar el rebuild o hacer un commit trivial). **Síntoma** de bundle viejo: la
web carga pero el login «no hace nada» y en el log del API **solo aparecen
`/health`** (las peticiones van al dominio antiguo — verificar en la pestaña
Network del navegador la Request URL real del `POST /v1/auth/login`).

### 19.4 ⚠️ Gotcha 2 — `ERR_SSL_UNRECOGNIZED_NAME_ALERT` en el login

Si el navegador da `net::ERR_SSL_UNRECOGNIZED_NAME_ALERT` al llamar a
`api.<dominio>`: **nginx no tiene vhost 443 para ese hostname** → el
certificado del subdominio `api` **no está emitido/asignado** en NPM (típico:
se creó el Proxy Host pero la pestaña SSL quedó en «None», o la emisión falló
en silencio). Diagnóstico:

```bash
dig +short api.trasteros.pro          # ¿resuelve a la IP del VPS?
curl -I http://api.trasteros.pro/.well-known/acme-challenge/test
#   → 404 con "Server: openresty" = el challenge HTTP-01 SÍ llega a NPM
openssl s_client -connect api.trasteros.pro:443 -servername api.trasteros.pro </dev/null \
  | openssl x509 -noout -subject      # debe decir CN=api.trasteros.pro
```

Arreglo: Proxy Host de `api.<dominio>` → pestaña SSL → **Request a new SSL
Certificate** + Force SSL. Resuelto cuando el `openssl s_client` devuelve el
subject correcto y `curl -I https://api.<dominio>/health` da 200.

### 19.5 Post-cambio (SEO)

- **Google Search Console**: verificar el dominio nuevo + enviar
  `https://trasteros.pro/sitemap.xml` (dispara la indexación de la landing y
  las páginas públicas `/s/<tenant>`).
- **Bing Webmaster Tools**: mismo sitemap.
- **Google Business Profile** de TrasterOS (categoría «Empresa de software»).

---

## 20. Cobro de la suscripción SaaS por SEPA directo (BBVA)

Distinto de §12B/§17 (esos son cobros del TENANT a sus inquilinos). Esto es
**nosotros cobrando la cuota a los tenants**, como alternativa a Stripe sin
su comisión — ver `CLAUDE.md` → sesión de cobro SaaS por SEPA (PRs
#503-#505) para el diseño completo.

1. **Configurar el acreedor** (una sola vez, panel super admin → `Config.
de plataforma → SEPA (BBVA)`, ruta `/admin/platform-sepa`): nombre del
   acreedor, **identificador de acreedor SEPA** (lo asigna el Banco de
   España al dar de alta el CSB de la cuenta), **IBAN de la cuenta BBVA**,
   BIC, y activar. El IBAN se guarda cifrado (AES-256-GCM); es una fila
   **única** para todos los tenants en modo SEPA — cambiar de banco más
   adelante es editar esta misma pantalla, sin tocar nada por tenant.
2. **Pasar un tenant a modo SEPA**: el tenant da de alta su propio mandato
   (IBAN de su empresa) desde `Ajustes → Suscripción` en su panel — nunca
   lo crea el super admin en su nombre. Con el mandato activo, desde la
   ficha del tenant (`/admin/tenants/:id`) el botón «Pasar a SEPA» cambia
   su `billingMode`.
3. **Generar y subir la remesa** (`/admin/platform-sepa/remittances`):
   «Nueva remesa» → previsualiza los tenants elegibles (periodo a ≤5 días
   vista, D+2 mínimo de SEPA CORE) → «Generar remesa» → «XML» descarga el
   fichero pain.008.001.02 → **subirlo a mano a la banca online de
   empresa de BBVA** (no hay API pública de domiciliación entre bancos
   españoles, es el mismo patrón que las remesas SEPA del tenant a sus
   inquilinos).
4. **Confirmar el cobro** cuando el banco liquide (2-5 días hábiles
   típico): botón «Confirmar cobro» en la remesa — extiende el periodo de
   cada tenant (mismo mecanismo que un pago manual) y rota sus mandatos de
   `FRST` a `RCUR`.
5. **Si el banco devuelve un adeudo** (R-transaction, cuenta cerrada/sin
   fondos/etc.): en el detalle de la remesa confirmada, «Marcar como
   devuelto» sobre el item afectado — el tenant vuelve a `past_due` y el
   dunning de plataforma ya existente (`/admin/platform-dunning`) lo
   recoge sin configuración adicional.

Sin variables de entorno nuevas: toda la config vive en BD, gestionada
desde el panel.

---

## 21. Facturas de suscripción y exportación para la asesoría

**Datos obligatorios** (art. 6 del Reglamento de facturación): la app pone número, serie, fechas, desglose e IVA; faltan solo los datos que rellena alguien.

1. **Emisor** — panel admin → Facturación SaaS → «Datos del emisor»: razón social, NIF/CIF (se valida el dígito de control), dirección, código postal y población. Sin ellos no se puede activar la facturación (400 `platform_billing_incomplete`).
2. **Destinatario (cada tenant)** — razón social, NIF y domicilio fiscal: el propio tenant los rellena en Ajustes → Suscripción → «Datos de facturación», o el super admin en la ficha del tenant → Editar. Si al cobrar faltan, la factura se emite igual (el cobro ya está hecho), queda marcada «(incompleta)» y llega una notificación al super admin. La ficha del tenant avisa antes.

**Rectificar una factura de suscripción** — ficha del tenant → Pagos → «Facturas de suscripción» → «Rectificar»:

- **Datos del cliente** (sustitución): emite una rectificativa con los mismos importes y los datos fiscales **actuales** del tenant (complétalos antes); la original queda «Sustituida». Una sola sustitución por factura.
- **Importe** (abono): rectificativa en negativo, parcial o total; si se abona todo, la original queda «Abonada». El reembolso del dinero, si procede, se hace aparte.
- Serie propia (`SAAS-R-<año>-0001`), tipo R4 por defecto (R1 si es un error fundado en derecho), motivo obligatorio; se envía al tenant por email y aparece en su panel y en la exportación de la asesoría con la factura que rectifica. Aún no se copian a Holded.

**Exportación para la asesoría** — panel admin → Facturación SaaS → «Exportación para la asesoría»:

- En «Negocio propio» se indica el identificador (slug) de la empresa con la que la propia SL alquila trasteros. Sus facturas a inquilinos se suman a las de suscripción.
- Se elige año y periodo (año, trimestre o mes). Se ve un resumen (facturas, base, IVA, cobrado) y las facturas sin datos obligatorios.
- Descargas:
  - **Excel**: dos hojas, facturas y cobros.
  - **CSV**: uno por tabla, con `;` y coma decimal.
  - Facturas: una fila por factura y tipo de IVA, con columna «Actividad» (Suscripciones / Negocio propio), tipo, factura rectificada, NIF, cliente, domicilio, base, cuota y totales.
  - Cobros: fecha, factura, cliente, importe, forma de cobro y referencia. Las devoluciones aparecen en negativo.
- El asesor configura el formato una vez en el importador de su programa y lo reutiliza cada periodo.

**Copia en Holded de las facturas de suscripción (opcional)** — panel admin → Facturación SaaS → «Copia en Holded». Viene desactivada; no envía nada hasta que la actives.

1. En Holded, crea una serie de facturas solo para las suscripciones (p. ej. `SUS-`), distinta de la de tu negocio de trasteros, y márcala **«No enviar a Verifactu»**.
2. Pega la API key (`pat_…`), guarda, elige esa serie y activa. La app comprueba la marca contra Holded: una serie que se envía a Verifactu no se puede elegir.
3. Cada factura de suscripción nueva se copia a Holded aprobada y con su cobro. El número legal va en la descripción.
4. Las facturas emitidas antes de activarla se envían con «Enviar pendientes».

## 14. Pendiente (Fase 8D)

- Pipeline CI/CD con GitHub Actions construyendo imágenes a GHCR y desplegando vía SSH.
- Staging dedicado (`develop` branch → `staging.tu-dominio.com`).
- ~~Loki + Grafana para logs agregados.~~ ✅ Implementado — perfil `observability` (ver §13.1).
- Política formal de rotación de secretos cada 90 días.
- Runbook de recuperación ante desastre (RTO/RPO documentados).

## 22. Antes de activar la facturación real (Veri\*Factu en producción)

1. **Negocio propio**: en el panel admin → Facturación SaaS, «Negocio propio» = identificador del tenant de TrasterOS SL (mismo NIF que el emisor). Sin él y con `AEAT_MODE` real, las facturas de suscripción no se emiten (`own_tenant_required`). Recomendado: marcarlo como **exento de facturación**.
2. **Certificados**: cada tenant que emita desde la app sube el suyo en Ajustes → Facturación → Veri\*Factu (incluido el negocio propio). Sin certificado, emitir en modo real da `aeat_certificate_required`.
3. **Modo de emisión**: cada tenant elige app o Holded en Ajustes → Facturación (bloqueado durante el año natural si ya emitió).
4. **Stripe**: configurar según §12C (el TaxRate del IVA, con precios «+IVA», lo crea la app sola; el webhook debe llevar `charge.dispute.closed` además de `charge.refunded` y `charge.dispute.created`).
5. **Variables**: `TENANT_CARD_PAYMENTS_ENABLED` (por defecto `false`, déjalo así mientras no haya Stripe Connect) y `RETENTION_SEPA_PRENOTICE_DAYS` (430 por defecto).
6. Las facturas emitidas antes de la cadena nueva (2026-10-05) llevan la huella antigua: revisarlo con la asesoría antes del primer envío real.

## 23. Tras desplegar las novedades de octubre de 2026 (#617–#656)

1. **Migraciones**: el redespliegue aplica las de `20261007100000` a `20261014100000` (todas aditivas). El bootstrap crea el plan **Administrador** y el extra **Viviendas**.
2. **Panel admin → Planes**: revisar el precio del plan Administrador (349 €/mes, 3.490 €/año) si en la instancia viva se editan los precios a mano.
3. **Panel admin → Web de TrasterOS**: poner el **email que recibe el formulario de contacto** (sin él no se muestra), revisar el pie (enlaces, teléfono, dirección, redes), subir el logo si se quiere otro y decidir si se muestra la oferta fundador (desactivada por defecto).
4. **Tareas programadas**: la tabla de Sistema y colas se llena cuando arrancan el API y el worker con esta versión.
5. **Almacenamiento por tenant**: se mide de madrugada; para verlo antes, «Medir ahora» en Uso por tenant.
6. **Coste de la IA**: opcionalmente `AI_COST_INPUT_PER_MTOK_USD` / `AI_COST_OUTPUT_PER_MTOK_USD` (3 y 15 por defecto) para el coste estimado en Uso por tenant.
7. **Pendiente de la asesoría**: confirmar si las facturas con retención de IRPF salen del modelo 347 y cómo copiar la retención a Holded.
8. **SEO de la web** (Web de TrasterOS → SEO de la web): dar de alta trasteros.pro en **Google Search Console** y **Bing Webmaster Tools** con la «etiqueta HTML», pegar los códigos, guardar y, cuando verifiquen, enviar `https://trasteros.pro/sitemap.xml`. Si se pone el ID de Google Analytics 4, añadirlo a la Política de Cookies (Comunicación → Páginas legales).

## 24. WhatsApp Business de los tenants (extra)

> Migraciones `20261016100000_tenant_web_seo` → `20261022100000_whatsapp_conversation_language` (aditivas). Redesplegar **API, web y worker** (el worker ejecuta el recordatorio de reservas y la limpieza de conversaciones).

1. **Migración** `20261017100000_whatsapp_business` (aditiva). El bootstrap crea el extra **WhatsApp Business** (29 €/mes, editable en `/admin/addons`).
2. **App de Meta**: la misma que recibe el webhook `https://api.trasteros.pro/webhooks/whatsapp` (suscrita al campo `messages`). Hacen falta `WHATSAPP_VERIFY_TOKEN` y **`WHATSAPP_APP_SECRET`** en el API (sin el secreto, en producción el webhook rechaza todo).
3. **Cada tenant** (con el extra activo) pega en Configuración → Comunicación → WhatsApp el ID de su número y un token permanente; al activarlo se comprueba contra Meta. Los mensajes a su número entran en su bandeja (menú Mensajería → WhatsApp) y quien no es inquilino se crea como contacto con origen «whatsapp».
4. **No poner** `WHATSAPP_BUSINESS_MODE=stub` en producción (simula los envíos).
5. **Número en la app de Meta del propio tenant** (hasta tener el alta con coexistencia): en Configuración → WhatsApp → «Si usas tu propia app de Meta» se le muestran la URL del webhook y un **token de verificación propio**, y pega la **clave secreta de su app**. En su app configura el webhook de WhatsApp con esos datos y lo suscribe a `messages`; los avisos firmados con su secreto se aceptan solo para sus números. Sin la clave secreta, sus avisos se rechazan. **Limitación conocida**: el número conectado así deja de funcionar en la app de WhatsApp del móvil.
6. **Asistente de IA** (migración `20261018100000_whatsapp_assistant`): en el panel admin → Comunicación → **IA de WhatsApp** elegir proveedor, modelo y clave, el límite de respuestas al mes por tenant (300 por defecto) y activarla; «Probar» hace una llamada real. Es una IA distinta de la del asistente del panel (`ANTHROPIC_API_KEY`). En la ficha de cada tenant se elige «IA de TrasterOS» o «su propia clave» y, si hace falta, otro límite. Si el proveedor está fuera de la UE (p. ej. MiniMax), recogerlo en la política de privacidad y en el contrato de encargo con los tenants.
7. **Reservas y recordatorios** (migración `20261019100000_whatsapp_bookings`): el asistente prepara reservas (desactivable por tenant). Para recordar por WhatsApp las reservas sin terminar pasadas 24 h, cada tenant crea en su WhatsApp Manager una plantilla con {{1}} = nombre y {{2}} = enlace, espera a que Meta la apruebe y pone su nombre en Configuración → WhatsApp. El recordatorio corre en el **worker** cada hora.
8. **Privacidad y revisión de Meta** (migración `20261020100000_whatsapp_privacy_url`): en la app de Meta (Configuración básica) poner como **URL de la política de privacidad** `https://trasteros.pro/privacidad` y como **URL de instrucciones de eliminación de datos** `https://trasteros.pro/eliminar-datos`. Los textos por defecto ya llevan el apartado de WhatsApp e IA y las instrucciones de borrado; **si la política de privacidad ya se había guardado en `/admin/legal`, la versión guardada manda**: añadir a mano el apartado «WhatsApp y asistente automático» (o copiarlo del texto por defecto). La primera respuesta del asistente en cada conversación avisa de que es automática y, si el tenant pone su política en Configuración → WhatsApp, la enlaza. Las conversaciones se borran tras `RETENTION_WHATSAPP_DAYS` (365) sin movimiento.
9. **Archivos y plantillas** (migraciones `20261021100000_whatsapp_media` y `20261022100000_whatsapp_conversation_language`): las fotos, audios, vídeos y documentos que envían los contactos se descargan de Meta con el token del tenant y se guardan en el bucket privado `uploads` (`<tenant>/whatsapp/<conversación>/…`); se borran al anonimizar y con la limpieza por antigüedad. Para elegir las plantillas aprobadas de una lista, cada tenant pone el **ID de su cuenta de WhatsApp Business** en Configuración → WhatsApp. Probarlo con el número de prueba de Meta (foto, audio y PDF en ambos sentidos).

## 25. Tras desplegar cobro con tarjeta, cupones y landings (#674–#691)

> Migraciones `20261023100000_whatsapp_own_app` → `20261026140000_promo_landing_tracking` (aditivas). Redesplegar **API, web y worker**.

1. **Stripe Connect** (si el tenant va a cobrar por su Stripe): activar Connect en la cuenta de Stripe de la plataforma y crear el endpoint **«Connect»** `https://api.trasteros.pro/webhooks/stripe-connect` con sus eventos (§12C/§12D); poner su secreto en **`STRIPE_CONNECT_WEBHOOK_SECRET`**. `TENANT_CARD_PAYMENTS_ENABLED` sigue en `false`. **No** poner `STRIPE_CONNECT_MODE=stub`.
2. **Comisión de la plataforma**: panel admin → Facturación → «Cobros de los tenants» (2 % por defecto).
3. **Redsys con pago por referencia** (§12E): el banco del tenant tiene que tener activado el pago por referencia (COF) en su TPV; el tenant marca la casilla en Configuración → Cobros. **No** poner `REDSYS_MODE=stub`.
4. **Cupones y landings**: sin configuración de plataforma. Las landings solo se ven con Web Premium; con dominio propio la dirección es `/promo/<nombre>`. Probar una landing con un enlace corto de un flyer y una reserva con cupón hasta el pago.

## 26. Límites de peticiones de las webs públicas (INTERNAL_API_TOKEN)

Las páginas públicas (webs de los tenants, reserva, firma, landings) se generan en el servidor del web, que pide los datos al API. Sin configurar nada, todas esas peticiones llegan al API desde la misma IP y comparten un único límite (30-120/min según el endpoint): con tráfico, la reserva muestra «no disponible» y alguna web da 404.

1. Generar un secreto: `openssl rand -hex 32`.
2. En Portainer → stack → Environment, añadir **`INTERNAL_API_TOKEN`** con ese valor (lo usan el API y el web; el compose ya pasa `INTERNAL_API_URL=http://api:3001` al web).
3. Redesplegar. Comprobar que la web de un tenant y `/book/<slug>` cargan.

Sin la variable todo funciona como antes (URL pública, con límite compartido). Con `docker-compose.prod.yml`, ponerla en `apps/api/.env.production` y en el `.env` del compose.

## 27. Tras desplegar la revisión de la web pública (#705–#712)

- **Migración** `20261028100000_tenant_web_legal` (la aplica el api al arrancar).
- El web se construye con **`MINIO_PUBLIC_URL`** como argumento de build (fotos optimizadas por `/_next/image`, solo de ese dominio). La variable ya existe en Portainer; basta con redesplegar el web con pull efectivo. Si las fotos de la web salen rotas, el build no la recibió.
- Comprobar: pie de la web de un tenant con «Aviso legal · Privacidad · Cookies»; con GA4, el aviso de cookies y que Google no carga hasta aceptar; Configuración → Textos legales avisa si faltan NIF o domicilio (Suscripción → Datos de facturación).
- `/l/en` en una plantilla propia, una ficha de local con el aspecto de su plantilla, `/trasteros-en-<ciudad>` en un tenant con varios locales y `/sitemap.xml` con las versiones en inglés y las landings indexables.

## 28. Tras desplegar las mejoras del panel super admin (#718–#725)

- **Migraciones** `20261029100000_impersonation_read_only`, `20261029120000_platform_chat_alerts` y `20261029140000_admin_approval_requests` (las aplica el api al arrancar). Redesplegar **api y web** con pull efectivo.
- Comprobar con un super admin de rol `support`: los botones de cobros y configuración global aparecen desactivados y en la ficha de un tenant sale «Pedir aprobación»; la solicitud aparece en «Hoy» del super admin con Aprobar / Rechazar.
- Impersonación: abrir un tenant → ⋮ → Impersonar (solo lectura marcado) → entra en el panel del tenant con el banner; «Salir de la sesión de soporte» vuelve a la pantalla de fin.
- **Avisos por chat (opcional)**: panel admin → Comunicación → Alertas → «Avisos por Telegram y Slack». Telegram: crear un bot con @BotFather, añadirlo al grupo o canal y pegar su token y el id del chat. Slack: crear un webhook entrante y pegar su URL. «Enviar prueba» y activar el aviso diario y/o el resumen semanal. No necesita variables de entorno.

## 29. Tras desplegar la revisión de pagos y suscripciones (#727–#732)

- **Migración** `20261030100000_platform_sepa_retry_bounced` (la aplica el api al arrancar). Redesplegar **api y web** con pull efectivo.
- **Pruebas vencidas**: al día siguiente del despliegue, el cron `tenant-lifecycle.daily` (08:00) pasa al plan Free todas las pruebas ya vencidas que no pagan (antes nadie lo hacía). Si alguna debe seguir probando, ampliarle la prueba **antes** desde su ficha. Con «Recordatorios de prueba» activados en Alertas, sus propietarios reciben el correo «Tu prueba de TrasterOS ha terminado».
- **Suscripciones de Stripe ya canceladas**: las que quedaron `cancelled` antes de este cambio no se tocan solas (el arreglo actúa al llegar el aviso). Revisar en Tenants las de estado de suscripción «Cancelada» y pasarlas a Free con «Cambiar plan».
- **Comprobación**: con Stripe live, cambiar de plan desde Ajustes → Suscripción y, tras unos segundos, confirmar en la ficha del tenant que el plan sigue siendo el nuevo.

## 30. Tras desplegar el análisis completo de la aplicación (#735–#744)

- **Migraciones** `20261031100000_auto_end_contracts` y `20261031120000_suspension_holds` (las aplica el api al arrancar). Redesplegar **api, worker y web** con pull efectivo (el worker gana el cron de los descuentos de retención y dos crons nuevos: `contracts.auto-end` 05:30 y `waitlist.notice-expiry` cada hora).
- **Bajas que ya pasaron su fecha**: a la mañana siguiente del despliegue, `contracts.auto-end` finaliza todos los contratos en baja con la fecha de fin ya pasada (y los que se pidieron desde el panel sin fecha no se tocan: no tenían fecha). Si algún tenant prefiere cerrar las bajas a mano, que lo desactive antes en Configuración → Plantilla de contrato → «Bajas».
- **Descuentos de retención caducados**: el cron `retention.discount-expiry` empieza a correr en el worker y retira de golpe los descuentos de oferta de retención que ya vencieron; la siguiente factura recurrente sale al precio sin descuento.
- **Tenants suspendidos**: desde el despliegue su equipo queda en solo lectura y su web deja de aceptar reservas. Revisar en Tenants los que estén «Suspendido» por si alguno no debería estarlo.
- **Ficheros**: el primer `data-retention.cleanup` (04:00) borra de MinIO los informes con el enlace caducado y las exportaciones de datos de más de 2 días.
- **Tenant suspendido (#743–#744)**: cron nuevo `suspension-holds.release` (cada hora, worker) que cobra lo retenido y manda los correos en espera al reactivarse. Los avisos al propietario (días 0, 7 y 14) salen con el cron `tenant-lifecycle.daily` aunque los correos de ciclo de vida estén apagados. **Un tenant suspendido desde hace 15 días o más deja de tener web pública nada más desplegar**: reactivar antes los que no deban estarlo. Su fecha de suspensión es `tenants.canceled_at` (o la última actualización si está vacía).

## 31. Tras desplegar las mejoras del panel admin (#745–#752)

- **Migraciones** (las aplica el api al arrancar): `web_header_branded`, `feature_override_expiry`, `feature_interest` (con RLS), `chat_commercial_alerts`, `activation_nudges`. Redesplegar **api y web** con pull efectivo.
- **Tareas nuevas en el API** (ligeras, una réplica por día o por hora): `feature-overrides.expiry` (07:45, quita cortesías y pruebas caducadas y avisa) y `chat-alerts.commercial` (cada hora, solo si se activa en Alertas).
- **Ayuda para arrancar**: viene **activada** dentro de los correos de ciclo de vida. Si los correos de ciclo de vida están encendidos, la primera mañana los tenants en prueba sin locales, inquilinos o facturas recibirán un correo (uno por tenant). Desactivarla en Alertas si no se quiere.
- **Avisos comerciales por chat**: apagados por defecto; se activan en Alertas → Telegram y Slack (empiezan desde ese momento).
- **Interés**: las señales empiezan a contar al desplegar el web (las pantallas «no está en tu plan» las envían).

## 32. Tras desplegar las mejoras del panel del tenant (#754–#759)

- **Migraciones** (las aplica el api al arrancar): `payment_plans` y `customer_interest_events` (las dos con RLS). Redesplegar **api, worker y web** con pull efectivo.
- **Tarea nueva en el API**: `payment-plans.daily` (07:00, una réplica por día) cierra los planes de pago cumplidos y marca como rotos los que llevan una cuota vencida más de los días de gracia.
- **Señales del portal**: empiezan a contar al desplegar el web (cuando el inquilino abre el seguro, otro trastero o el pase nocturno sin contratar).
- Nada se envía solo: los presupuestos y las propuestas salen cuando el equipo pulsa «Enviar».

## 33. Tras desplegar las mejoras del portal del inquilino (#761–#766)

- **Migraciones** (las aplica el api al arrancar): `customer_offers` (con RLS) y `customer_portal_last_seen`. Redesplegar **api y web** con pull efectivo.
- **Columna «Portal»** en Inquilinos: empieza vacía y se va llenando a medida que los inquilinos entran. Conviene esperar unas semanas antes de enviar el acceso en bloque a los que «nunca han entrado».
- **Ofertas**: solo las propuestas enviadas desde Oportunidades a partir de este despliegue aparecen en el portal; «Me interesa» avisa al equipo y no contrata nada.

## 34. Extra «SEO local»: IA y Search Console

1. **IA en producción.** El compose de Portainer no pasaba `AI_PROVIDER` ni `ANTHROPIC_API_KEY` a los contenedores: hasta ahora la IA (asistente del panel, sugerencias y textos de las páginas de zona) funcionaba en modo demo. Pon en las variables del stack `AI_PROVIDER=anthropic` y `ANTHROPIC_API_KEY=…` (opcional `AI_MODEL`) y redespliega api y worker.
2. **Cuenta de servicio de Search Console.**
   - En Google Cloud Console crea un proyecto (o usa uno), activa **Google Search Console API** y crea una **cuenta de servicio** sin roles.
   - En la cuenta de servicio → Claves → Añadir clave → JSON. Descarga el fichero.
   - Pega el JSON completo (en una línea) en la variable `GSC_SERVICE_ACCOUNT_JSON` del stack y redespliega api y worker.
   - Cada tenant añade el `client_email` de la cuenta como usuario «Restringido» de su propiedad en Search Console y la conecta en **Análisis → Posiciones en Google**. El worker descarga los datos cada día (cron `search-console.daily`).
3. Revisa el precio del extra «SEO local» (12 €/mes) en `/admin/addons` y, si lo vendes también por Stripe, crea su Price.
4. Quien tenía páginas de zona publicadas conserva el extra como cortesía (migración `20261106100000_local_seo_courtesy`); quítasela desde la ficha del tenant si procede.

## 35. Analítica de la web del tenant y Google Analytics 4

1. **Analítica propia** (migración `20261108100000_web_events`): no necesita nada. Las webs de los tenants empiezan a medir visitas y clics de contacto al desplegar el web; se ven en **Marketing → Visitas de la web**. Se guardan `RETENTION_WEB_EVENTS_DAYS` días (480 por defecto).
2. **Google Analytics 4** (migración `20261108120000_ga4`, dentro de Web Premium): usa la **misma cuenta de servicio** que Search Console (`GSC_SERVICE_ACCOUNT_JSON`).
   - En el mismo proyecto de Google Cloud activa **Google Analytics Data API**.
   - Cada tenant añade el `client_email` de la cuenta como **Lector** en Google Analytics → Administrar → Gestión del acceso a la propiedad y pega el ID de la propiedad (el número, no el «G-…») en **Marketing → Visitas de la web**. El worker descarga los datos cada día (cron `ga4.daily`).
3. **Rendimiento de los anuncios** (migración `20261108140000_ad_metrics_daily`): nada que configurar. La siguiente sincronización de cada canal de Google Ads o Meta Ads (el cron trae los 3 últimos días; «Sincronizar gasto» en el canal, los 7 últimos) empieza a guardar impresiones, clics y conversiones.
4. **Resumen de marketing** (migración `20261108160000_marketing_monthly_report`): nada que configurar. El día 4 de cada mes a las 09:00 el worker (cron `marketing-summary.monthly`) envía «Tu marketing en <mes>» a los propietarios de cada tenant activo o en prueba con el correo activado (por defecto sí) y actividad ese mes; se apaga en **Marketing → Resumen**.
5. **Instagram y Facebook orgánico** (migración `20261108180000_social_insights`, Web Premium): nada que configurar en la plataforma. Cada tenant pega en **Marketing → Redes sociales** un token de un usuario del sistema de su Business Manager con `pages_show_list`, `pages_read_engagement`, `read_insights`, `instagram_basic` e `instagram_manage_insights`. El worker descarga cada día a las 07:15 (cron `social.daily`). `SOCIAL_MODE=stub` simula Meta en desarrollo.

## 36. Variables que el compose de Portainer no pasaba (y avisos push)

Hasta esta versión, `docker-compose.portainer.yml` no pasaba al API ni al worker varias variables: aunque estuvieran en las variables del stack de Portainer, **no llegaban a los contenedores**. Ahora sí. Revisa en Portainer → Stacks → storageos → Environment variables:

| Variable                                                 | Qué hace                                                                                                                                                                                                                                                                         | Valor                                                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_BASE_URL`                                           | URL pública del API. Sin ella, el API usaba `http://localhost:3001` en la **notificación de Redsys** (el banco no podía avisar de los pagos), en la **baja en un clic** de los correos comerciales y en las direcciones de webhook que se enseñan al tenant (WhatsApp, cámaras). | `https://api.trasteros.pro`                                                                                                                              |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Avisos push del inquilino, del equipo y del super admin. Sin claves, desactivados.                                                                                                                                                                                               | Generar una vez con `npx web-push generate-vapid-keys`; `VAPID_SUBJECT=mailto:<tu email>`. **No cambiarlas después**: invalidan todas las suscripciones. |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_FROM_PHONE_ID`        | Número de WhatsApp de la plataforma (Meta Cloud API) con `WHATSAPP_PROVIDER=meta_waba`.                                                                                                                                                                                          | Los de Meta                                                                                                                                              |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`           | Verificación y firma del webhook `/webhooks/whatsapp` (también para los tenants con WhatsApp Business en la app de la plataforma). Sin el secreto, la firma no se comprueba.                                                                                                     | Los de la app de Meta                                                                                                                                    |
| `EMAIL_INBOUND_SECRET`                                   | Respuestas por correo que entran al chat del inquilino.                                                                                                                                                                                                                          | Un secreto largo, el mismo que en el reenvío del proveedor                                                                                               |
| `TRUST_PROXY_HOPS`                                       | Proxies delante del API (por defecto 1, Nginx Proxy Manager).                                                                                                                                                                                                                    | `1`                                                                                                                                                      |

Tras cambiarlas, «Update the stack» con _Re-pull image_ desactivado basta (son variables, no código).

**Comprobar**: en el panel de un tenant, Configuración → WhatsApp → «Si usas tu propia app de Meta» debe mostrar `https://api.trasteros.pro/webhooks/whatsapp`, no `localhost`. Y en Configuración → Perfil → Avisos (equipo) o Notificaciones (super admin), «Avisos en este dispositivo» debe ofrecer «Activar» en lugar de «aún no están disponibles».

## 37. Logo subido y marca del tenant en las apps (2026-10-22, #801–#806)

Al redesplegar api y web:

- **Migraciones**: `tenant_logo_upload` (`tenants.portal_logo_key`) y `branded_panel_feature` (añade la función `branded_panel` a los planes Pro y Administrador ya existentes).
- **Comprobar**: Configuración → Marca y SEO permite subir el logo (PNG/JPG); con un tenant Pro, el menú del panel muestra su logo y «con TrasterOS» abajo; en `/portal/app/<slug>/icon/192` sale el logo sobre blanco (sin logo subido, las iniciales).
- Menús: el panel del tenant y el del admin cambian de agrupación (solo web); las direcciones de las páginas no cambian.

## 38. Mensajería admin↔tenant y tenant↔inquilino (2026-10-23, #808–#813)

Al redesplegar api, worker y web:

- **Migraciones**: `customer_message_reads` (leído por usuario en la bandeja «Mensajes»; lo ya leído queda leído para todos), `tenant_platform_messages` (mensajes de TrasterOS en el panel del tenant) y `message_attachments` (adjuntos en tickets y chat).
- **Comprobar**: responder un ticket desde el admin → el tenant ve el aviso y recibe el correo; escribir desde el portal → el equipo recibe el correo y aparece en **Operativa → Mensajes**; enviar un correo directo a un tenant desde el admin → aparece en su Soporte → «Mensajes de TrasterOS» con un ticket para responder; adjuntar una imagen en el chat.
- Los avisos al móvil siguen necesitando las claves VAPID (§36); sin ellas, el correo es lo que asegura que el mensaje llegue.

## 39. Adeudos SEPA conformes al contrato del banco (2026-10-23, #815–#818)

Revisión frente al contrato de adeudos directos SEPA CORE (BBVA). Migraciones (se aplican solas al desplegar el api): `20261110100000_sepa_mandate_signature`, `20261110120000_platform_sepa_mandate_signature`, `20261110140000_sepa_mandate_last_collected`.

- **Mandatos que ya existen**: quedan como «firmados fuera» (`external`) y siguen entrando en las remesas. Ten a mano el papel o la prueba de la firma de cada uno: el banco puede pedirla si un deudor reclama (hasta 13 meses).
- **Tras desplegar, rellena el domicilio del acreedor** en Configuración → Cobros (tenants) y en Admin → SEPA de la plataforma (y revisa el preaviso: 5 días en la plataforma). Sin domicilio no se puede pedir la firma de un mandato nuevo.
- **Mandatos nuevos**: el inquilino los firma por un enlace (le llega por correo) y el tenant firma el suyo en Suscripción. Hasta que firman no entran en la remesa.
- **Fecha de cobro**: tiene que respetar el preaviso, ser día hábil TARGET2 y estar a menos de un año; si no, la remesa da 400 con la primera fecha válida.
- **Caducidad**: un mandato sin cobros en 36 meses pasa a «caducado» y sale de la remesa (hay que firmar otro). Los que ya eran recurrentes cuentan desde su alta en la app.
- **Antes de la primera remesa real**: sube el fichero al validador de ficheros de BBVA net cash para confirmar que lo acepta.
- **Revisión del mandato** (migración `20261110160000_sepa_mandate_review`): el identificador del acreedor se comprueba con sus dígitos de control. **Si el que tienes guardado no cuadra, la remesa da 400 `invalid_creditor_id`**: corrígelo en Configuración → Cobros / Admin → SEPA de la plataforma (con un identificador incorrecto el cambio no se bloquea). Una vez hay mandatos firmados, el identificador ya no se puede cambiar. Cada mandato conserva el preaviso que firmó: bajar el ajuste solo afecta a los mandatos nuevos. En la plataforma, una remesa sin confirmar se puede cancelar y reenviar sus preavisos.
- **En el validador de BBVA, comprueba además**: que acepta `pain.008.001.02` (el fichero valida contra el XSD oficial de ISO 20022), la hora de corte para la fecha de cobro (con preaviso de 1 día, deja al menos 2 días hábiles) y que el presentador (`InitgPty/Id` = identificador del acreedor) coincide con el del contrato.

## 40. Revisión de facturación (2026-10-23)

Migración `20261111100000_invoice_numbering_year` (se aplica sola al desplegar el api).

- **Numeración por año**: las series «por año» (`FA/2026/…`) vuelven a `00001` con la primera factura de 2027. La migración guarda en cada serie el año de su última factura, así que este año no cambia nada. Las series sin año (`FA/00001`) siguen seguidas.
- **Vencimiento**: el pago de varios meses (primer pago de 3/6/12 meses o prepago semestral/anual) vence a los 15 días del inicio del periodo (antes, al final: un anual no entraba en impagos en un año). El mensual no cambia.
- **Primera factura**: si no se puede emitir (un NIF que la AEAT no admite, falta de certificado…), el equipo recibe la notificación «No se pudo emitir la primera factura» con el motivo.
- **Reserva online con envío real a la AEAT** (`AEAT_MODE` distinto de `stub`): el DNI/NIE tiene que ser válido (400 `invalid_tax_id`).

## 41. Sesión del panel en el móvil (2026-10-24)

- La sesión ya no se cierra en el móvil cuando iOS congela la app a mitad de una renovación, ni manda al login sin conexión (muestra «Sin conexión» y entra sola al volver la red).
- **App instalada (pantalla de inicio)**: la sesión del panel dura 90 días y se renueva al usarla (en el navegador, 7). Variable nueva opcional `JWT_REFRESH_APP_TTL_SECONDS` (por defecto `7776000`), ya en el compose de Portainer. Migración `20261111120000_session_installed_app` (se aplica sola). Las sesiones abiertas antes de desplegar siguen con 7 días: hay que volver a iniciar sesión una vez desde la app para que pase a 90.
- **Bloqueo de la app (PR 3)**: tras 15 min sin uso la app instalada pide Face ID / huella o un PIN (lo configura cada usuario en Perfil → App del móvil). Migración `20261111140000_staff_app_lock` (se aplica sola). Face ID / huella usa llaves de acceso ligadas al dominio de `WEB_BASE_URL`: si el panel cambia de dominio, cada usuario tendrá que volver a activarlo. Necesita https (en producción ya lo es).

## 42. TPV Redsys de la plataforma (cobro de la suscripción)

- Panel admin → **Cobros → TPV Redsys**: código de comercio (FUC), terminal, entorno y clave SHA-256 del TPV virtual de TrasterOS (los mismos datos con cualquier banco que use Redsys). Bizum solo si el banco lo tiene activo en el TPV.
- En el TPV, la notificación online debe ser «HTTP» síncrona. La dirección de aviso (`<API_BASE_URL>/webhooks/redsys/platform`) la manda la aplicación en cada pago; `API_BASE_URL` tiene que ser la pública (`https://api.trasteros.pro`).
- Los tenants que pagan a mano ven «Pagar con tarjeta» (y «Pagar con Bizum») en Ajustes → Suscripción; cada pago cubre un mes del plan. Migración `20261111160000_platform_redsys` (se aplica sola). Para probar: entorno de pruebas con el comercio público de Redsys (`999008881`, terminal `1`, clave `sq7HjrUOBfKmC576ILgskD5srU870gJ7`) y la tarjeta de pruebas `4548810000000003`.
- **Cobro automático (PR 2)**: con «Pago por referencia» marcado en el TPV de la plataforma (el banco tiene que haber habilitado el pago por referencia / COF), el tenant puede «Guardar la tarjeta y cobrar automáticamente cada mes»: su suscripción pasa al modo de cobro «Tarjeta (Redsys)» y el cron `platform-redsys.auto-charge` (06:00, antes del control de impagos) la cobra el día que vence. Si el banco la rechaza se reintenta a los 2 días, hasta 3 veces por periodo; al tercero llega un aviso al super admin y el tenant queda con el pago pendiente. Migración `20261111180000_platform_redsys_card_on_file` (se aplica sola).

## 43. Revisión del CRM (2026-10-24)

- Migración `20261112100000_crm_review` (se aplica sola): recompensa de referidos guardada en el referido y aplicada como descuento en la siguiente factura del que recomienda (`referrals.reward_*`), y `reviews.published_on_web` (las respondidas con NPS ≥ 9 y comentario quedan publicadas, para no vaciar la web de nadie).
- Tras desplegar, revisar en **Valoraciones** qué testimonios se muestran en la web: a partir de ahora solo salen los marcados «En la web».
- Las recompensas de referidos ya concedidas como código `REF-…` siguen valiendo como antes.

## 44. Funcionalidades del CRM (2026-10-25)

- Migración `20261112120000_crm_features` (se aplica sola): seguimientos y actividad de contactos, reparto y plazo de respuesta por tenant, enlaces y clics de campañas, plantillas de campaña, reseña en Google pedida y win-back en dos pasos.
- Los enlaces de las campañas pasan por `API_BASE_URL` (`/v1/public/campaign-click/…`): tiene que ser la URL pública del API.
- El aviso de contactos sin atender corre cada hora en el API; el reparto automático está apagado hasta que el tenant lo active en Leads → Atención.

## 45. Inventario (2026-10-25)

- Migración `20261113100000_inventory_features` (se aplica sola): movimientos y stock mínimo de productos, documentos de los locales y fecha prevista de mantenimiento.
- Cron nuevo `facility-documents.expiry` (07:30, en el worker): avisa de los documentos de un local que caducan en 30 días.
- Tras desplegar la PR de arreglos, las ventas en el mostrador piden la forma de pago: por defecto efectivo, con el cobro en su factura.

## 46. Revisión de la Operativa (2026-10-25)

- Sin migración. El cron `contracts.auto-end` (05:30, worker) ahora también trata los contratos activos que ya pasaron su fecha de fin: los que tienen renovación automática se prorrogan y los demás pasan a baja. La primera ejecución tras desplegar puede mover de golpe los contratos que llevaban tiempo vencidos: revisa «Contratos» al día siguiente.

## 47. Funcionalidades de la Operativa (2026-10-25)

- Migración `20261114100000_operations_features` (se aplica sola al arrancar). Redesplegar api, worker y web: el worker escucha ahora los eventos de contrato para las tareas automáticas.
- Las tareas automáticas están apagadas en todos los tenants hasta que se activen en Tareas → «Tareas automáticas».
- Una reserva con señal emite su factura al confirmarla: hace falta una serie de facturación por defecto (si no, se puede emitir después desde Reservas → «Facturar la señal»).

## 48. «Hoy» y Resumen (2026-10-26)

- Migración `20261115100000_today_daily_summary` (se aplica sola): `tenants.daily_summary_last_date`.
- Cron nuevo `today.daily-summary` (cada hora en el minuto 5, en el API): a las 8:00 en la zona horaria de cada negocio envía el resumen del día a los usuarios que lo activen en Ajustes → Perfil → Avisos (apagado por defecto). Usa la cola `email`, así que lo entrega el worker.

## 49. Configuración (2026-10-28)

- Migración `20261116100000_settings_features` (se aplica sola): contacto del negocio y aviso del dominio en `tenants`, cambio de email pendiente en `users`.
- Cron nuevo `custom-domains.dns-check` (cada hora, en el API): cuando el DNS de un dominio propio pendiente ya apunta a la plataforma, llega un aviso al panel del super admin para crear el Proxy Host y activarlo.
- El cron de retención borra además las invitaciones sin aceptar caducadas o revocadas hace más de 90 días.

## 50. Primer pago al entrar a final de mes (2026-10-28)

- Migración `20261117100000_first_payment_next_month` (se aplica sola): `tenants.first_payment_next_month_from_day`, 20 por defecto para todos los tenants.
- Desde el despliegue, un contrato mensual que empiece a partir del día 20 paga en su primera factura los días que quedan del mes más el mes siguiente completo. Cada negocio puede cambiar el día o desactivarlo en Configuración → Facturación → «Primer pago al entrar a final de mes».
- No cambia nada en contratos ya firmados ni en los que pagan varios meses por adelantado.

## 51. Reservas antes de la apertura (2026-10-28)

- Migración `20261118100000_pre_opening_reservations` (se aplica sola): `facilities.pre_opening/opening_date/pre_opening_max_months` y `contracts.pre_opening*`. No cambia nada en locales ni contratos existentes.
- Cron nuevo `contracts.pre-opening` (min. 15 de cada hora, en el **worker**): el día de apertura (en la hora del local) empiezan las reservas; tres días antes avisa a los inquilinos. Redesplegar también el worker.
- Para usarlo: ficha del local → Ajustes → «Próxima apertura».
- **Revisar con la asesoría** el texto de las condiciones de la reserva (arras penitenciales del art. 1454 CC tras los 14 días de desistimiento).
- Revisión y extras: migraciones `20261119100000_pre_opening_review` (`contracts.pre_opening_deadline_notified_at`) y `20261120100000_pre_opening_coupons` (`coupons.pre_opening_only`), se aplican solas. Aviso nuevo al equipo «Apertura de un local» (activado por defecto para propietarios y gestores). Redesplegar api, worker y web.

## 52. Otras formas de pago para el inquilino: transferencia, en el local y domiciliación (2026-10-28)

- Migración `20261121100000_offline_payment_options` (se aplica sola): `tenants.offline_transfer_enabled/offline_cash_enabled/offline_sepa_enabled` (apagadas) y `contracts.offline_payment_method/offline_payment_chosen_at`. No cambia nada hasta que el tenant las active.
- Redesplegar api, worker y web.
- Para usarlo: Configuración → Cobros → «Otras formas de pago para el inquilino». La transferencia exige el IBAN para transferencias; la domiciliación, las remesas SEPA activas con el domicilio del acreedor (y el plan con SEPA).
- Al reservar online (tras firmar) o al pagar una factura desde el área de clientes, el inquilino ve solo las activadas:
  - **Transferencia**: le llega por correo el IBAN, el importe (factura y fianza) y el concepto; la reserva se guarda 24 h más.
  - **En el local**: la reserva se guarda 24 h más.
  - **Domiciliación**: pone su IBAN y firma el mandato; con el mandato firmado la reserva ya no caduca y se cobra en la próxima remesa SEPA.
  - En los tres casos el equipo recibe un aviso (campana y push) y no se le manda el recordatorio de «paga online».
- Al cobrar, «Marcar pagada» en la factura propone la forma que eligió el inquilino y admite efectivo, transferencia, domiciliación SEPA, tarjeta u otro.

## 53. Revisión del área de clientes, arreglos (2026-10-28)

- Migración `20261122100000_portal_review` (se aplica sola): `contracts.end_date_before_ending`. Redesplegar api y web.
- Contratar otro trastero desde el área de clientes ya no firma solo: lleva a la página del contrato (`/sign/<token>`) para leerlo, firmarlo y pagar, igual que la reserva online; mientras tanto el trastero queda reservado (se libera a las 72 h si no firma y paga).
- Las sesiones abiertas del portal no cambian; los tokens nuevos llevan un identificador para poder cerrar cada sesión al salir.

## 54. Mejoras del área de clientes (2026-10-28)

- Migración `20261123100000_portal_improvements` (se aplica sola). Dependencia nueva del API: `jszip` (ZIP de las facturas del año). Redesplegar api, worker y web.
- Sin variables nuevas. El cambio de email del inquilino guarda el enlace en Redis 24 h (`portal:emailchange:<id>`).
- Los ZIP de facturas se guardan en `reports` bajo `<tenant>/exports/` y los borra el cron de limpieza a los 2 días.

## 55. Vencimientos y avisos (2026-10-29)

- Migración `20261124100000_business_reminders` (se aplica sola). Añade la función a los planes Starter, Pro y Administrador de la instancia viva; el bootstrap la mantiene en cada despliegue. Redesplegar api, worker y web.
- Sin variables nuevas. El enlace del calendario usa `API_BASE_URL` (`https://api.trasteros.pro/v1/public/reminders-calendar/<token>`): comprobar que esa URL es pública (el Proxy Host del API ya lo cubre).
- Los avisos salen del API (cron horario, a partir de las 8:00 de cada negocio). El correo al equipo usa el remitente «Avisos al equipo» de Correo saliente; el de los correos de fuera (asesoría), el del negocio.
- Tras desplegar: entrar en un tenant de pago → Operaciones diarias → Vencimientos, añadir una plantilla y comprobar que llega el aviso al día siguiente a las 8:00.

## 56. Revisión de «Negocio» del panel admin, arreglos (2026-10-29)

- Migración `20261125100000_trial_ended_at`: columna `tenants.trial_ended_at` y el disparador `tenants_trial_ended_at` (función `tenants_set_trial_ended_at`). Se aplica sola al arrancar el API. Rellena una fecha aproximada a los tenants que ya no están en prueba (fin de la prueba o alta + 30 días).
- Tras redesplegar cambian algunas cifras del panel admin, a propósito: el MRR deja fuera a los tenants suspendidos, los ingresos son netos de reembolsos, las bajas cuentan suspendidos y anonimizados, y el coste de IA no incluye las claves propias de los tenants.
- El snapshot de MRR del mes en curso se recalcula en la tarea diaria `mrr.daily-snapshot` (03:00): hasta entonces los movimientos de este mes pueden no llevar los extras.
- Sin variables nuevas.

## 57. «Negocio» del panel admin: funcionalidades (2026-10-29)

- Migración `20261126100000_admin_business_features`: tablas globales `platform_business_goals` y `tenant_health_snapshots` (con `REVOKE` al rol de la app) y umbrales de los avisos de negocio en `platform_alert_settings`. Se aplica sola.
- Los avisos de negocio vienen activados con umbrales por defecto (caída del MRR 10 %, churn 5 %, tenant grande desde 100 €/mes, IA 20 $ en 7 días) y solo salen si el resumen semanal (correo o Telegram/Slack) está activado. Se cambian en Métricas → «Avisos de negocio».
- La tendencia de la salud necesita la foto del mes anterior: hasta el mes que viene no hay tendencia.
- El informe mensual en PDF usa Chromium como el resto de PDF del API.

## 58. Condiciones generales de contratación con aceptación obligatoria (2026-10-29)

- Migración `20261127100000_legal_doc_versions` (versiones y aceptaciones, con RLS). Se aplica sola.
- Desde este despliegue, quien firma una reserva online (o paga un contrato ya firmado) tiene que marcar la casilla de las Condiciones Generales de Contratación. El texto por defecto se genera con los datos de cada negocio; conviene que cada tenant lo revise en Configuración → Textos legales.
- En el área de clientes, el primer pago de un contrato que nunca las aceptó (firmado en papel o antes de esto) también pide la casilla; los contratos que ya pagaron alguna factura no.
- Sin variables nuevas.

## 59. Vaciar los datos de prueba de un tenant (2026-10-29)

- Sin migración ni variables nuevas.
- Panel admin → ficha del tenant → «⋮» → «Vaciar los datos de prueba» (solo rol superadmin). Borra inquilinos, contratos, reservas, facturas, cobros, ventas, gastos y todo lo que cuelga de ellos (también sus ficheros en MinIO, salvo las exportaciones) y deja las series en 1. Conserva locales, trasteros (los alquilados vuelven a libres), productos con su stock, contactos, usuarios y configuración.
- Bloqueado si hay facturas aceptadas por la AEAT con `AEAT_MODE=production` o si es el negocio que emite las facturas de la plataforma. Avisa de facturas copiadas en Holded y de cobros por pasarela (devuélvelos antes si alguno fue real).
- Exporta los datos antes desde el propio diálogo. No se puede deshacer.

## 60. Asistente IA: clave desde el panel admin y límite de consultas (2026-10-29)

- **Migración** `20261128100000_ai_limits` (se aplica sola): tabla global `platform_ai_settings` (REVOKE), `ai_usage_events.counts_as_query`, `subscription_addons.grants_ai_queries`, `tenants.ai_monthly_limit` y `tenants.ai_limit_notified`.
- **Clave y modelo**: panel admin → Plataforma → **Asistente IA**. Lo que se guarde ahí manda; si no hay clave en el panel, se siguen usando `AI_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` (y `AI_MODEL`) de Portainer, así que **no hay que tocar nada al desplegar**. Un cambio en el panel llega a todos los procesos en menos de un minuto. «Probar conexión» hace una llamada mínima al modelo.
- **Límite**: 300 consultas al mes por tenant y 50 al día por persona por defecto (editables en esa página). Una consulta es una pregunta; las vueltas para consultar datos no cuentan, y las «Sugerencias de hoy» tampoco. Al 80 % y al 100 % se avisa al equipo del tenant (campana).
- **Extra «IA ampliada»** (`addon-ai-extra`, 15 €/mes, +500 consultas): lo crea el bootstrap. Revisar precio en `/admin/addons`. Para un caso puntual, límite propio en la ficha del tenant (tarjeta «Asistente IA»).

## 61. Revisión del asistente IA y del vaciado de datos de prueba (2026-10-29)

- **Migración** `20261129100000_ai_portal_limit` (se aplica sola): `ai_usage_events.customer_id` y `platform_ai_settings.portal_daily_limit` (20).
- **Vaciar los datos de prueba**: antes de borrar, los accesos de los inquilinos se quitan de los terminales de las puertas (Dahua). Si un terminal no responde, no se borra nada (409 `terminal_revoke_failed`): revisa su conexión y vuelve a intentarlo. Con `AEAT_MODE=production` bloquea cualquier factura enviada a la AEAT (también pendientes o con error) y siempre bloquea las facturas emitidas en Holded.
- **Asistente IA**: tope diario por inquilino en el chatbot del área de clientes (panel admin → Asistente IA, 20 por defecto). Las consultas se reservan antes de llamar al modelo y se devuelven si falla.

## 62. Clave de IA propia del tenant y mejoras del vaciado (2026-10-29)

- **Migración** `20261130100000_ai_own_key` (se aplica sola): `tenants.ai_mode` / `ai_own_api_key_encrypted` / `ai_own_model` y `ai_usage_events.own_key`.
- **Clave propia del tenant** (Configuración → Asistente IA): con ella, al gastar las consultas del mes el asistente sigue respondiendo y esas consultas no cuentan ni cuestan a la plataforma. En la ficha del tenant (panel admin) se puede poner «Siempre su propia clave».
- Al llegar al límite se avisa también **por correo** a los propietarios.
- **Vaciar los datos de prueba**: la vista previa dice cuántos ficheros se borran por tipo y, al terminar, llega un aviso al panel admin y un resumen al email de alertas (Alertas al admin).
- Nada que configurar en Portainer.

## 63. Revisión del apartado Tenants del panel admin (2026-10-29)

- Sin migración ni variables nuevas. Redesplegar api, worker y web.
- Anonimizar un tenant (RGPD) ahora también borra sus secretos (certificado de la AEAT, pasarelas, Holded, claves de API) y los datos de los inquilinos que antes se quedaban; antes de usarlo, exporta sus datos si el cliente los pide.

## 64. Mejoras del apartado Tenants del panel admin (2026-10-29)

- **Migración** `20261201100000_admin_tenants_improvements` (se aplica sola). Sin variables nuevas. Redesplegar api, worker y web.
- Las vistas guardadas de la lista de tenants pasan del navegador al servidor la primera vez que se abre la lista (se suben las de ese navegador).
- «Anonimizar» pide ahora marcar «Ya he exportado sus datos».

## 65. Asistente IA con todo el negocio y chat de la web (2026-10-29)

- **Migración** `20261202100000_web_chat` (se aplica sola). Sin variables nuevas. Redesplegar api, worker y web.
- El chat aparece solo en la web de los tenants con el asistente IA (plan Pro o extra), activado por defecto; el tenant lo apaga en Configuración → Asistente IA.
- Panel admin → Asistente IA → «Chat de la web de los tenants»: modelo (por defecto `claude-haiku-5-5`; si la cuenta de Anthropic no tiene acceso a él, poner otro), 300 respuestas al mes por tenant y 15 preguntas al día por visitante. Sin clave de IA en la plataforma el chat no responde con IA (enseña el contacto del negocio).
- Las respuestas de la web no gastan las consultas del panel. Sus tokens salen en «Uso por tenant» y Finanzas como el resto de la IA.

## 66. Revisión del chat con IA de la web (2026-10-29)

- **Migración** `20261203100000_web_chat_review` (se aplica sola): `web_chat_messages.fallback` y `tenants.web_chat_key_notified`. Sin variables nuevas. Redesplegar api, worker y web.
- La política de privacidad generada de los tenants con el chat añade el apartado «Chat de la web» y Anthropic entre los proveedores. Quien tenga una política propia en Configuración → Textos legales debe añadirlo a mano.
- Las conversaciones anteriores no tienen respuestas de respaldo guardadas (solo las nuevas).

## 67. Chat de la web y WhatsApp: mejoras (2026-10-29)

- **Migración** `20261204100000_web_chat_whatsapp_improvements` (se aplica sola). Sin variables nuevas. Redesplegar api, worker y web.
- **Chat de la web**: reserva y lista de espera desde el chat (activado por defecto; se apaga en Configuración → Asistente IA), paso a una persona (el equipo responde en Marketing → Chat de la web; aviso en la campana y en el móvil), preguntas sugeridas, valoración 👍/👎, «Seguir por WhatsApp», streaming y ayuda proactiva en la página de reserva. La respuesta del equipo llega al visitante si tiene la web abierta o cuando vuelva (no hay aviso por correo).
- **Caché de prompts de Anthropic** en el asistente del panel, el chat de la web y el asistente de WhatsApp: la parte fija se cobra a un 10 % cuando se repite en 5 minutos. No hay que hacer nada.
- **WhatsApp**: horario del asistente (siempre / fuera / dentro del horario del equipo), aviso por intención (reclamación y baja por defecto), resumen al pasar a una persona, «Sugerir respuesta» en la bandeja (gasta una consulta del asistente del panel) y seguimiento a las 24 h con una plantilla aprobada (apagado por defecto; corre en el worker, en el mismo cron que los recordatorios de reserva). La plantilla de seguimiento debe estar aprobada en Meta con `{{1}}` = nombre.

## 68. Fotos de la portada de la web del tenant (2026-10-30)

- **Migración** `20261205100000_web_hero_images` (se aplica sola): `tenants.web_hero_image_key` y `tenants.web_hero_background_key`. Sin variables nuevas. Redesplegar api y web.
- Las fotos se suben al bucket público (`<tenant>/web-hero/…`), como el logo y el favicon. Sin fotos, la portada se ve como antes.

## 69. Landings de promoción: nueva estructura (2026-10-30)

- **Migración** `20261206100000_promo_landing_content` (se aplica sola): `promo_landings.content` (jsonb) y paso a él de los textos de las landings existentes (oferta, ventajas, texto, condiciones —una por línea—, botón y secciones). Las columnas antiguas se conservan pero ya no se usan. Sin variables nuevas. Redesplegar api y web.
- Conviene que cada tenant con landings las revise en Configuración → Web pública → Landings de promoción: el antiguo «texto» pasa al bloque de la promoción y las condiciones a una lista.
- **Dirección corta** (opcional, por landing y solo con dominio propio): `tu-dominio/<nombre>` además de `/promo/<nombre>`. No hace falta tocar NPM: la sirve la misma web.
- Las páginas de las landings ya no se guardan en caché: apagar o caducar una landing se nota al momento (antes seguía visible hasta el siguiente despliegue, porque Next solo cachea las respuestas 200).
- **Enlaces cortos de los carteles**: con dominio propio verificado salen como `tu-dominio/g/<código>` (los QR ya impresos con `trasteros.pro/g/…` siguen funcionando). En Marketing → Canales hay un botón «QR» por canal con descarga en PNG.
- El formulario de la landing crea contactos con origen «Landing de promoción» (5 envíos por minuto e IP). La vista previa usa `MASTER_ENCRYPTION_KEY` y `WEB_BASE_URL` (ya configuradas).

## 70. Cobros del panel admin: revisión (2026-10-30)

- **Sin migración ni variables nuevas.** Redesplegar api, worker y web.
- El escalado de impagos solo actúa sobre tenants activos con un plan de pago: ya no suspende a quien se pasó a Free, a quien está suspendido o de baja a mano (respeta su motivo y fecha de baja) ni a uno en prueba. Los avisos van también a los propietarios con el email verificado; si no hay nadie, aviso al super admin (`platform_dunning.no_recipient`).
- La remesa SEPA de la plataforma no incluye cuentas exentas ni anonimizadas aunque sigan en modo SEPA.
- Cobros pendientes y la ficha del tenant enseñan la deuda real (una cuota por cada periodo vencido) y, con Stripe, los días desde el cobro que falló. Lo que ya va en una remesa SEPA se lista pero no suma como pendiente.
- Un cobro automático de Redsys sin respuesta (hasta 48 h) no pasa la cuota a «pago pendiente».
- La numeración de las facturas de suscripción y la exportación por año van por el año de España (antes, de 00:00 a 01:00 del 1 de enero, en el año anterior).

## 71. Cobros del panel admin: mejoras (2026-10-30)

- **Migración** `20261207100000_admin_billing_features` (se aplica sola). Sin variables nuevas. Redesplegar api, worker y web.
- Los avisos de impago a los tenants dicen cuánto deben (todas las cuotas vencidas) y cómo pagar según su forma de cobro. En Cobros pendientes hay «Registrar pago» en un diálogo, «Enviar recordatorio», filtros y CSV.
- El tenant con la cuota pendiente puede pagar varios meses de una vez con tarjeta o Bizum. **Cambio**: con el cobro automático con tarjeta (Redsys), cada cargo lleva también los extras de pago a mano (como la remesa SEPA) y esos extras dejan de salir en «Hoy» para cobrarlos aparte.
- Página nueva **Cobros → Facturas emitidas** (`/admin/platform-invoices`): buscar, PDF, reenviar, rectificar y totales por mes. Los datos del emisor y la exportación siguen en `/admin/platform-billing` (enlazada desde la página).
- **Remesa SEPA automática** (opcional, en Cuenta SEPA): cada mañana a las 07:30 se prepara con la primera fecha que respeta el preaviso y se envía el preaviso a los tenants. Queda sin confirmar: hay que descargar el fichero, subirlo al banco y confirmarla. Si a los 3 días de la fecha de cobro sigue sin confirmar, aviso al super admin.
- Avisos nuevos al super admin: tenant con la cuota pendiente (uno por impago) y cuenta exenta o anonimizada que sigue en SEPA o con tarjeta guardada (cada 30 días). Al marcar un adeudo como devuelto, el tenant recibe un correo con cómo pagar.
- El calendario de cobros filtra por forma de cobro (pulsando las tarjetas) y enseña los reintentos de los cobros con tarjeta rechazados.

## 72. Catálogo y precios del panel admin: arreglos (2026-11-01)

Sin migración ni variables nuevas.

- **Cambio de comportamiento**: un plan creado desde `/admin/plans` sin funciones marcadas ya no tiene funciones premium (antes recibía todas, también las que solo se venden como extra). Si existe un plan así en producción, revisarlo y marcar sus funciones antes de desplegar.
- **Pago manual con cupón**: el importe que se teclea es el precio de lista; se registra y factura el neto (precio − descuento del cupón).
- Los planes `free` y `starter` no se pueden desactivar y los sembrados (`free`, `starter`, `pro`, `administrador`) no se pueden renombrar.
- La portada de trasteros.pro toma los precios y la anualidad del catálogo (un plan desactivado deja de verse) y la nota de IVA según «Precios con IVA incluido» de Facturación SaaS. Los textos y las funciones de cada tarjeta siguen en `messages/es.json`.

## 73. Catálogo y precios del panel admin: mejoras (2026-11-01)

Migración `20261208100000_admin_catalog_features` (se aplica sola). Sin variables nuevas.

- **Cupones en Stripe**: con Stripe configurado, cada cupón activo se crea también en Stripe y se puede usar al suscribirse o cambiar de plan con tarjeta (campo «Cupón de descuento» en Suscripción). Los cupones que ya existían no están en Stripe: edítalos y guárdalos una vez para crearlos (badge «Solo a mano» → «Stripe ✓»). En Stripe un cupón no se edita: al cambiar lo que descuenta se sustituye por uno nuevo.
- Un plan con tenants no se desactiva (409 `plan_in_use`): pásalos antes a otro. Los planes ocultos no salen en la web ni en el autoservicio.
- Los precios por tramos de un extra se aplican al asignarlo a mano y en el simulador; el cobro por Stripe sigue con el precio mensual.
- El correo de una propuesta de cuota lleva un enlace a Suscripción con el plan, la periodicidad y el cupón ya elegidos. La propuesta se marca aceptada sola al contratar ese plan, cambiar a él o registrar un pago.
- Comisión por tenant y comisiones cobradas por mes en «Comisión por cobros con tarjeta» y en Finanzas.

## 74. Blog del tenant: herramientas de SEO (2026-11-02)

Migración `20261209100000_blog_seo_tools` (se aplica sola). Sin variables nuevas.

- El listado y las entradas del blog, las fichas de local, las páginas de ciudad y zona, los textos legales y las landings de promoción llevan la cabecera y el pie de la portada de su plantilla (antes un marco común con el logo más pequeño). Si la portada no se puede cargar, se usa el marco común.
- Las portadas que ya estaban subidas conservan su nombre aleatorio: para que Google vea un nombre con sentido, vuelve a subirlas con «Nombre del archivo» relleno.

## 75. Comunicación del panel admin: arreglos (2026-11-02)

Migración `20261210100000_admin_comms_review` (se aplica sola). Sin variables nuevas.

- Los correos que el super admin envía a un tenant ya no cuentan en los tiempos de respuesta del soporte ni como «esperando tu respuesta» mientras el tenant no conteste; los que siguen sin respuesta a los 14 días se cierran solos (tarea `support.admin-messages-autoclose`, 05:20, en el API). La migración marca como «abiertos por el admin» los que ya había.
- Si un correo directo no llega a ningún destinatario, no se guarda nada (antes el tenant veía el mensaje y el ticket).
- Los anuncios y correos del admin salen con la cabecera y el pie de TrasterOS y admiten formato sencillo (negrita, listas, títulos y enlaces).
- Casilla «Comunicación comercial» en los anuncios: llevan enlace de baja y no llegan a quien se dio de baja (`users.platform_news_opt_out_at`). Los avisos de servicio no la llevan.
- El correo a los tenants seleccionados ya no llega a los dados de baja.
- El banner tiene fecha de fin, se puede cerrar (salvo el crítico) y se ve en un minuto, no en cinco.
- Revisar en «Novedades» las ya publicadas: la fecha de publicación es ahora la de la primera vez.

## 76. Comunicación del panel admin: mejoras (2026-11-02)

Migración `20261211100000_admin_comms_features` (se aplica sola). Sin variables nuevas.

- **El banner pasa a ser una lista** (`platform_banners`): la migración copia el que hubiera (si tenía texto) y borra la tabla antigua. Revisa en «Banners y avisos» que sigue como querías.
- **Anuncios con historial**: se pueden guardar como borrador, programar (la tarea `admin.announcements-scheduled` del API los envía cada 5 minutos), duplicar y reenviar a quien no los recibió. Los correos de cada anuncio quedan enlazados en «Correos enviados».
- «Correos enviados» guarda también el HTML de los correos (no el de los de acceso a la cuenta), así que se pueden ver y reenviar; los anteriores a esta versión no.
- **Correos automáticos** (bienvenida, fin de la prueba, impago): sus textos se editan en Comunicación → Correos automáticos. Sin cambios, sale el texto de serie (el mismo que antes, sin «responde a este correo»).
- **Encuestas NPS** a los propietarios: Comunicación → Encuestas NPS. El enlace del correo lleva a `/nps/<token>` (sin sesión, no indexable).

## 77. Plataforma del panel admin: arreglos (2026-11-02)

Sin migración. Variable nueva opcional `RETENTION_CONTACT_MESSAGES_DAYS` (730 por defecto): días que se guardan los mensajes del formulario de contacto de trasteros.pro; la IP del visitante se borra a los 90 días.

- Los avisos al super admin (aviso diario, resumen semanal y el correo de prueba de Correo saliente) salen ahora por el servicio común: quedan en «Correos enviados» con el tipo «Alertas y resumen al administrador», respetan las direcciones bloqueadas y llevan la marca de TrasterOS. Si quieres otro remitente para ellos, está en Correo saliente → «Avisos al equipo».
- El aviso diario, el resumen semanal y los correos automáticos a los tenants salen a su hora de España (antes, una o dos horas más tarde).
- Los interruptores de los correos automáticos a los tenants están ahora en Comunicación → Correos automáticos.

## 78. Plataforma del panel admin: mejoras (2026-11-03)

Migración `20261212100000_admin_platform_features` (sin variables nuevas). Tras desplegar:

- **Alertas al admin**: elige la hora del aviso diario (hora de España) y, si quieres, varios emails separados por comas. El aviso diario incluye también el gasto de IA del mes cuando pasa del aviso que pongas en Asistente IA.
- **Asistente IA**: si quieres un límite distinto por plan, rellénalo en «Consultas al mes por plan» (vacío = el general).
- **Páginas legales**: al guardar los términos o la privacidad con «Es un cambio importante», se manda un correo a los propietarios de todos los tenants activos y en prueba y les sale un aviso para aceptarlo en su panel. Úsalo solo para cambios que de verdad lo requieran.
- **Mensajes de la web**: llegan también por Telegram/Slack si están configurados (se puede apagar en Alertas al admin).

## 79. Seguridad y sistema del panel admin: arreglos (2026-11-04)

Migración `20261213100000_admin_security_review`. Variables opcionales con valor por defecto: `RETENTION_SECURITY_EVENTS_DAYS` (90), `RETENTION_ADMIN_SESSIONS_DAYS` (30), `RETENTION_IMPERSONATION_LOGS_DAYS` (730) y `RETENTION_SUPER_ADMIN_AUDIT_DAYS` (730). Tras desplegar:

- **Alertas de fuerza bruta**: salen ahora a los emails de Alertas al admin, a Telegram/Slack y a las notificaciones del panel. `SECURITY_ALERT_EMAIL` solo se usa si Alertas no tiene ningún email.
- **2FA obligatoria**: para activarla, entra en Seguridad, activa tu 2FA y pulsa «Obligar». Quien no la tenga dispone de los días de plazo que elijas; después solo podrá activarla.
- **Tareas programadas**: al arrancar el API y el worker desaparecen de la lista las que ya no existen.
- El primer cron de retención borra las sesiones del panel caducadas hace más de 30 días y las impersonaciones y acciones de más de 2 años.

## 80. Seguridad y sistema del panel admin: mejoras (2026-11-04)

Migración `20261214100000_admin_security_features` (sin variables nuevas). Tras desplegar:

- **Bloqueos**: en el panel de Seguridad se bloquea una IP o un email, 24 horas desde las tablas o el plazo que elijas. Afecta a la entrada del equipo y del panel admin, no al área de clientes.
- **Avisos del sistema**: si el worker deja de latir o una tarea lleva más de una hora atrasada, llega un aviso por los canales de Alertas al admin, como mucho cada 6 horas.
- **Impersonación**: entrar con permiso para hacer cambios manda un correo a los propietarios del tenant. Entrar en solo lectura no avisa.

## 81. Fianza en el local al reservar online (2026-11-04)

Sin migración ni variables nuevas. Para ofrecerlo, activa «Pagar en el local» en Configuración → Cobros. Quien reserva online verá antes de firmar «¿Dónde pagas la fianza?». Con la fianza en el local recibe el acceso al pagar el alquiler y la fianza queda en «Hoy» hasta registrar su cobro, también con «Tarjeta (TPV físico)».

## 82. «Hoy» del panel admin: arreglos (2026-11-04)

Sin migración ni variables nuevas. Tras desplegar, «Pendiente» puede cambiar: ahora es la misma cifra que Cobros pendientes. Los tenants en SEPA o Redsys dejan de salir en «Renovaciones manuales por expirar».

## 83. «Hoy» del panel admin: mejoras (2026-11-04)

Migración `20261215100000_admin_today_features` (sin variables nuevas). Tras desplegar:

- **Avisos al momento:** vienen activados. La primera pasada agrupa en un solo mensaje lo urgente que ya exista. Se apagan en Alertas al admin.
- **Contador de urgentes:** baja, porque lo que tiene días por delante pasa a la pestaña «Esta semana».

## 84. «Hoy» del panel del tenant: arreglos (2026-11-05)

Sin migración ni variables nuevas. Tras desplegar, el número de «asuntos para hoy» bajará: la deuda cuenta una vez por inquilino y ya no cuentan las ofertas de retención ni lo que no vence hoy. «Cobrado este mes» también puede bajar, porque ya no incluye las fianzas y resta las devoluciones.

## 85. «Hoy» del panel del tenant: mejoras (2026-11-05)

Migración `20261216100000_tenant_today_features`, sin variables nuevas. El resumen del día se reserva ahora por persona: quien lo reciba el día del despliegue con la versión anterior puede recibirlo una vez más ese día. El aviso en el móvil del resumen necesita las claves `VAPID_*`.

## 86. Alta de un tenant nuevo: arreglos (2026-11-05)

Migración `20261217100000_tenant_onboarding_review`, sin variables nuevas. **Antes de desplegar, revisar**: desde esta versión la web de un tenant solo se publica con la cuenta activada y un local, y las reservas online exigen además razón social, NIF, domicilio y una forma de cobro. Un tenant que hoy reciba reservas sin esos datos dejará de aceptarlas hasta completarlos (le saldrá «Reserva online aún no disponible» al visitante y el motivo en su Puesta en marcha). El cron nuevo `tenant-lifecycle.unverified` (cada hora, API) manda los recordatorios de activar la cuenta y borra las cuentas sin activar a los 30 días, siempre con el último aviso enviado hace al menos 7: las que ya llevan más de 30 días reciben primero ese aviso.

## 87. Asistente de primer acceso (2026-11-05)

Migración `20261218100000_onboarding_test_customer` (`customers.is_test`), sin variables nuevas. Los tenants ya creados no ven el asistente (solo se ofrece sin locales ni trasteros). El menú corto se aplica a quien aún no tiene un contrato, también a los tenants actuales en esa situación, y se abre con «Ver todo el menú».

## 88. Seguir aprendiendo tras el alta (2026-11-05)

Sin migración ni variables nuevas. Los correos de fin de prueba añaden lo que le falta a cada tenant; si el texto de «La prueba termina pronto» se ha editado en Comunicación → Correos automáticos sin la variable `{limites}`, no saldrá.

## 89. Resumen del panel: arreglos (2026-11-05)

Sin migración ni variables nuevas. Algunas cifras cambian tras desplegar y es lo esperado: «Facturado este mes» deja de restar de más al anular, las altas y bajas siguen el criterio de Analítica y «Nuevos este mes» pasa a contar inquilinos con su primer contrato, no fichas creadas. «Pendiente de cobro» enseña todo lo emitido sin cobrar, con lo vencido aparte.

## 90. Resumen del panel: mejoras (2026-11-05)

Migración `20261219100000_dashboard_layout` (`users.dashboard_layout`), sin variables nuevas.

## 91. Accesos: arreglos (2026-11-05)

Sin migración ni variables nuevas. Tarea nueva `access.sweep` (cada 15 min, en el worker). Lo que se nota tras desplegar:

- El primer repaso **revoca lo que les quede a los ex-inquilinos** (quien tuvo contrato y ya no tiene ninguno): tarjetas, caras y credenciales suspendidas que seguían vivas. Y marca como caducado lo vencido.
- Una credencial limitada a unos locales **ya no abre la cerradura de un trastero** que no tenga en su lista. Las hechas a mano antes que solo tenían locales dejan de abrir esas cerraduras: editarlas y marcar sus trasteros.
- Las credenciales antiguas creadas sin locales siguen abriéndolo todo hasta que se editen.
- Los ajustes de accesos adicionales y pase nocturno están ahora en Configuración → Accesos del inquilino.

## 92. Accesos: mejoras (2026-11-05)

Migración `20261220100000_access_features` (se aplica sola), sin variables nuevas. Tarea nueva `access.device-health` (cada 10 min, en el worker).

- **Corte por impago**: sigue igual por defecto (todo, a los 14 días). Cada negocio lo cambia en Configuración → Accesos del inquilino; vale para las facturas que venzan después.
- **Conexión de los dispositivos**: solo se vigilan los que tienen dirección o mandan latido (`POST /v1/access/heartbeat`). Un teclado que solo llama al entrar alguien no se marca como caído.
- Con la migración, `access_credentials.customer_id` admite nulo (accesos temporales).

## 93. Contratos: arreglos (2026-11-05)

Migración `20261221100000_contract_term_months` (se aplica sola), sin variables nuevas. Lo que se nota tras desplegar:

- **Prórroga automática**: cada prórroga repite el plazo original (`contracts.term_months`). Los contratos que ya se prorrogaron con plazo duplicado conservan su fecha de fin actual; la migración solo fija el plazo de las siguientes. Si alguno salió con una fecha demasiado lejana, se corrige en la ficha → Condiciones.
- **Fianza**: una fianza sin cobrar sale como «Pendiente de cobro» y no se puede liquidar. Liquidarla exige registrar antes el cobro; un contrato cerrado sin justificante (anterior a los justificantes) se sigue pudiendo cerrar.
- **Señal de una reserva**: al cancelar o caducar, una señal sin cobrar se anula y una cobrada deja un abono en borrador con aviso en la campana.
- «Convertir en contrato» abre el asistente de alta con la reserva cargada.

## 94. Contratos: mejoras (2026-11-05)

Migración `20261222100000_contract_features` (se aplica sola), sin variables nuevas ni tareas nuevas: el cron `contracts.auto-end` aplica además los cambios de cuota y traslados programados. Lo que se nota tras desplegar:

- **Lista de espera**: al liberarse un trastero, ahora queda **reservado 48 h** para quien recibe el aviso, que recibe un enlace para reservarlo. Si no responde, pasa al siguiente. Mientras dura no se puede vender a otra persona desde la web.
- **Acceso de contratos con entrada futura**: el PIN se emite al firmar pero abre desde la fecha de inicio. El inquilino lo recibe igual por correo.
- **Correos nuevos al inquilino**, activados por defecto en Configuración → Correo: contrato renovado (también en cada prórroga automática), cambio de cuota y liquidación de la fianza. Los dos últimos solo salen si el equipo marca la casilla de avisar.

## 95. Inquilinos: arreglos (2026-11-05)

Sin migración ni variables nuevas. Lo que se nota tras desplegar:

- **Alcance por local**: quien solo ve unos locales ve los inquilinos con contrato en ellos y los que no tienen contrato; los demás le dan 404 en la lista, la ficha y sus pestañas.
- **Mandatos SEPA sin firmar**: dejan de contar como forma de pago en la lista, el estado de cuenta, Extras, el área de clientes y los correos.
- **Deuda de la lista**: incluye lo emitido ya vencido que el proceso nocturno aún no ha marcado, como Deudores.
- **DNI, NIE y CIF** se validan al crear o editar. Los datos ya guardados no cambian hasta que alguien los edite.
- **Borrar un inquilino**: con reserva o lista de espera se bloquea; con deuda pide confirmación.

## 96. Inquilinos: mejoras (2026-11-05)

Migración `20261223100000_customer_features`, se aplica sola. Sin variables nuevas.

- Las vistas guardadas en el navegador se suben al servidor la primera vez que alguien con permiso abre Inquilinos y pasan a verlas todos.
- **Fusionar inquilinos no se puede deshacer**: solo la tienen quienes pueden borrar inquilinos.
- Una empresa con email de facturación recibe en él facturas, cobros y recordatorios.

## 97. Reservas, lista de espera, cambios y solicitudes: arreglos (2026-11-05)

Sin migración. Variable opcional `RETENTION_WAITLIST_DAYS` (365).

- **Un trastero guardado para otra persona** (reserva online, aviso de la lista de espera, traslado programado, reserva anticipada) ya no se reserva a mano ni se pone a la venta: 409 `unit_held_by_other`. Lo que suelta un trastero mira a todos los dueños (`releaseReservedUnit`).
- **Lista de espera**: el repaso horario avisa también a quien está en cola con un trastero libre. Al desplegar, quien ya esté en esa situación recibirá el aviso en la primera hora y su trastero quedará guardado 48 h.
- **Respuesta a las peticiones**: el inquilino recibe un correo nuevo al atender o rechazar un cambio o una solicitud de trastero. Se apaga en Configuración → Correo. Rechazar exige un motivo.
- **Reservas**: `POST /reservations/expire-due` desaparece (nadie lo usaba; lo hace el cron). Una señal necesita inquilino y `validUntil` tiene que ser futura.
- **RGPD**: anonimizar a un inquilino lo saca de la cola y suelta su trastero guardado. Los contactos de la cola sin ficha y ya cerrados se borran al año.

## 98. Reservas, lista de espera, cambios y solicitudes: mejoras (2026-11-05)

Migración `20261224100000_reservations_features`, se aplica sola. Sin variables nuevas.

- **Correos nuevos al inquilino**: «Reserva confirmada» y «Reserva a punto de caducar», activados por defecto. Se apagan en Configuración → Correo. Si el negocio tiene una automatización de reserva confirmada, sale la suya.
- **Limpieza de la cola**: quien lleva 90 días esperando recibe «¿Sigues buscando?» en la primera hora tras desplegar, y sale de la cola si no responde en 14 días. Cada negocio lo cambia (o lo apaga con 0) en Reservas → Ajustes.
- **Aviso por WhatsApp**: sale solo con el extra activo y la plantilla de recordatorio configurada, o con la conversación abierta.
- **Señal**: por defecto se sigue devolviendo. Si un negocio elige quedársela, conviene que lo digan sus condiciones.

## 99. Mensajería: arreglos (2026-11-06)

Migración `20261225100000_messages_review`, se aplica sola. Sin variables nuevas.

- **Avisos de mensajes**: cada persona solo recibe los de inquilinos que puede abrir. Al equipo le llega uno por conversación cada 15 minutos y un recordatorio a las 24 horas si sigue sin respuesta (cron `customer-messages.unanswered`, cada hora, en el API; solo mensajes de los últimos 3 días, así que al desplegar no salen avisos de conversaciones antiguas).
- **Mensajes de TrasterOS**: pasan a verlos solo el propietario y el gestor. Un rol a medida necesita marcar el permiso nuevo. Lo ya leído se conserva para el equipo actual.
- **Tickets**: el contador del menú pasa a ser «con respuesta sin leer», por persona. Tras desplegar, las respuestas anteriores a la fecha de alta de cada persona no cuentan; las posteriores salen como sin leer hasta abrir el ticket.
- **Adjuntos sin enviar**: la limpieza diaria borra lo subido a un chat o ticket que no llegó a enviarse.
- **Correo entrante** (solo si `EMAIL_INBOUND_SECRET` está puesto): lo que no se sabe de quién es aparece en las notificaciones del super admin.

## 100. Mensajería: mejoras (2026-11-06)

Migración `20261226100000_messages_features`, se aplica sola. Las conversaciones existentes quedan «sin responder» si lo último es del inquilino.

- **Tiempo real**: va por Redis y por conexiones largas al API (`/v1/realtime/stream`, `/v1/portal/me/stream`, `/v1/admin/support/tickets/stream`). En Nginx Proxy Manager no hace falta tocar nada: el API manda `X-Accel-Buffering: no`, igual que el asistente IA. Si el canal cae, las pantallas siguen refrescándose solas.
- **Horario de atención**: apagado por defecto. Cada negocio lo activa en Configuración → Mensajes.
- **Tickets que esperan respuesta**: al desplegar, los que llevan más de 5 días esperando al negocio reciben el recordatorio en la siguiente pasada (05:20) y se cierran 5 días después.
- **Responder por correo dentro del hilo** (opcional). Sin esto todo funciona, pero responder a un correo llega al buzón del negocio y no a la conversación:
  1. Elige un subdominio solo para esto (por ejemplo `r.trasteros.pro`) y apunta su MX al proveedor de correo entrante.
  2. Haz que ese proveedor reenvíe cada correo a `POST https://api.trasteros.pro/webhooks/email-inbound` con la cabecera `X-Inbound-Secret` y este JSON: `{from, to, text, dmarc, attachments: [{filename, contentType, contentBase64}]}`. Si el proveedor manda otro formato, hace falta un pequeño adaptador (un Worker de Cloudflare, por ejemplo).
  3. Pon `INBOUND_EMAIL_DOMAIN=r.trasteros.pro` y `EMAIL_INBOUND_SECRET` en las variables de Portainer y redespliega.
  4. Prueba: escribe a un inquilino de prueba desde el panel, contesta a ese correo y comprueba que aparece en la conversación.

  **No está probado con un proveedor real**: solo con el webhook simulado en los tests. Solo se aceptan imágenes y PDF de hasta 10 MB.

## 101. Trasteros: arreglos (2026-11-06)

Migración `20261227100000_units_review`, se aplica sola. Sin variables nuevas.

- **Historial por trastero**: la migración crea `unit_tenancies` y la rellena con los contratos firmados y sus traslados. Después la mantiene un disparador sobre `contracts`. Los traslados antiguos salen de los eventos del contrato; su precio es el actual del contrato, porque el de entonces no se guardaba.
- **Pares apilados rotos**: la misma migración desapila las taquillas cuya pareja se borró y los pares separados en dos plantas. Si alguna taquilla «reaparece» en el plano de un local, es esto.
- **Tras desplegar, mira Inventario → Trasteros**: el aviso de descuadres puede enseñar trasteros reservados o fuera de servicio con el inquilino dentro. Es lo que se hizo a mano antes de este cambio; «Corregir a Ocupado» lo arregla.
- **Cambia cómo se trabaja**: ya no se puede poner a mano «Reservado» ni cambiar el estado de un trastero con contrato en vigor. Para una avería con inquilino dentro, una incidencia.

## 102. Trasteros: mejoras (2026-11-06)

Migración `20261228100000_units_features`, se aplica sola. Sin variables nuevas.

- **Trasteros ya parados**: la migración les pone como motivo y fecha los de su último paso a mantenimiento o bloqueado. Si no hay historial, la fecha es la de su última actualización, así que los días y el dinero sin ingresar pueden salir cortos.
- **Fotos**: van al bucket público, igual que las de los locales. Se ven en el panel; todavía no salen en la web ni en el área de clientes.
- **Etiquetas de puerta**: el QR lleva la dirección del panel, así que hay que iniciar sesión para abrirla. Sirven para el equipo, no para los inquilinos.

## 103. Locales: arreglos (2026-11-06)

Migración `20261229100000_facilities_review`, se aplica sola. Sin variables nuevas.

- **Locales ya borrados**: la migración apaga sus planes de mantenimiento, gastos recurrentes, puertas y cámaras, que seguían activos. Los contratos que quedaran a medias en ellos ya no se pueden firmar: hay que cancelarlos.
- **Alcance por local**: se lee en cada petición, no del token. Quitarle un local a alguien surte efecto al momento, sin esperar a que caduque su sesión.
- **Nombres repetidos**: los locales que ya tengan el mismo nombre se quedan como están. Solo se impide crear otro o renombrar a uno que exista. Al importar, la fila que nombre uno de esos locales falla con un mensaje claro: conviene cambiarle el nombre a uno.
- **Quien use la API**: `PATCH /facilities/:id` ya no añade un número a una dirección ocupada: responde 409 `slug_taken` con una propuesta. `PUT /facilities/:id/images` y `PATCH /floors/:id/plan` dan 400 `file_not_uploaded` si el fichero no se llegó a subir.

## 104. Locales: mejoras (2026-11-06)

Migración `20261230100000_facilities_features`, se aplica sola. Sin variables nuevas.

- **Locales borrados antes de este cambio**: salen en la papelera si llevan menos de 30 días, pero no guardan lo que se apagó, así que al restaurarlos sus puertas, planes y gastos se quedan apagados. Hay que encenderlos a mano.
- **Fotos de locales borrados**: las públicas se quitan a los 30 días del borrado, cuando ya no se puede restaurar (cron `data-retention.cleanup`, en el worker). Al primer paso del cron se van las de los locales borrados hace más de 30 días.
- **Direcciones antiguas**: solo redirigen las que se cambien a partir de ahora. Las que se cambiaron antes ya no existen en ningún sitio.
- **Cartel con QR**: lleva a la página del local en la web, con el dominio propio si está verificado. Con web externa, a la reserva de ese local (`/reservar/<local>`), porque `/<local>` es de esa web. Si después cambia el dominio, hay que imprimirlo de nuevo.
- **Datos estructurados**: el horario partido y los días especiales salen ya en lo que lee Google. Google tarda días en reflejarlo.

## 105. Corte de acceso por impago (2026-11-07)

Sin migración ni variables nuevas.

Hasta ahora el corte **nunca se aplicaba**: el escalado no recibía el servicio de accesos ni el de expedientes (se inyectaban con `@Optional()` y tipo `X | null`, que Nest no resuelve) y aun así dejaba la acción ejecutada, de modo que el panel y el área de clientes daban al inquilino por cortado mientras su PIN seguía abriendo.

**Qué cambia al redesplegar:**

- Los cortes se aplican de verdad desde el primer repaso del escalado (06:00 UTC, en el worker). El aviso legal de los 30 días también abre el expediente, si el negocio tiene activados los impagos físicos.
- **Antes de redesplegar**, revisar con los tenants que usen accesos su política en Configuración → Accesos del inquilino (cortar todo, solo los adicionales o nada, y a los cuántos días).
- **Los que ya constaban como cortados no se cortan solos**: en el panel dejan de salir como cortados y aparecen en Deudores → «Deudores con el acceso sin cortar», con «Cortar ahora», «No cortar» y «Cortar a todos». Solo salen si tienen algo que cortar y su factura sigue sin pagar, sin cobro en curso y sin plan de pago.
- Los expedientes que debían abrirse con el aviso legal antes de este cambio no se abren solos: se abren a mano desde Deudores.
- Un corte que falla ya no se da por hecho: la acción sigue programada y se reintenta en el repaso del día siguiente, con el motivo en sus notas.
- El inquilino no recibe un correo en el momento del corte: el segundo recordatorio (día 7) ya le avisa y el área de clientes se lo dice.

## 106. Facturas: arreglos (2026-11-07)

Migración `20261231100000_invoices_review`, se aplica sola. Sin variables nuevas.

**Qué cambia al redesplegar:**

- **Datos fiscales obligatorios para emitir.** Sin razón social, NIF, domicilio, código postal y municipio del emisor, emitir o anular una factura da 400 `issuer_fiscal_data_required` y el panel lleva a completarlos (Configuración → Datos de tu empresa, o Propietarios si la factura es de un propietario). Las recurrentes con emisión automática se quedan en borrador hasta que los tengan. **Antes de redesplegar**, mirar qué negocios que facturan no los tienen:

  ```sql
  SELECT t.slug, t.name FROM tenants t
  WHERE t.deleted_at IS NULL AND t.status IN ('active', 'trial')
    AND EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id = t.id AND i.created_at > now() - interval '90 days')
    AND (coalesce(t.tax_id, '') = '' OR coalesce(t.billing_legal_name, '') = ''
      OR coalesce(t.billing_address, '') = '' OR coalesce(t.billing_postal_code, '') = ''
      OR coalesce(t.billing_city, '') = '');
  ```

- **Cuándo vencen las cuotas.** Las facturas que se emitan a partir de ahora vencen a los 15 días de emitirse (antes, la mensual vencía a los 15 días del final del mes que cubre: la de noviembre, el 15 de diciembre). Las ya emitidas no cambian. Como el impago (y el corte de acceso, §105) cuenta desde el vencimiento, empieza antes. Cada negocio lo cambia en Configuración → Facturación → **Plazo de pago**; 45 días se parece a lo de antes.
- **El PDF de la factura** ya no dice si está pagada ni lo que falta (no cambiaba después y se quedaba con lo del día que se generó). Se genera solo al emitir, en el worker. Los PDF ya generados se quedan como están: «Regenerar PDF» en la ficha los rehace.
- **Anular una factura** devuelve al contrato lo que gastó (mes gratis, saldo de la señal, recompensa de referido) y anula su recargo por mora si no se cobró. Las anuladas antes no lo devolvieron: si hace falta, a mano.
- **Recargo por mora**: solo sobre facturas vencidas y con el recargo activado; ya no sobre otro recargo.
- **Devoluciones**: cada una queda en `invoice_refunds`. Un cobro con el TPV del banco (Redsys) no se puede devolver desde la app: se devuelve en el banco y se registra en la ficha.
- **Quien use la API**: `GET /invoices?status=` desconocido da 400 `invalid_status`; el mismo cobro o la misma devolución dos veces en 30 segundos da 409; `POST /payments/invoices/bulk/charge` devuelve también `processing`.

## 107. Facturas: mejoras (2026-11-07)

Migración `20270101100000_invoices_features`, se aplica sola. Sin variables nuevas: el enlace de descarga del correo se firma con una clave derivada de `MASTER_ENCRYPTION_KEY` (si se cambia esa clave, los enlaces de correos antiguos dejan de valer y la factura se descarga desde el área de clientes) y apunta a `API_BASE_URL`, que en producción tiene que ser la dirección pública del API (§36).

**Qué cambia al redesplegar:**

- **Correos de factura con enlace de descarga.** «Nueva factura», «Pago recibido» y la factura enviada desde la ficha («Enviar por correo») llevan un enlace al PDF que funciona sin iniciar sesión (`/v1/public/invoices/<token>/pdf`, 30 por minuto por IP). Si la factura aún no tiene PDF, se genera al abrirlo. Los recordatorios siguen llevando al área de clientes para pagar.
- **PDF más completo**: logo y color de la marca, cómo se paga y el sello «PAGADA» con la fecha. Se vuelve a generar solo al cobrarse, al devolverse o al deshacer un cobro, así que el sello no se queda viejo. Los PDF ya generados siguen como estaban hasta que se rehagan (menú «Más» → «Volver a generar el PDF»).
- **Un solo recordatorio por inquilino.** Si debe varias facturas, el escalado y el recordatorio en lote le mandan un correo con todas («Tienes N facturas pendientes de pago»); antes, uno por factura. Si algo falla al agruparlas, sale el recordatorio de cada factura como antes.
- **Devolver como saldo a favor**: no sale dinero; se emite la rectificativa por lo devuelto y el importe se descuenta de la siguiente factura del contrato al emitirla. No cuenta como cobrado ni entra en la caja.
- **Deshacer un cobro registrado por error** (solo los registrados a mano, sin devoluciones): la factura vuelve a pendiente y no cuenta como recibo devuelto. Un cobro en efectivo de un día con la caja ya cerrada no se puede deshacer ni cambiar (409 `cash_day_closed`): ese arqueo ya lo cuenta.
- **Plazo de pago por inquilino** (ficha del inquilino → Editar datos): manda sobre el del negocio en las facturas que se emitan después.
- **Página nueva** «Cierre del mes» (`/invoices/month-close`, desde Facturas).
- **Quien use la API**: `GET /invoices/page` acepta `from`, `to`, `type`, `payment` y `sort` (valores desconocidos → 400) y trae `collection` en cada fila; rutas nuevas en `API.md` → «Mejoras de Facturas».

**Comprobar tras el despliegue:** emitir una factura de prueba a un inquilino con email propio → le llega el correo y el enlace descarga el PDF con el logo; registrar un cobro en efectivo y deshacerlo desde la tarjeta «Actividad» de la ficha.

## 108. Reservas online: la factura llega con el pago y aviso al caducar (2026-11-08)

Sin migración ni variables. **Qué cambia al redesplegar:**

- La primera factura de una reserva online (desde la web o el área de clientes) ya no se envía por correo al emitirse: el inquilino la paga en la propia reserva y la recibe con «Pago recibido», con el enlace del PDF. Si el negocio tiene una automatización de «factura emitida», tampoco la manda para esa factura. Las facturas de contratos firmados en el panel y las mensuales salen como siempre.
- Si una reserva online caduca sin pagar (72 h), el inquilino recibe «Tu reserva del trastero X se ha cancelado»: no tiene que pagar nada (su factura queda anulada) y un botón para volver a reservar. Cada negocio lo puede apagar en Configuración → Correo («Reserva online sin pagar»).

## 109. Veri\*Factu por negocio (2026-11-08)

Migración `20270102100000_verifactu_toggle` (se aplica sola). Sin variables nuevas. **Qué cambia al redesplegar:**

- Cada negocio decide cuándo envía sus facturas a la AEAT: **Configuración → Veri\*Factu → «Envío de tus facturas a la AEAT»**. Viene **apagado**. Apagado, la factura se emite sin huella, sin QR, sin la frase de VERI\*FACTU y sin envío; la insignia de la factura dice «Sin Veri\*Factu».
- **La migración** deja activado a quien ya tenga facturas aceptadas de verdad por la AEAT (pruebas o producción). Al resto les quita el registro simulado de sus facturas (estado «Aceptada», CSV `STUB-…`, huella, cadena y QR) y su PDF, que se vuelve a generar sin el QR la primera vez que alguien lo pide (panel, área de clientes o el enlace del correo). Las facturas, sus números y sus importes no cambian.
- **Activarlo** exige los datos fiscales del negocio y, con la plataforma enviando de verdad (`AEAT_MODE=sandbox|production`), un NIF válido y un certificado vigente. Con `AEAT_MODE=stub` en producción no se deja activar («TrasterOS aún no está conectado con la AEAT»). Desde que se activa, la primera factura abre su cadena de registros y todo se envía solo. **No se puede desactivar hasta el 31 de diciembre** del año en que se activó (art. 17 de la Orden HAC/1177/2024).
- Es obligatorio desde el **1 de enero de 2027** (sociedades) y el **1 de julio de 2027** (los demás), según el Real Decreto-ley 15/2025. «Conviene revisar» y la puesta en marcha lo recuerdan mientras esté apagado. Si se aplaza, se cambia `VERIFACTU_MANDATORY_FROM` en `packages/shared/src/billing/verifactu.ts`.
- Con la plataforma en modo de pruebas (`stub`, en desarrollo) las facturas de un negocio activado salen como «Simulada», no como «Aceptada».

**Para empezar a enviar de verdad:** `AEAT_MODE=production` en Portainer (api y worker) y redesplegar; cada negocio sube su certificado y lo activa. Antes conviene resolver lo pendiente del envío real (ver ROADMAP → «Veri\*Factu: antes del envío real»).

## 110. Veri\*Factu: datos del fabricante y QR arriba (2026-11-08)

Migración `20270103100000_verifactu_installation` (se aplica sola). **Qué cambia al redesplegar:**

- **El XML de los registros cumple ya el esquema de la AEAT.** Antes `RegistroAlta` iba en el espacio de nombres equivocado y las rectificativas llevaban bloques fuera de orden: cualquier envío real se habría rechazado. No hay que hacer nada; una prueba lo valida con xmllint contra los XSD oficiales.
- Cada registro que se envía a la AEAT lleva al fabricante del sistema: **Urbanbox Soluciones SL (B05691886)**, sistema TrasterOS, código `01`, versión `1.0` (`VERIFACTU_SYSTEM` en `packages/shared/src/billing/verifactu.ts`; tiene que coincidir con la declaración responsable). Antes salía el nombre del sistema como razón social y el NIF `B00000000`.
- **Se pueden borrar de Portainer** `AEAT_SISTEMA_NIF`, `AEAT_SISTEMA_NOMBRE`, `AEAT_SISTEMA_VERSION` y `AEAT_SISTEMA_INSTALACION`: ya no se leen.
- **Número de instalación por facturación** (preguntas frecuentes de la AEAT a desarrolladores, n.º 4): el de cada negocio se fija al activar Veri\*Factu (fecha y hora de la activación + el principio de su id) y no se repite, ni al volver a activarlo; cada propietario del plan Administrador lleva el suyo. La migración se lo pone a los negocios que ya lo tenían activado. `IndicadorMultiplesOT` = `S` solo en los negocios con propietarios.
- **El QR va arriba**: en el PDF de las facturas con Veri\*Factu, centrado en la cabecera, con «QR tributario:» encima y «Factura verificable en la sede electrónica de la AEAT» debajo, del tamaño del resto de datos (especificación del QR de la AEAT, apartado 3). Los PDF ya generados no cambian.
- **Cambiar de versión**: cuando cambie la parte de facturación, se sube `VERIFACTU_SYSTEM.version` y se firma la declaración de esa versión.

## 111. Veri\*Factu: envíos en lotes y control de flujo (2026-11-08)

Migración `20270104100000_verifactu_submissions` (se aplica sola). Variable opcional `RETENTION_VERIFACTU_SUBMISSIONS_DAYS` (1461 días por defecto). **Qué cambia al redesplegar:**

- **Las facturas de un mismo emisor (el negocio o cada propietario) salen juntas**, hasta 1.000 por envío y en el orden de su cadena. Antes salía una por envío.
- **Se espera entre envíos lo que pide la AEAT** (`TiempoEsperaEnvio`, 60 segundos al principio; art. 16.2 de la Orden HAC/1177/2024). Lo que se emite mientras tanto va en el siguiente envío; con 1.000 registros acumulados sale sin esperar. Cada emisor lleva su propia espera: un negocio no frena a otro.
- **Un envío sin respuesta se repite** al cabo de 1, 2, 4… minutos y, como mucho, cada hora (art. 16.4). Un «SoapFault» o un error del servidor de la AEAT cuentan como envío sin respuesta, no como rechazo. Si un envío anterior sí llegó, la AEAT contesta «duplicado» con lo que tiene registrado y se toma eso.
- **Constancia de cada envío** en la tabla `verifactu_submissions` (fecha, facturas, resultado y el CSV de la AEAT), que se guarda 4 años. Se ve en **Configuración → Veri\*Factu** («Último envío… Ver los envíos»), junto con cuándo sale el siguiente si hay facturas pendientes.
- «Reenviar» una factura y subir un certificado no esperan al reintento de un envío fallido (sí a la espera entre envíos).
- Los trabajos `send-to-aeat` que hubiera en la cola al redesplegar (uno por factura) se siguen atendiendo: envían lo pendiente del emisor de esa factura.

No hay que configurar nada. Con `AEAT_MODE=stub` el envío simulado no pide esperar.

## 112. Veri\*Factu: subsanación, anulación, renuncia e incidencias (2026-11-08)

Migración `20270105100000_verifactu_records` (se aplica sola). Sin variables nuevas. **Qué cambia al redesplegar:**

- **Cada registro de facturación se guarda por separado** (tabla `verifactu_records`) con el XML tal como se generó: el que se envía es ese, aunque después cambien los datos del cliente. La migración crea el registro de alta de cada factura que ya estaba en la cadena (con su estado, CSV y envío). La factura conserva su huella y su QR; el estado que se ve es el de su último registro.
- **Corregir lo que la AEAT rechazó o aceptó con avisos**: «Corregir y volver a enviar» genera un registro de subsanación al final de la cadena (antes se volvía a mandar el mismo registro con los datos cambiados, que la AEAT no admite). Si el error está en algo que se ve en la factura (NIF del cliente, un importe), el panel recomienda rectificarla. Lo que no llegó (sin respuesta) se vuelve a mandar igual.
- **Anular una factura emitida por error** (propietario y gestor; Factura → Más): solo una sin cobros, sin rectificar y que no sea una rectificativa. Queda «Anulada por error», fuera de los libros y los informes, con el sello «ANULADA» en el PDF y, con Veri\*Factu, su registro de anulación. Es excepcional: si la operación existió, se rectifica. Las reservas online caducadas siguen anulándose con su rectificativa de abono hasta que la asesoría diga otra cosa.
- **Dejar Veri\*Factu**: quien ya ha enviado facturas este año sigue hasta el 31 de diciembre (art. 17 de la Orden HAC/1177/2024). «Desactivar» programa la baja para ese día y los envíos que salgan hasta entonces llevan la renuncia (`FechaFinVeriFactu`). El 1 de enero se apaga solo (tarea `verifactu.renuncia`, en el worker) si la renuncia llegó a la AEAT; si no salió ningún envío más ese año, sigue activado y se avisa al negocio. Sin facturas este año se apaga en el momento. (Antes no se podía apagar hasta el 31 de diciembre del año en que se activó.)
- **Incidencias** (art. 16.4): mientras los envíos de un emisor fallan, lo pendiente se marca como incidencia, sale aparte con `Incidencia=S` y el panel muestra un aviso con cuántas facturas faltan por llegar a la AEAT.

No hay que configurar nada. Para comprobarlo tras desplegar: Configuración → Veri\*Factu (la baja y las incidencias) y la ficha de una factura (la tarjeta Veri\*Factu lista sus registros).

## 113. Veri\*Factu: declaración responsable (2026-11-11)

Sin migración ni variables nuevas. **Qué cambia al redesplegar:**

- La **declaración responsable** de TrasterOS (art. 15 de la Orden HAC/1177/2024), firmada por Urbanbox Soluciones SL: nombre, código y versión del sistema, componentes y funciones, uso por varios obligados, datos del productor, declaración de cumplimiento, y fecha y lugar de la firma.
- Se ve en **trasteros.pro/declaracion-responsable** (enlazada en el pie y en el mapa del sitio) y, dentro del panel, en **Configuración → Veri\*Factu** (entera y en PDF) y en la tarjeta Veri\*Factu de cada factura.
- El PDF lo genera el API (`/v1/public/verifactu/declaration/pdf`) con el mismo Chromium que las facturas, una vez por versión.
- **Cada versión del sistema lleva la suya**: al subir `VERIFACTU_SYSTEM.version` hay que añadir su declaración en `VERIFACTU_DECLARATIONS` (con el día en que se publica); una prueba lo exige.
- No incluye si el sistema funciona solo como VERI\*FACTU ni los tipos de firma (letras e y g del art. 15.1): decisión de Jota mientras el interruptor por negocio esté pendiente de la asesoría.

## 114. Contrato v2: condiciones nuevas, baja a final de mes y abono de lo pagado por adelantado (2026-11-11)

Migraciones `20270106100000_contract_v2` y `20270106110000_contract_signed_rules` (se aplican solas). Sin variables nuevas. **Qué cambia al redesplegar:**

- **Cada contrato conserva las reglas con las que se firmó** (`contracts.move_out_end_of_month` y `prepaid_credit_at_list_price`, que se guardan al firmar). La baja a final de mes y el abono nuevo de lo prepagado solo valen para los contratos que se firmen tras el despliegue. Los ya firmados (y los importados) siguen como estaban: baja cualquier día con el preaviso; prepago semestral o anual abonado en proporción; primer pago de varios meses sin abono.
- **Condiciones generales del trastero nuevas** (las firman los negocios sin cláusulas propias): baja a final de mes; autorización para cobrar cada cuota con la tarjeta o la cuenta guardada; solo los recargos que figuran en el contrato; prohibidos sin categorías abiertas (baterías de litio, aparatos eléctricos, calor, carga máxima, pasillos libres); los bienes no están asegurados salvo la protección de contenido; averías e incidencias; normas del local; apertura del trastero con aviso y acta; **impago por pasos sin dar los bienes por abandonados**; fianza con plazo de devolución; promociones; videovigilancia y datos; contratación electrónica. **Los contratos ya firmados conservan su texto** y los negocios con cláusulas propias no cambian (pueden partir de las nuevas con «Restaurar la base» en Configuración → Plantilla de contrato).
- **La ficha del contrato** lleva el contacto del arrendador y del inquilino, la cuota y los extras con el IVA incluido (y el total al mes), el plazo para devolver la fianza, el horario de acceso (del toque de queda del local) y los recargos por impago.
- **La baja surte efecto a final de mes** por defecto en los trasteros (Configuración → Plantilla de contrato → Bajas): en el área de clientes el inquilino elige entre los próximos finales de mes y, si pide un día, termina el último de ese mes. El equipo puede poner otra fecha (baja pactada). Si el negocio vuelve al día que elija el inquilino, vale para los contratos que se firmen desde entonces. Las viviendas siguen su ley (LAU).
- **Lo pagado por adelantado** (prepago semestral o anual, o el primer pago de 3, 6 o 12 meses, con o sin cupón): al irse antes se abonan los meses enteros sin usar, cobrando los usados a la cuota mensual, sin el descuento ni los meses gratis. La ficha de esos contratos lo dice.
- **Ajustes nuevos** en Plantilla de contrato: días para devolver la fianza (15) y gastos por recibo devuelto o pago rechazado (ninguno por defecto; no se cobran solos).
- **Textos de la web**: las Condiciones Generales de Contratación dicen lo mismo que el contrato (la próxima aceptación crea su versión nueva) y la política de privacidad explica el control de accesos y la videovigilancia.
- **Las capturas de las cámaras se borran al mes** de captarse (art. 22.3 de la LOPDGDD), salvo las de eventos vinculados a una incidencia. Lo hace la limpieza diaria de las 04:00 en el worker.

**Antes de usarlo con clientes**: que el abogado revise el texto, sobre todo las condiciones 6 (seguro y responsabilidad) y 12 (impago), y el preaviso de un mes cuando termina el arrendador.

## 115. Desistimiento de los contratos a distancia (2026-11-11)

Migración `20270107100000_contract_withdrawal` (se aplica sola). Sin variables nuevas. **Qué cambia al redesplegar:**

- **Firmar por enlace** (reserva online, contratar otro trastero desde el área de clientes, WhatsApp o el enlace que envía el equipo): si quien firma es un particular y el trastero empieza dentro de los 14 días siguientes a la firma, tiene que marcar la casilla «Quiero empezar a usar el trastero ya…» (art. 98.8 del TRLGDCU). Sin ella no firma (400 `immediate_start_required`). Se guarda cuándo lo pidió y el último día para desistir, y salen en la pestaña Firma y en el PDF del contrato. Firmar en el local o ser una empresa no da derecho a desistir (no hay casilla ni plazo). Las viviendas tampoco (la ley excluye su alquiler).
- **Desistir**: en el área de clientes, cada contrato con plazo dice hasta cuándo y tiene «Desistir del contrato» con lo que se devuelve. En el panel, la ficha del contrato tiene la tarjeta «Desistimiento» con «Registrar desistimiento» para los que llegan por correo o por carta (cuenta el día en que lo comunicó).
- **Qué se devuelve**: lo cobrado de cada factura menos, si pidió empezar ya, la parte de los días que tuvo el trastero; la fianza entera. Con tarjeta o domiciliación se devuelve sola por la pasarela; el efectivo, la transferencia y el pago con tarjeta en la página del banco quedan registrados y el equipo recibe un aviso para devolverlos a mano; un cobro automático con la tarjeta guardada en Redsys se devuelve desde el TPV y se registra después en la factura. Lo no cobrado se anula. El contrato se cancela, el trastero queda libre y se retira el acceso. El inquilino recibe un correo con el acuse y lo que se le devuelve.
- **Textos**: la condición 19 del contrato (desistimiento) y el modelo de formulario al final del contrato de los particulares; las Condiciones Generales de la web también llevan el formulario (la próxima aceptación crea la versión nueva). Los contratos ya firmados no cambian ni tienen plazo de desistimiento registrado.
- **Arreglo**: cancelar una reserva antes de la apertura cobrada con la tarjeta guardada en Redsys ya no falla (devolvía `refund_needs_bank`): queda en el aviso para devolverla desde el TPV.

**Antes de usarlo con clientes**: que el abogado revise la condición 19, el formulario y que los días usados se cobren a la cuota del primer pago.

## 116. Revisión de Cobros: conciliación, remesas, caja, deudores, planes e impagos (2026-11-11)

Migraciones `20270108100000_collections_review` y `20270108110000_collections_review_backfill` (se aplican solas). Sin variables nuevas. Cron nuevo `sepa.mandate-expiry` (05:20, en el API, una vez al día entre réplicas). **Qué cambia al redesplegar:**

- **Quien solo ve unos locales** ya no entra en Conciliación bancaria ni en Remesas SEPA (son de toda la empresa) ni ve la caja global; propietario y gestor no notan nada.
- **Conciliación**: un extracto repetido no se importa dos veces; un abono mayor que la factura pregunta qué hacer con lo que sobra (saldo a favor o devolverlo); se puede deshacer cualquier conciliación, devolución o «ignorado» y borrar un extracto sin nada conciliado.
- **Remesas SEPA**: el resultado del banco solo se registra a partir del día del cargo, con los rechazados marcados antes. Un adeudo que el banco cobró sobre una factura ya pagada queda «Cobrado sin aplicar» con aviso para devolverlo. Desde la remesa se marca un adeudo devuelto y se reenvían los preavisos que no salieron. El relleno de la migración pasa a «sin aplicar» los adeudos que constaban como fallidos sin ser un rechazo del banco.
- **Caja**: con el día cerrado no se pueden registrar cobros, devoluciones, fianzas ni ventas en efectivo de ese día; el cierre se reabre con un motivo (queda la constancia). La fianza aplicada a una factura deja de contar como cobro (la migración reclasifica las ya aplicadas) y Bizum tiene su línea. Cada devolución guarda cómo se devolvió (la migración lo rellena con la forma del cobro).
- **Disputas**: una disputa que gana el negocio en Stripe vuelve a contar el cobro. Conviene tener el evento `charge.dispute.closed` en los dos webhooks de Stripe (plataforma y Connect).
- **Vencimiento**: una factura pasa a vencida el día **siguiente** a su vencimiento, en la hora del negocio (antes, la mañana del mismo día).
- **Planes de pago**: se filtran por los locales de cada usuario, la primera cuota no puede ser pasada y el plan se cancela si se anula una de sus facturas. El inquilino paga la cuota desde su área de clientes (tarjeta guardada, tarjeta o Bizum).
- **Impagos (condición 12 del contrato)**: la deuda de un expediente es solo lo vencido. El candado exige haberle avisado (un recordatorio o la constancia de cómo se le avisó); el requerimiento da 15 días como mínimo desde la entrega (se registra el nº de envío y el día en que lo recibió); el plazo vencido solo se marca pasada la fecha. Después: **resolver el contrato** (termina el contrato y deja el trastero bloqueado con los bienes), **trasladar a custodia** con inventario (el trastero vuelve a la venta) y disponer solo por un cauce legal (resolución judicial, acuerdo escrito o abandono tras 8 semanas de custodia) con su documento. Terminar o cancelar un contrato con un expediente abierto deja el trastero bloqueado. **Expedientes que ya estaban abiertos**: los que estén en «Plazo vencido» siguen por «Resolver el contrato»; los que estén «En disposición» necesitan subir el documento del cauce legal para completarse.
- **Requerimiento en PDF**: cita la condición 12, lo firma la razón social del negocio (o el propietario del local), lleva vencimientos y formas de pago y exige la dirección del inquilino.
- **Escalado**: el aviso legal llega a los días de «Aviso legal a los» (Impagos → Ajustes; 30 por defecto). Si el negocio no usa expedientes o el contrato ya terminó, el equipo recibe un aviso para decidir. El segundo recordatorio ya no amenaza con cortar el acceso si el negocio no corta, y un recargo por mora no lleva corte ni expediente propio.

**Antes de usarlo con clientes**: que el abogado revise el texto del requerimiento y el procedimiento de traslado y custodia.

## 117. Mejoras de Cobros: deudores, caja, recibos devueltos, impagos, remesas y conciliación (2026-11-11)

Migraciones `20270109100000_cash_features`, `20270109110000_returned_receipts_features`, `20270109120000_collections_features`, `20270109130000_sepa_features`, `20270109140000_bank_reconciliation_features` y `20270109150000_bank_statement_balances` (se aplican solas). Sin variables nuevas. Dos tareas diarias nuevas en el API (una vez al día entre réplicas): `sepa.automation` (07:40: remesa automática del mes, aviso de remesas sin confirmar y de mandatos a punto de caducar) y `collections.alerts` (08:30: avisos de los expedientes de impago). **Qué cambia al redesplegar:**

- **Deudores**: filtros por estado del cobro (por reclamar, cobrándose, con plan, sin forma de pago, apartados), llamar y WhatsApp con el importe y el enlace del área de clientes, apartar unos días, «Pago recibido» que reparte el importe entre las facturas vencidas (la más antigua primero), facturas desplegables y CSV. **Cobros del mes**: comparación con el mes anterior, tasa de cobro, lo que falta por cobrar por vía y CSV de lo pendiente a mano.
- **Caja**: fondo de apertura, entradas de cambio y retiradas al banco (cuentan en el efectivo esperado); recuento por billetes y monedas guardado en el cierre; los cobros en efectivo del día con su inquilino; cierre en PDF para imprimir y firmar; historial por mes y caja con CSV. «Hoy» avisa de las cajas de los 7 días anteriores con efectivo y sin cerrar.
- **Recibos devueltos**: un cobro por banco devuelto se marca a mano desde la ficha de la factura, con su código (AM04, MD06…), sin esperar al extracto; reincidentes (2 o más devoluciones en 12 meses); volver a cobrar, recordar el pago y cargar los gastos por recibo devuelto que fija el contrato (factura aparte sin IVA, una por devolución).
- **Impagos**: crear un plan de pagos pausa el expediente y romperlo lo reanuda; retirar el candado y marcar devuelto el sobrante; gastos de traslado y custodia como factura del expediente; acta del traslado, dossier y borrador de monitorio en PDF; lista de comprobación antes del requerimiento. **Cita de retirada**: el inquilino la pide desde su área de clientes y el equipo la concede con una franja y un código de un solo uso (solo si los bienes siguen en el trastero). Avisos en «Hoy» y en el móvil: plazo que vence en 3 días, abandono ya posible, expediente parado 14 días, candado por retirar y sobrante por devolver. **Configuración → Escalado de impagos** reúne los días de los dos recordatorios (antes siempre 1 y 7), el recargo, el corte de acceso y el aviso legal, con una vista previa de las fechas.
- **Remesas SEPA**: remesa automática del mes el día elegido (Configuración → Cobros, apagada por defecto; queda sin confirmar y avisa); ficha de cada remesa con CSV para cuadrar con el banco; subir la respuesta del banco (pain.002) marca rechazados y devueltos con su código; aviso 60 días antes de que caduque un mandato; un solo preaviso por inquilino aunque tenga varias facturas en la remesa.
- **Conciliación**: se puede subir el CSV de movimientos de la banca online además del Norma 43 (las columnas se reconocen por su título o se eligen); cada sugerencia dice por qué (nº de factura, regla, ordenante, importe o varias facturas del mismo inquilino que suman el ingreso); «Recordar» crea una regla para la próxima vez; el abono de una remesa SEPA se concilia de una vez (y la registra si aún no lo estaba); un cargo puede guardarse como gasto. Un CSV sin columna de saldo ya no sale como «fichero que no cuadra»: se enseñan los ingresos y los cargos, sin saldos.

**Antes de usarlo con clientes**: que el abogado revise también el acta del traslado, el borrador de monitorio y la cita de retirada.

## 118. Facturas sin contrato con su local (2026-11-12)

Migración `20270110100000_invoice_facility_backfill` (se aplica sola). Sin variables nuevas. **Qué cambia al redesplegar:**

- Una factura hecha a mano sin contrato (o simplificada) queda en un local: con un solo local, ese; con varios, el que se elige en «Nueva factura» (propone el de arriba o el del inquilino; se puede dejar en «Toda la empresa»). Antes no tenía local y, con un local elegido arriba, la lista de Facturas no la enseñaba.
- La migración pone su local a las facturas que ya había en los negocios de un solo local (sin tocar ventas ni facturas de suscripción).
- También llevan su local la señal de una reserva, el pase nocturno, la venta en mostrador, las rectificativas, el recargo por mora y los gastos por recibo devuelto de una factura sin contrato, y una factura duplicada. Si se cobra en efectivo, cuenta en la caja de ese local.
- Quien solo ve unos locales deja de ver las facturas sin contrato de otros locales (las de toda la empresa las sigue viendo).

## 119. El selector de local con un solo local (2026-11-12)

Solo web, sin migración ni variables. **Qué cambia al redesplegar:**

- Con un solo local, el selector de arriba enseña el nombre del local y ya no filtra ninguna lista (con un local es lo mismo que «Todos»). Así no se pierde lo que no tiene local: inquilinos sin trastero o facturas de toda la empresa. Si alguien lo tenía elegido, deja de aplicarse solo.
- Con varios locales, en Inquilinos los que no tienen trastero salen con cualquier local elegido, con la marca «Sin trastero».

## 120. Leads del panel admin (2026-11-12)

Migración `20270111100000_platform_leads` (se aplica sola). Sin variables nuevas (los leads sin cuenta caducan con `RETENTION_CONTACT_MESSAGES_DAYS`, 730 días). **Qué cambia al redesplegar:**

- **Tenants → Leads** (`/admin/leads`): tablero por fases (Nuevo, Contactado, Interesado, En prueba, Cliente, Perdido), ficha con datos, conversación por correo, actividad y seguimientos, y **Resultados** (`/admin/leads/stats`) con el embudo, la conversión y lo que pagan por origen, el tiempo de primera respuesta y los motivos de pérdida.
- Los mensajes del formulario de trasteros.pro entran como leads (o se suman al lead con ese email o teléfono). En Web de TrasterOS ya no está la bandeja de «Mensajes recibidos»: lleva a Leads. La migración pasa a leads los mensajes que ya había y los tenants que están ahora en prueba.
- Registrarse en la web (o crear una cuenta desde el panel) la une al lead con su email o crea uno «En prueba». Pasa a «Cliente» con el primer pago; si la prueba acaba sin pagar, a «Perdido» con un seguimiento para volver a llamarle a los 14 días. Lo hace la tarea `platform-leads.watch` (cada 15 min, en el API), que también avisa (panel, móvil y Telegram/Slack si están activados los avisos de contacto) de los leads nuevos que llevan 4 horas sin atender.
- Desde la ficha: crear su cuenta (como «Nuevo tenant», solo superadmin), vincularla a una cuenta que ya existe y enviarle una propuesta del simulador aunque aún no tenga cuenta (le llega con un botón al registro con sus datos puestos; al registrarse, la propuesta le espera en «Suscripción»).
- «Hoy» enseña los leads nuevos sin atender y los seguimientos de leads de hoy; Seguimientos, también los de leads.
- trasteros.pro recuerda de dónde viene la visita (Google, anuncios, redes) y lo guarda en el lead al escribir o registrarse.
- El rol soporte trabaja los leads; crear su cuenta, enviar propuestas y borrar un lead son del superadmin.

## 121. Reservas antes de la apertura sin fecha: el contrato no pone ninguna (2026-11-12)

Solo código, sin migración ni variables. **Qué cambia al redesplegar:**

- En una reserva de un local en «próxima apertura» **sin fecha de apertura**, el contrato ya no dice que empieza en una fecha lejana: la fecha guardada era la fecha límite (la reserva + el plazo máximo, 6 meses por defecto) y las condiciones estándar la ponían como inicio («El contrato empieza el …»). Ahora dice «El contrato empieza el día de apertura del local», también en las plantillas propias que usen `{{startDate}}`. Con fecha de apertura, sigue saliendo esa fecha (aproximada).
- La garantía de la reserva se dice en meses: «Si pasados 6 meses desde la reserva el local aún no ha abierto, el inquilino puede dejar la reserva sin efecto y recuperar todo lo pagado» (antes, con la fecha límite).
- Los contratos ya firmados no cambian (su texto queda como se firmó); vale para las reservas nuevas y los borradores sin firmar. Si se espera abrir antes, el plazo máximo se baja en la ficha del local → Ajustes.

## 122. SEO local de las páginas de cada local (2026-11-12)

Solo web, sin migración ni variables. **Qué cambia al redesplegar** (la web se reconstruye sola; Google tarda unos días en volver a leer las páginas):

- **Ficha de cada local** (`/<local>`): título «Trasteros en <localidad> (<local>) desde X €/mes · <negocio>» (sin repetir el nombre si es el de la localidad, y sin el precio si no cabe), descripción con la dirección, los tamaños y el precio, encabezado «Trasteros en <localidad>», un párrafo de presentación con la dirección, los tamaños, el precio y lo que tiene el centro, «Tamaños y precios de los trasteros en <localidad>», texto alternativo de las fotos con la localidad y preguntas frecuentes con sus datos (cuánto cuesta, dónde está con las indicaciones, horario o acceso 24 h, reserva online). Si el negocio escribió el texto de su zona (extra SEO local), se ve el suyo en vez del párrafo y sus preguntas van primero.
- **Datos estructurados** de la ficha: descripción, características (`amenityFeature`), cada tamaño con su precio al mes con IVA (`makesOffer`) y la miga de pan con la página de la ciudad, igual que la que se ve.
- **Portada**: si el negocio no ha puesto su título en Configuración → Web → SEO, el título es «Trasteros en <localidad> desde X €/mes · <negocio>» salvo que el titular de la portada ya diga la localidad; la descripción lleva la localidad y el precio. Con un solo local es la página que Google toma como principal (la ficha la señala como canónica).
- **Página de la ciudad** (`/trasteros-en-<localidad>`): el precio en el título y, si la ciudad tiene un solo local (la ficha de ese local redirige aquí), la descripción con su dirección, tamaños y precio.
- Para revisarlo: Search Console → Inspección de URLs con la ficha de un local, y la [prueba de resultados enriquecidos](https://search.google.com/test/rich-results) para ver las preguntas frecuentes.

## 123. trasteros.pro para Google y para captar: páginas, demo, calculadora y blog (2026-11-12)

Migración `20270112100000_platform_blog` (se aplica sola: tabla global `platform_blog_posts` con REVOKE y 4 guías **en borrador**). Sin variables nuevas. **Qué cambia al redesplegar:**

- **Portada**: titular con lo que se busca («Software de gestión de trasteros y self-storage»), botones «Probar 30 días gratis» y «Pedir una demo», captura del panel, cada funcionalidad enlaza a su página, testimonios (si hay), precios con el cambio mensual/anual, formulario de demo, calculadora y últimas guías del blog, y un botón fijo abajo en el móvil.
- **Páginas nuevas** (todas en el mapa del sitio y con sus datos para Google): `/funcionalidades` y 9 páginas de funcionalidad (Veri\*Factu, cobros, accesos, reserva online, contratos, impagos, web y SEO local, área de clientes, plano), `/soluciones` y 3 por tipo de cliente (operadores, administradores, trasteros y viviendas), `/precios` (planes, comparativa sacada del catálogo y preguntas), `/blog` y `/calculadora-rentabilidad-trasteros`. El menú y el pie apuntan a ellas.
- **Pedir una demo** (portada, precios, cada página y cada guía): nombre, email, teléfono, trasteros y empresa. Entra en **Leads** con el origen «Petición de demo» aunque el formulario de contacto esté apagado; si el formulario tiene email de destino, también te llega por correo.
- **Calculadora de rentabilidad**: ingresos, gastos, beneficio, ocupación con la que se cubren gastos y meses para recuperar la inversión, en el navegador. Quien pide el informe lo recibe por correo (remitente «Contacto web») y entra en Leads como «Calculadora de rentabilidad» con sus cifras.
- **Testimonios**: panel admin → Web de TrasterOS → Textos de la portada → «Testimonios de clientes» (hasta 6: texto, nombre, cargo y negocio). Solo clientes reales con su permiso; sin ninguno, la sección no sale. Se ven en la portada y en Precios.
- **Blog de TrasterOS**: panel admin → Plataforma → **Blog de TrasterOS** (`/admin/blog`): escribir en Markdown con vista previa, portada (JPG, PNG o WebP de 5 MB, bucket público `platform/blog/…`), título y descripción para Google y publicar. Trae 4 guías en borrador (montar un negocio de trasteros, Veri\*Factu, impagos y control de accesos): **revísalas y publícalas juntas**, porque se enlazan entre ellas.
- **Pie por defecto** con las páginas nuevas. Si guardaste un pie propio en Web de TrasterOS, sigue el tuyo: añade los enlaces nuevos o pulsa «Restaurar el de por defecto».

**Tras desplegar (fuera del código):**

1. Search Console y Bing: volver a enviar `https://trasteros.pro/sitemap.xml`.
2. `www.trasteros.pro` no carga: en Nginx Proxy Manager, un Proxy Host (o Redirection Host) de `www.trasteros.pro` que redirija a `https://trasteros.pro` con su certificado.
3. Revisar en `/admin/plans` el precio anual de cada plan: la página de Precios enseña el ahorro del pago anual («ahorra hasta un N %») y sale de esos precios.
4. Publicar las guías y añadir los testimonios que tengas.

## 124. Imágenes compiladas en GitHub (GHCR): el servidor ya no compila (2026-11-12)

El despliegue del 12-11 dejó la web y la API sin responder durante más de hora y media: Portainer compilaba en el servidor (CX22, 4 GB) cinco imágenes a la vez —`migrate`, `bootstrap` y `api` compilaban cada uno la de la API, más el worker y la web— con Postgres, Redis y la API vieja funcionando, y la máquina se quedó sin memoria (Nginx Proxy Manager dejó de atender). Ahora las compila GitHub y el servidor solo las descarga.

**Qué cambia**

- `.github/workflows/images.yml` («Imágenes Docker (GHCR)»): en cada push a `main` compila `api`, `worker` y `web` y las sube a `ghcr.io/dignitasjota/storageos-<servicio>` con las etiquetas `latest` y `sha-<commit>`. En una PR que toca los Dockerfiles o las dependencias solo compila (sin subir). Usa la caché de GitHub: la primera vez tarda unos 15 min; después, bastante menos.
- La web lleva horneadas las URL públicas: salen de las **variables del repositorio** (Settings → Secrets and variables → Actions → Variables) `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SITE_URL` y `MINIO_PUBLIC_URL` (ya creadas: `https://api.trasteros.pro`, `https://trasteros.pro`, `https://files.trasteros.pro`). Las de Portainer con esos nombres ya no se usan para compilar (el API sigue usando su `MINIO_PUBLIC_URL`).
- `docker-compose.portainer.yml`: `api`, `worker`, `web`, `migrate` y `bootstrap` usan `image:` (sin `build:`) con `pull_policy: always`. Variable opcional del stack `IMAGE_TAG` (vacía = `latest`; `sha-<commit>` para volver a una versión).
- `deploy.yml` ya no se lanza con cada push: espera a que las imágenes terminen bien.
- Al compilar, la web pide a la API de producción los datos de la portada, `/precios`, el blog y los textos legales. Esas llamadas tienen ahora un límite de 8 s (`serverApiTimeout` en `apps/web/src/lib/server-api.ts`): con la API caída, la primera compilación en GitHub fallaba (Next da 60 s por página) y no se podía desplegar el arreglo. Si no responde, la página se genera al visitarla con los datos de respaldo y se refresca sola.

**Pasos (una sola vez), en este orden**

1. Fusionar la PR. En GitHub → **Actions** → «Imágenes Docker (GHCR)», esperar a que las tres imágenes salgan en verde.
2. Hacer **públicas** las tres imágenes (no llevan secretos: solo el código compilado, y el repositorio ya es público): github.com/dignitasjota → **Packages** → `storageos-api` → **Package settings** → **Change visibility** → Public. Lo mismo con `storageos-worker` y `storageos-web`. (Si se prefieren privadas: token de GitHub con `read:packages` y, en Portainer → Registries, un registro `ghcr.io` con ese token.)
3. Con el servidor recuperado (ver «Si se vuelve a quedar sin memoria»), en Portainer → el stack → **Pull and redeploy** con **Re-pull image** marcado. Descarga las imágenes, aplica las migraciones pendientes (`migrate`) y arranca. Tarda unos minutos.
4. Opcional: el webhook de §6C para que cada fusión se despliegue sola.
5. Limpiar lo que dejaron las compilaciones antiguas: `docker builder prune -af` (por SSH) y, en Portainer → Images, las imágenes `storageos-prod-*` sin uso.

**Si se vuelve a quedar sin memoria** (la web no responde durante un despliegue): por SSH, `free -h`, `df -h /` y `ps aux --sort=-%mem | head`; cortar la compilación con `pkill -f "next build"; pkill -f "nest build"` o, si no basta, `systemctl restart docker` (los datos de Postgres están en volúmenes); si el SSH no responde, reiniciar desde la consola de Hetzner. Comprobar que hay swap (`swapon --show`, §1.6).

## 125. Reserva online: la primera factura se emite al cobrarse (2026-11-12)

Hasta ahora, al firmar una reserva online se emitía la factura del primer pago; si el inquilino no pagaba en 72 h, la reserva se cancelaba y la factura se anulaba con una rectificativa (dos facturas en los libros por cada reserva abandonada). Ahora el contrato entra en vigor con el primer pago y la factura se emite al cobrarlo (devengo del pago anticipado, art. 75.Dos LIVA; arts. 2.1 y 11 del Reglamento de facturación).

**Qué cambia**

- Migración `20270113100000_invoice_issue_on_payment` (`invoices.issue_on_payment` + índice parcial). Se aplica sola con `migrate`.
- Al firmar por enlace una reserva online (web, área de clientes, WhatsApp o reserva anticipada), la primera factura queda como borrador «Pendiente de pago»: importes fijados, sin número ni registro Veri\*Factu. A 0 € (cupón) se emite y queda pagada como antes. Un contrato del panel enviado a firmar sigue emitiéndola al firmar.
- Se emite al cobrarse: tarjeta o Bizum (Redsys, Stripe), «Registrar cobro» en el panel (transferencia, efectivo, TPV) o, si el inquilino eligió domiciliar, al firmar el mandato (la remesa necesita el número). Antes de mandar al TPV se comprueba que se podrá emitir. Si la emisión falla después de cobrar, el cobro queda guardado y llega el aviso «Cobro recibido sin factura emitida»: al pulsar «Emitir» queda pagada.
- Si la reserva caduca sin pagar, el borrador se anula: no gasta número ni hace rectificativa, y no sale en la exportación para la asesoría.
- El contrato de la reserva online lleva la línea «Entrada en vigor: con el primer pago…» y las Condiciones Generales de Contratación por defecto, dos párrafos nuevos (§4 y §6). **Los tenants con condiciones generales propias deben añadirlos a mano.** Cambiar el texto genera una versión nueva de las condiciones: quien estuviera firmando justo en el despliegue verá «las condiciones han cambiado» y tendrá que recargar.
- Transferencia: el concepto pasa a ser el número de contrato (la factura aún no tiene número).
- Quien empezó una reserva y no llegó a firmar: a los 30 días se anonimiza su ficha y se retira el borrador del contrato (tarea diaria de limpieza). El contacto sigue en Leads.
- Las reservas firmadas antes del despliegue siguen con su factura ya emitida.

**Pendiente de la asesoría** (consultadas el 12-11): conformidad con emitir al cobrar, la fianza retenida por un servicio (limpieza, vaciado) y el depósito de fianzas de trasteros en la comunidad autónoma.

## 126. Revisión de Gastos y Fiscalidad: arreglos (2026-11-13)

Migración `20270114100000_expenses_fiscal_review` (se aplica sola):

- La referencia de los gastos sincronizados de Google o Meta Ads pasa a ser única por empresa (antes, entre todas: a la segunda empresa con el mismo id de campaña le fallaba la sincronización).
- `expenses.recurring_expense_id`: de qué plantilla sale cada gasto generado.
- `invoices.customer_name_snapshot`, `customer_tax_id_snapshot` y `customer_address_snapshot`: los datos del cliente al emitir. Las ya emitidas se rellenan con los datos que tiene hoy la ficha (los mejores que hay); las nuevas, al emitirse. El libro de IVA, el 347 y las exportaciones los usan, así no cambian si se edita o se anonimiza la ficha.

**Gastos**

- La cuenta de resultados va sin IVA y con las mismas reglas que el Resumen (una sustitutiva cuenta la diferencia, los abonos restan); cada factura va al local de su contrato, al suyo propio o al de su venta; el cobrado se cuenta por días en la hora del negocio. Sin permiso de facturas o de cobros, esas columnas no salen.
- Alcance por local en todo (lista, total, alta, edición, borrado, cuenta de resultados y recurrentes). Quien solo ve unos locales no apunta gastos de toda la empresa (403 `facility_required`).
- El local y el canal de marketing tienen que ser de la empresa (400 `facility_not_found` / `marketing_channel_not_found`). El canal se quita si el gasto deja de ser de Marketing.
- Fechas, local, categoría e importe validados (400 en vez de 500). Importe máximo 99.999.999,99 €.
- Recurrentes: cada plantilla se reserva antes de crear su gasto (dos «Generar ahora» a la vez ya no duplican), el mes va en la hora del negocio y una empresa dada de baja deja de generarlos.
- Los gastos de Google o Meta Ads se ven como tales y no se editan ni se borran a mano (409 `expense_synced`).
- `GET /expenses/total` (número e importe de lo filtrado). Pantalla: errores visibles, periodo hasta fin de mes, selector de fecha propio, buscador, notas y origen.

**Fiscalidad**

- Solo para quien ve todos los locales (403 `fiscal_requires_all_facilities`; sale del menú para el resto).
- Exportación para la asesoría: la factura anulada por error sale con importe 0 y «Anulada por error»; el cobro devuelto por el banco sale en positivo en su fecha y en negativo en la de la devolución; la fianza devuelta por el cobro no se repite al liquidarla y no se devuelve una que no se cobró.
- Modelo 347 por NIF (dos fichas con el mismo NIF suman juntas).
- Trimestre del 303 validado (400 `invalid_quarter`). CSV del 303 y avisos de error en las cuatro pestañas.

## 127. Gastos: proveedores, desglose de IVA, justificantes, pago y cuenta de resultados (2026-11-13)

Migración `20270115100000_expenses_features` (se aplica sola). Tablas nuevas con RLS: `expense_suppliers` (proveedores), `expense_categories` (categorías propias) y `expense_budgets` (presupuesto mensual por categoría).

**`expenses`**

- proveedor (`supplier_id`), NIF y número de factura;
- desglose: base, tipo y cuota de IVA, si el IVA se deduce, retención con su modelo (111 o 115) y total a pagar;
- justificante (`receipt_*`);
- pago: estado, fecha, forma, vencimiento y la salida de caja (`cash_movement_id`).

Los gastos que ya había se dan por pagados el día del gasto.

**`recurring_expenses`**

- frecuencia (cada mes, trimestre o año), mes de inicio y fecha de fin;
- proveedor, desglose y forma de pago.

Las plantillas que ya había empiezan el mes en que se crearon.

**Nada que configurar**

- `amount` sigue siendo lo que cuesta el gasto: la base más el IVA que no se deduce. Sin desglose, el importe. Así no cambian el Resumen, Marketing ni las liquidaciones de propietarios.
- El justificante va al bucket privado `uploads` (`<tenant>/expenses/…`). Los que se suben y no se guardan se borran a las 24 h en la limpieza diaria.
- Leer un justificante con IA solo funciona con el asistente IA en el plan y gasta una consulta del mes. Con `AI_PROVIDER=stub`, devuelve un ejemplo.
- Un gasto pagado en efectivo apunta una salida en la caja del día (tipo `expense_payment`). Si ese día ya está cerrado, avisa y no la apunta. Esa salida no se puede quitar desde la caja: se quita marcando el gasto como pendiente o borrándolo.
- Los gastos por pagar que vencen esta semana salen en «Hoy» y en el resumen del día por correo.

## 128. Fiscalidad: libros, 303 completo, 347, retenciones, cierre del trimestre y asesoría (2026-11-13)

Migración `20270116100000_fiscal_features` (se aplica sola):

- tabla `fiscal_period_closures` con RLS: cierre de un trimestre con la foto de sus cifras, quién lo cerró y, si se reabre, quién, cuándo y por qué. Un cierre vigente por trimestre;
- en `tenants`: `accountant_email`, `accountant_report_frequency` (`off`, `monthly` o `quarterly`; por defecto `off`) y `accountant_report_last_period`.

**Qué cambia**

- **Modelo 303**: resta el IVA deducible de los gastos desglosados y da el resultado. Los gastos sin desglosar no restan, y se avisa.
- **Modelo 347**: añade los proveedores (sin los gastos con retención, que van al 190 o al 180), lo cobrado en efectivo de cada cliente y quién pasa del umbral sin NIF.
- **Pestañas nuevas**: libro de facturas recibidas y retenciones del trimestre (111 profesionales, 115 alquiler y las que te practican tus inquilinos empresa).
- **«Antes de presentar»** avisa de:
  - facturas completas sin NIF;
  - saltos de numeración;
  - borradores del trimestre;
  - rechazos de la AEAT;
  - gastos sin desglosar, sin NIF del proveedor o sin justificante.
- **Cerrar el trimestre** (cuando ya ha terminado): guarda las cifras y, hasta reabrirlo, devuelve 409 `fiscal_period_closed` en estos casos:
  - crear, editar las cifras o borrar gastos de ese trimestre (las notas y el pago sí se pueden cambiar);
  - importar gastos con esa fecha;
  - generar recurrentes con esa fecha;
  - anular por error sus facturas.

  Solo el propietario lo reabre (`billing:configure`).

- **La exportación para la asesoría** lleva una hoja «Gastos» (también en la de la plataforma, con los gastos del negocio propio).
- **Envío a la asesoría**: correo con un enlace al Excel que dura 60 días. Se envía a mano o cada mes o trimestre (cron `fiscal.accountant-report` a las 08:00, hora de Madrid, desde el día 5 del mes o del trimestre siguiente).
  - El Excel va al bucket privado `reports` (`<tenant>/accountant/…`) y se borra a los 61 días en la limpieza diaria.
  - El enlace va firmado con una clave derivada de `MASTER_ENCRYPTION_KEY`. No necesita variables nuevas.
- **Anonimizar** un tenant quita el email de la asesoría.

**Nada que configurar.** Las cifras son un borrador para presentar: conviene que la asesoría revise el primer trimestre.

## 129. Facturas y justificantes que no se llegan a cobrar (2026-11-13)

Sin migración ni variables nuevas. Objetivo: que quien no paga no deje facturas ni rectificativas por medio.

- **Justificante de fianza**: «Anular» ya funciona en uno sin cobrar (antes la vista previa lo bloqueaba) y no hace rectificativa, porque no es una factura.
- **Cancelar un contrato** anula sus borradores (también la primera factura que esperaba al pago) y la fianza sin cobrar. Las facturas emitidas no se tocan.
- **Se emiten al cobrarse** (sin número ni Veri\*Factu hasta que entra el dinero; si no se paga, se anulan sin rectificativa):
  - la fianza de una reserva online;
  - la primera factura de un **contrato del panel firmado por enlace**. Funciona como la reserva online: tiene 72 h desde la firma para pagar y, si no paga, el contrato se cancela solo y el trastero se libera. Antes se emitía al firmar;
  - la señal de una reserva. Si la reserva se convierte en contrato con la señal sin cobrar, la señal se anula: cobra el contrato;
  - la tienda y el pase nocturno del área de clientes. Si el cobro queda en curso (adeudo SEPA), se emite al momento, porque la venta se entrega.
- **Lista de facturas**: botón «Ocultar canceladas», marcado de inicio y recordado en el navegador. Esconde los borradores descartados y los justificantes anulados. Las facturas anuladas (por error o con rectificativa) se siguen viendo.

Los documentos que ya estaban emitidos antes de este cambio siguen como estaban.

## 130. Emails mal escritos y rebotes temporales (2026-11-13)

Migración `20270117100000_email_delivery_checks` (se aplica sola). Sin variables nuevas.

- **Al escribir un email** (reserva online, contacto de la web, landings, chat, widget, registro, portal y altas del panel) sale «¿Querías decir …@gmail.com? Corregir» si el dominio parece mal escrito.
- **Rebote temporal** (Brevo «Soft bounce», Resend `Transient`): el correo queda como rebotado en Comunicaciones con «Rebote temporal: …» y el equipo recibe un aviso (con el email corregido si parece una errata). No bloquea la dirección: si el reintento llega, pasa a entregado.
- **Ficha del inquilino**: «Problema con su email» va encima de las pestañas, con su último correo sin entregar y «Cambiar el email».
- **Correo saliente** (panel admin) dice cuándo llegó el último aviso de Brevo y de Resend.

**Pasos a mano para que funcione:**

1. En Portainer, `EMAIL_WEBHOOK_TOKEN` con un valor aleatorio largo (si no está ya).
2. En Brevo → Transactional → Settings → Webhook: la dirección que enseña Correo saliente (`…/webhooks/email-events/brevo?token=<EMAIL_WEBHOOK_TOKEN>`) con los eventos Delivered, **Soft bounce**, Hard bounce, Invalid email, Blocked, Error y Spam.
3. Comprobar en Correo saliente que aparece «Último aviso recibido» tras enviar algún correo.

## 131. Contratos pendientes de firmar en el área de clientes (2026-11-13)

Sin migración ni variables nuevas.

- El área de clientes enseña en Inicio y en Contratos la tarjeta **«Pendiente de firmar»**. Recoge los contratos que se le enviaron para firmar, o la reserva online que no llegó a firmar, con el plazo hasta el que se le guarda el trastero.
- **«Firmar»** abre la firma con un enlace nuevo, aunque el del correo haya caducado o se haya sustituido. El enlace anterior deja de valer.
- Los borradores que el equipo aún está preparando (sin enviar a firmar) no salen.

## 132. Condiciones específicas de cada contrato (2026-11-14)

Migración `20270118100000_contract_specific_conditions` (`contracts.specific_conditions`, se aplica sola). Sin variables nuevas.

- En el alta del contrato (paso 3) y en «Editar» del borrador hay un campo **«Condiciones específicas de este contrato»**. Por ejemplo: «Si el local no está abierto el 1 de marzo, el inquilino puede cancelar sin coste».
- Van en el texto que firma el inquilino, después de las condiciones generales («Condiciones específicas de este contrato:»). Por eso cuentan en la huella de la firma y salen en el PDF y en el área de clientes. Se ven en la tarjeta «Condiciones» de la ficha.
- **Solo se cambian en borrador.** Tras la firma, `PATCH /contracts/:id` responde 400 `contract_not_draft` («añade un anexo»).
- La app no aplica la condición sola: si se cumple, la cancelación sin coste se hace desde el panel, como cualquier otra.

## 133. Anexos a un contrato firmado (2026-11-14)

Migración `20270119100000_contract_annexes` (tabla `contract_annexes` con RLS, se aplica sola). Sin variables nuevas.

- **Panel**: ficha del contrato → pestaña «Firma» → **«Anexos»** → «Nuevo anexo» (asunto y texto). Solo en contratos firmados; en un borrador, las condiciones van en el propio contrato (§132).
  - El inquilino recibe un correo para firmarlo, en su idioma. El enlace vale 14 días.
  - Mientras está pendiente se puede **reenviar** (enlace nuevo; el anterior deja de valer) o **cancelar**.
  - Firmado, se ve la firma con la IP, el navegador y la huella del texto, y se descarga en PDF. El equipo recibe un aviso y queda en el historial del contrato.
- **Área de clientes**: el anexo pendiente sale en «Pendiente de firmar» con «Firmar». Firmado, sale en «Anexos de tus contratos» con su PDF.
- **Firma**: página `/sign/annex/<token>` (también con dominio propio). Se firma dibujando o escribiendo el nombre. El texto se congela al crear el anexo; para corregirlo hay que cancelarlo y crear otro.
- **RGPD**: la exportación de datos del inquilino incluye sus anexos y anonimizar quita la IP, el navegador y el email. El vaciado de datos de prueba los borra.
- El PDF se genera la primera vez que se pide y se guarda en el bucket `uploads` (`<tenant>/contracts/<contrato>/annexes/<anexo>.pdf`).

## 134. Revisión de Subidas de precio y Renovaciones (2026-11-14)

Migración `20270120100000_rent_increases_review` (se aplica sola): `tenants.rent_increase_notice_days` (30), `rent_increases.cancelled_at` y, en `rent_increase_items`, la fecha de cada contrato (`effective_date`, rellenada con la de su tanda) y la constancia del aviso (`notice_status`, `notice_communication_id`, `notice_sent_at`). Sin variables nuevas.

**Qué cambia para el negocio**

- Las subidas empiezan siempre un día 1 y con el preaviso de la política (30 días por defecto; se cambia en Subidas de precio → Política). No se puede elegir una fecha anterior.
- Quedan fuera los contratos con la baja pedida, los que terminan antes, las viviendas (van por la actualización anual), los que ya tienen otro cambio de cuota programado y lo que excluye la política. La pantalla dice cuántos y por qué, y avisa si alguno ya tuvo una subida en los últimos 12 meses.
- Quien paga por adelantado cambia al empezar su siguiente periodo.
- El aviso al inquilino lleva la cuota con IVA y su descuento, va en su idioma, queda en su ficha y le recuerda que puede darse de baja antes sin preaviso. Si se cancela la subida, se le avisa.
- Al llegar la fecha, un contrato cuya cuota cambió desde el aviso o que pidió la baja no se toca; el equipo recibe un aviso.
- **Horarios**: las cuotas programadas se aplican a las 00:05 de Madrid (`contracts.scheduled-changes`) y las subidas a las 00:10 (`rent-increases.apply`), antes de la facturación (02:00 UTC). La factura del mes sale con la cuota nueva aunque ese proceso no haya corrido.
- **Actualización anual**: se programa para su aniversario y avisa al inquilino; no se pierde a los 60 días.
- **Renovar**: un contrato sin fecha de fin no se renueva; con cuota nueva sale un solo correo; un doble clic ya no renueva dos veces.
- **Renovaciones** enseña también los contratos vencidos que siguen abiertos.
- Los cambios de cuota próximos salen en «Hoy», en el calendario, en la ficha del contrato y en el área de clientes.

**Antes de desplegar**: las subidas ya programadas siguen con su fecha aunque no sea día 1 ni respete el nuevo preaviso (se avisó con las reglas anteriores).

## 135. Cartera: mejoras de Subidas de precio y Renovaciones (2026-11-14)

Migración `20270121100000_portfolio_features` (se aplica sola): en `contracts`, `rent_increase_exempt_until`/`rent_increase_exempt_reason` («no subir hasta…») y `anniversary_update_pct` (% propio de la actualización anual); `tenants.rent_increase_notice_template` (texto propio del aviso) y, en `contract_annexes`, `action`/`action_applied_at`/`action_error` (lo que hace un anexo al firmarse). Sin variables nuevas.

**Qué cambia para el negocio**

- **Subidas en cuatro pasos**: a quién, cuánto y desde cuándo, repasar la lista (se puede desmarcar a cualquiera) y ver el correo exacto que le llega a cada inquilino antes de enviarlo.
- **Hasta el precio de tarifa**: tercera forma de subir; cada inquilino sube hasta el precio actual de su trastero, sin pasar del % que se ponga. Quien ya paga la tarifa no entra.
- **Texto del aviso** editable (español e inglés, con variables). La frase de que puede darse de baja antes sin preaviso se añade siempre.
- **Ficha de cada subida**: si el aviso se entregó o rebotó, reenviarlo, quitar a un contrato (se le dice que queda anulada) y, cuando ya se ha aplicado, lo que se cobra de más, lo facturado y quién se fue tras el aviso.
- **Renovaciones**: 30, 60, 90 días o vencidos, con cuota, antigüedad, deuda, teléfono y riesgo de baja, y CSV. **Oferta de renovación**: el inquilino la firma como anexo (correo o área de clientes) y el contrato se renueva solo; si entretanto cambió, no se aplica y se avisa al equipo.
- **Aviso de prórroga**: 30 días antes de que un contrato con renovación automática se prorrogue, el inquilino recibe la fecha y hasta cuándo puede darse de baja (se apaga en Configuración → Correo).
- **Cuotas previstas** (Cartera): todos los cambios de cuota que vienen, de dónde salen y cuánto suman.
- **Ficha del contrato → Cobro y condiciones → Cuota**: historial de la cuota con lo previsto, «no subir hasta…» y % propio de la actualización anual.

## 136. Revisión de Operaciones diarias (2026-11-14)

Migración `20270122100000_daily_ops_review` (se aplica sola): `incidents.visible_to_customer` (las que reportó el inquilino desde el área de clientes quedan visibles) y `business_reminders.anchor_day` (el día del mes de un vencimiento que se repite, relleno con el de su fecha). Sin variables nuevas.

**Qué cambia para el negocio**

- **Tareas**: una tarea abierta se puede dar por hecha sin pasar por «En curso», y una hecha o cancelada se puede reabrir. Desde la ficha se edita (también quitar la fecha) y se borra. El responsable tiene que estar activo y el trastero ser del local elegido (si solo se elige el trastero, la tarea toma su local). Dos personas marcando puntos de la misma ronda ya no se pisan.
- **Tareas automáticas**: solo las cambia quien ve todos los locales. «Llamar para renovar» sale otra vez en cada vencimiento (antes, una sola vez por contrato).
- **Incidencias**: el inquilino solo ve en su área de clientes las que reportó él y las que el equipo marque «Visible para el inquilino»; las notas internas sobre él ya no le salen. Cuando se cierran ve la respuesta y la fecha. Las que reporta se enlazan a su contrato si tiene uno solo. Al resolver o descartar se pide qué se ha hecho. Desde la ficha se edita la gravedad, el responsable, el local, el trastero y si la ve el inquilino. «Abrir incidencia» desde un punto de una ronda no crea dos. El aviso de una incidencia abre su ficha y el contador del menú cuenta los locales de cada persona.
- **Mantenimiento**: un plan con fecha de inicio pasada empieza hoy (sin tareas ya vencidas); cambiar el título u otro dato que no sea la frecuencia no mueve la próxima fecha; al reactivar un plan sigue desde hoy. «Generar ahora» crea ya la siguiente tarea (no adelanta otra si la anterior sigue abierta). Se elige el responsable y le llega un aviso con cada tarea. Las fechas van en la zona horaria del negocio.
- **Calendario**: cada tipo de evento sale solo a quien puede ver su apartado (tareas, contratos, reservas, vencimientos). Las tareas borradas ya no salen, un contrato con renovación automática sale como «Se prorroga» y los planes de mantenimiento enseñan todas sus repeticiones del mes. «+N más» abre la lista del día.
- **Vencimientos**: un doble clic en «Hecho» ya no apunta dos gastos; uno del día 31 vuelve al 31 después de febrero; guardar otro dato no quita el «pospuesto»; una plantilla no se añade dos veces; uno hecho por error se puede reabrir, y todo queda en el registro de actividad. El resumen semanal y el enlace del calendario solo los cambia quien ve todos los locales.

**Antes de desplegar**: las incidencias que el equipo creó con un inquilino dejan de verse en su área de clientes; si alguna debe verla, se marca «Visible para el inquilino» en su ficha.

## 137. Operaciones diarias: mejoras (2026-11-14)

Migración `20270123100000_daily_ops_features` (se aplica sola): `tasks.photos`, en `maintenance_plans` `lead_days`/`estimated_cost`/`supplier_id`, en `incidents` `category`/`photos`/`response_due_at`/`first_response_at`/`cost`/`expense_id`/`insurance_claim_*`, `tenants.incident_response_hours` y `business_reminders.attachments`. Los planes semanales pasan a «cada 1 semana» (antes «cada N» no contaba en los semanales). Las incidencias abiertas que ya no estaban «reportadas» cuentan como respondidas. Sin variables nuevas.

**Qué cambia para el negocio**

- **Tareas**: vistas de pendientes (atrasadas, hoy, esta semana, sin fecha), fotos y documentos, «Apuntar el gasto» (con el coste y el proveedor del plan de mantenimiento) y el número de «mis tareas» atrasadas o de hoy en el menú.
- **Mantenimiento**: cada N semanas, «el último día del mes», crear la tarea unos días antes, coste previsto y proveedor, historial de cada plan (hechas a tiempo, atrasadas) y «Copiar a otros locales».
- **Calendario**: filtrar por tipo (se recuerda), «+» en cada día para crear una tarea, facturas que vencen y documentos de los locales que caducan. El enlace del calendario de Vencimientos puede llevar también las tareas y las entradas y salidas de inquilinos.
- **Vencimientos**: deshacer el último «hecho» (vuelve a su fecha y borra el gasto si se puede), documentos (contrato, póliza…), crear una tarea, previsión de 12 meses con lo que suman, filtros y el número de los que tocan en el menú.
- **Incidencias**: tipo (daños, agua, cerradura…), plazo de la primera respuesta según la gravedad (Incidencias → Plazos; las que se pasan salen «Fuera de plazo»), resolución obligatoria al cerrar, fotos (también las que sube el inquilino al reportar, eligiendo su trastero), responder al inquilino por su chat, tarea de reparación, coste y gasto, parte al seguro e informe por tipo, gravedad y local.
- **RGPD**: anonimizar a un inquilino borra las fotos de sus incidencias.
- **Menú**: los números de los subapartados (Incidencias, Tareas, Vencimientos…) salen en su fila; antes caían una fila más abajo.

## 138. Revisión de Leads, Seguimientos y Oportunidades (2026-11-15)

Migración `20270124100000_leads_review` (se aplica sola): `leads.booked_at` y `leads.returned_at`, `tenants.lead_retention_months` (12), `customer_offers.metadata`. Al aplicarla:

- los contactos «ganados» por una reserva online que nunca se firmó vuelven a «Cualificado»;
- los seguimientos pendientes de contactos perdidos o borrados y de inquilinos borrados se cancelan.

Sin variables nuevas. Cron nuevo `leads.retention` (04:40, en el API).

**Qué cambia para el negocio**

- **Reserva online**:
  - el contacto se gana al firmar (antes, al reservar). Si la reserva caduca, vuelve a abierto con una nota y su responsable recibe un aviso para llamarle;
  - el contacto conserva su primer origen: el de un presupuesto o el de otra visita se guardan aparte;
  - dejar el email en la reserva ya no crea un contacto repetido.
- **Locales**: quien solo ve unos locales ve los contactos de sus locales y los que no eligieron local. Lo mismo en Seguimientos, «Hoy», Duplicados y tiempos de respuesta, y los seguimientos de inquilinos de otros locales dejan de verse.
- **Bajas comerciales**: se mantienen al convertir en cliente y al fusionar duplicados.
- **Conversión**: el doble clic en «A cliente» crea un solo inquilino. Convertir lanza las automatizaciones de alta y borra el motivo de pérdida.
- **Contactos repetidos**:
  - el teléfono se compara por sus cifras («600 555 444» es «+34600555444»);
  - quien vuelve a escribir avisa a su responsable y sale marcado en la tarjeta.
- **Responsable** visible y editable en la ficha, con filtro «Solo los míos». Los avisos de reparto y de «sin atender» van a esa persona.
- **Tiempos de respuesta**:
  - la primera respuesta no se pisa;
  - no se admite una llamada con fecha futura;
  - responder por WhatsApp o por el chat de la web cuenta como atendido;
  - las reservas online no cuentan.
- **Ficha del lead**:
  - se pueden vaciar campos;
  - «Borrar» elimina sus datos (nombre, email, teléfono, mensajes, notas, seguimientos y conversaciones);
  - las fases que ofrece son solo las permitidas.
- **Datos de los perdidos**: los contactos perdidos sin actividad en 12 meses se anonimizan solos (plazo en Leads → Atención).
- **Oportunidades**:
  - «Ha tenido facturas vencidas» solo si las tuvo de verdad;
  - fuera el inquilino de prueba;
  - no se manda dos veces la misma propuesta;
  - lo enviado por WhatsApp queda registrado;
  - el pase nocturno no suma al potencial mensual;
  - «Me interesa» crea un seguimiento para quien la propuso.
- **Errores 500**: se acabaron los de filtros y fechas imposibles (también en el formulario público), y los datos de otra empresa se rechazan.

## 139. Leads, Seguimientos y Oportunidades: mejoras (2026-11-15)

Migración `20270125100000_leads_features` (se aplica sola):

- en `leads`: `reply_token`, `nurture_step` y `nurture_last_at`;
- en `tenants`: `lead_nurture_enabled` (apagado), `lead_use_business_hours` (apagado) y `lead_quote_reminder_days` (3);
- en `lead_followups` y `customer_followups`: `assigned_to_user_id` y `outcome`;
- tablas nuevas `lead_quotes`, `lead_visits` y `opportunity_dismissals`, con RLS.

Sin variables nuevas. Las respuestas por correo de los contactos usan el mismo `INBOUND_EMAIL_DOMAIN` que la mensajería (§100); sin él, responden al correo del negocio como hasta ahora. Cron nuevo `leads.automations` (cada hora, minuto 25, en el API): correos automáticos, recordatorio de presupuestos y recordatorio de visitas. Cada envío se reserva, así que varias réplicas no lo duplican.

**Qué cambia para el negocio**

- **Leads**:
  - filtros por origen, local, responsable y fecha de llegada, buscador, vista de lista y CSV;
  - cada columna dice cuántos contactos tiene y cuánto sumarían al mes;
  - **Informe** (`/leads/report`): de los que llegaron en el periodo, cuántos se atendieron, se cualificaron y se ganaron, por origen, responsable y local;
  - **Importar** contactos desde CSV o Excel (`/leads/import`). Los importados no reciben correos automáticos ni se reparten.
- **Ficha del contacto**:
  - **cronología** con todo lo que ha pasado: correos con su entrega, respuestas, WhatsApp, chat de la web, actividad, presupuestos, visitas, seguimientos y cambios de fase;
  - **visitas al local**: salen en el calendario, el contacto recibe un recordatorio el día antes y, al marcar «Vino», queda un seguimiento para el día siguiente;
  - **presupuestos**:
    - historial de los enviados;
    - se pueden mandar por WhatsApp desde el móvil (queda registrado);
    - crean un seguimiento para llamarle;
    - opcionalmente, recordatorio por correo a los N días si no reserva;
  - «Hacerle el contrato» (lo pasa a inquilino y abre el asistente con su local y tamaño) y «Lista de espera».
- **Respuestas por correo**: lo que un contacto contesta a nuestros correos vuelve a su ficha y avisa a su responsable.
- **Correos automáticos** (opcional, Leads → Atención): a los contactos de la web, los tamaños y precios al llegar, «¿te ayudamos?» a los 2 días y el último a los 7. Se paran en cuanto alguien del equipo le atiende, reserva o se da de baja; el 2.º y el 3.º solo a quien aceptó recibir ofertas.
- **Horario de atención** (opcional): el plazo de «sin atender» solo corre en el horario de Configuración → Mensajes.
- **Seguimientos**:
  - bandeja única de inquilinos y contactos, con pestañas Hoy, Atrasados, Próximos y Hechos y «Solo los míos»;
  - responsable, posponer, editar y crear desde la bandeja;
  - al marcarlo hecho se anota qué pasó (queda en la ficha) y se puede dejar el siguiente;
  - número en el menú con los de hoy y los atrasados.
- **Oportunidades**:
  - tipos nuevos: renovar (contratos que terminan en 60 días sin renovación automática), pagar el año por adelantado, completar sus datos, reseña en Google (a quien puntuó 9 o 10), recomendar y un trastero más pequeño para quien ha pedido la baja;
  - posponer 30 o 90 días o no volver a sugerir, y recuperarlas;
  - primero quien dijo «Me interesa», con número en el menú;
  - proponer a varios a la vez por correo;
  - **Resultados**: cuántas se propusieron, se vieron y se contrataron, y el ingreso nuevo;
  - filtro por local, buscador y CSV.

**Tras desplegar**: revisar en Leads → Atención si se quieren los correos automáticos y el plazo del recordatorio de presupuestos (3 días por defecto).

## 140. Ampliar el plazo para firmar y pagar (2026-11-15)

Sin migración ni variables nuevas.

En la pestaña **Firma** de un contrato con el trastero reservado (reserva online, o contrato enviado por enlace y firmado sin pagar) aparece **«Ampliar plazo»**:

- **+1, +3 o +7 días**, o hasta una fecha (fin de ese día en la hora del local);
- como mucho **30 días** desde la reserva o la firma;
- con motivo opcional, que queda en el historial del contrato;
- se puede ampliar también cuando el plazo ya ha vencido, mientras la reserva no se haya cancelado.

Mientras dure, el trastero sigue reservado y la reserva no se cancela. Opcionalmente, el inquilino recibe el correo «Te guardamos el trastero hasta el…» con el enlace para firmar (si aún no ha firmado, el enlace vale al menos hasta el plazo nuevo) o para pagar. Ese correo cuenta como el recordatorio automático, para no mandarle otro enseguida.

Los contratos firmados en el local no tienen plazo: no caducan y no se pueden ampliar.

## 141. Revisión de Campañas y Comunicaciones: arreglos (2026-11-16)

Migración `20270126100000_campaigns_review` (se aplica sola al arrancar el API):

- `campaigns.facility_scope` (locales de quien creó la campaña; vacío = toda la empresa) y `campaigns.results_snapshot` (resultados guardados antes de que la limpieza borre los envíos);
- libera las reservas del win-back de los últimos 90 días que no tienen correo (las dejó una variable mal escrita: esos ex-clientes vuelven a poder recibirlo);
- tapa con `••••` el código de los enlaces que dan acceso (firmar un contrato o un anexo, una domiciliación, una valoración, descargar una factura, `?token=`) en los envíos ya salidos del historial.

Sin variables nuevas. Lo que cambia:

- **Textos**: una variable sin cerrar, que no existe o de otra audiencia se rechaza al guardar la campaña, la plantilla o el win-back (400 `invalid_template_text`). Antes la campaña quedaba «Enviada · 0» y el win-back marcaba al ex-cliente como avisado sin escribirle.
- **Alcance por local**: quien solo ve unos locales solo ve en Comunicaciones los envíos de sus inquilinos y contactos, y sus campañas solo llegan a quien ha tenido contrato en ellos (o a los contactos de sus locales). El win-back es de toda la empresa: lo cambian propietario y gestor sin alcance.
- **Historial**: los enlaces con código se guardan tapados; el correo sale completo.
- **Correo de la campaña**: el destinatario ve la dirección que escribió el negocio; el seguimiento del clic va por debajo.
- **Programar** es un solo paso. Un borrador con la fecha pasada avisa de que no salió. No se crea una campaña con fecha pasada ni se envía a nadie (400 `campaign_no_recipients`).
- **Baja de las comunicaciones comerciales por email**: darse de baja (enlace del correo, ficha, área de clientes, queja de spam) vale para todas las fichas con esa dirección. La fusión de inquilinos conserva la baja. Cada dirección recibe la campaña una vez. La baja se cuenta en la última campaña recibida antes de darse de baja, no en todas.
- **Win-back**: nunca a quien se fue debiendo (facturas vencidas o expediente de impago no cobrado) ni a una reserva online que caducó sin pagar; «Enviar ahora» dice a cuántos escribirá y queda en el registro; el segundo aviso se salta si el cupón está agotado.
- **Envíos atascados**: los que llevan 30 minutos pendientes sin trabajo en la cola se vuelven a encolar (cron `communications.requeue-stuck`, cada 10 minutos, en el worker).
- **Avisos**: los rebotes de una campaña dan un aviso al día por campaña, no uno por correo.
- Campañas: ficha con el texto, cambiar el borrador, duplicar, borrar y registro de actividad. Comunicaciones: ficha del envío, «Cargar más» sin páginas, tipos y canales en palabras, sin el filtro de SMS, programados con su fecha y filtros mal puestos → 400.

## 142. Campañas y Comunicaciones: mejoras (2026-11-16)

Migración `20270127100000_campaigns_features` (se aplica sola al arrancar el API): `campaigns.subject_en`, `body_text_en`, `coupon_code` y `whatsapp_template`, y las tablas `campaign_segments` (segmentos guardados), `campaign_automations` y `campaign_automation_sends` (campañas automáticas: un envío por destinatario y periodo), las tres con RLS.

Sin variables nuevas. Lo que trae:

- **Formato en los correos**: negrita, enlaces con texto y botón con el color de la marca, desde una barra en el editor (campañas, win-back y automáticas).
- **«Enviarme una prueba»**: el correo de ejemplo llega al usuario que lo prepara.
- **Versión en inglés** para los inquilinos que tienen el idioma en inglés.
- **Cupón** en la campaña, con la variable `{{coupon.code}}` y su uso en los resultados.
- **Programadas**: quién la recibe se decide al salir (entra quien se dé de alta entretanto y no quien se dé de baja). Las programadas antes de este cambio salen como hasta ahora.
- **Filtros finos** (antigüedad, tamaño, sin seguro, contrato que termina, idioma, sin deudores, contactos recientes), «no escribir a quien recibió otra en N días» y **segmentos guardados**.
- **Resultados con dinero**: contratos firmados, cuotas al mes, contactos ganados y usos del cupón en los 30 días siguientes, y quiénes están detrás de cada cifra.
- **Campañas por WhatsApp** con una plantilla aprobada del número del negocio (necesita el extra WhatsApp Business activo y conectado). Quedan en Comunicaciones y en la bandeja de WhatsApp.
- **Campañas automáticas** (apagadas por defecto): aniversario del inquilino (una vez al año, nunca a quien debe dinero) y contactos que no avanzan (una vez, a los N días sin moverse). Cron `campaigns.automations` a las 09:30 en el API.
- **Comunicaciones**: filtro por tipo y por local, cifras arriba, CSV, ver el correo tal como llegó, recorrido del envío, cancelar uno programado y pestaña **«Direcciones con problemas»**.

**Tras desplegar**: en Campañas, revisar si se activan las campañas automáticas y su texto.

## 143. Fianzas tras la respuesta de la asesoría (2026-11-16)

Migración `20270128100000_deposit_service_invoice` (se aplica sola al arrancar el API): `contracts.deposit_service_invoice_id` y `tenants.deposit_registry_storage` (por defecto, no). Sin variables nuevas.

- **Liquidar la fianza**: si te la quedas, en todo o en parte, por un servicio que haces tú (limpieza, vaciado, retirada de enseres), marca «Todo o parte es por un servicio». Se emite una factura con IVA (21 %, incluido en el importe) pagada con la fianza, y se manda a Veri\*Factu si lo tienes activado. Lo que es deuda se aplica a sus facturas; los daños se retienen sin factura.
- **Depósito de las fianzas de trasteros**: Configuración → Plantilla de contrato → «Depositar también las fianzas de los trasteros». Las de vivienda se depositan siempre. Actívalo solo si tu comunidad autónoma lo pide: la ficha del contrato tendrá dónde anotarlo y «Hoy» avisará de las que faltan.

**Tras desplegar**: preguntar en la Generalitat Valenciana si un trastero alquilado tiene que depositar la fianza y, si es así, activar el ajuste.

## 144. Revisión de Fidelización: arreglos (2026-11-16)

Migración `20270129100000_loyalty_review` (se aplica sola al arrancar el API):

- `promotions.announce_on_web`: en cada negocio queda marcada la promoción que su web anunciaba hasta hoy (la más reciente en vigor), para que el aviso no desaparezca;
- `referrals.reward_applied_amount` (lo ya descontado de una recompensa fija);
- los referidos con la recompensa concedida y sin descontar cuyo recomendado no ha pagado nada vuelven a «pendiente»: se concederá con su primer pago;
- `reviews.publish_consent` (permiso del autor para publicar su valoración).

Sin variables nuevas. Lo que cambia:

- **Referidos**: la recompensa se gana cuando el recomendado paga su primera factura, no al firmar. Una recompensa fija mayor que la cuota se reparte entre las facturas siguientes. Con el programa apagado, la reserva online no pide el código.
- **Promociones en la web**: la web solo anuncia las promociones marcadas «En la web», y su código vale en la reserva online (antes se rechazaba). Las demás las aplica el equipo al crear el contrato.
- **Meses gratis** no se combinan con el pago semestral o anual.
- **Promociones y cupones** los crea y cambia quien ve todos los locales. Una promoción ya usada se desactiva, no se borra.
- **Valoraciones**: para publicar una en la web hace falta que su autor marque la casilla al responder (las ya publicadas se quedan). El equipo recibe un aviso de las notas de 0 a 6. Se pueden reenviar y copiar el enlace.

**Tras desplegar**: en Promociones, revisar cuál está marcada «En la web» (si era una promoción interna, desmarcarla).

## 145. Fidelización: mejoras (2026-11-16)

Migración `20270130100000_loyalty_features` (se aplica sola al arrancar el API): columnas nuevas en `promotions`, `coupons`, `referrals`, `reviews` y `tenants`. No cambia nada de lo que ya hay: todo lo nuevo viene apagado.

Sin variables nuevas. Lo que se puede hacer ahora:

- **Promociones**: ponerles duración («20 % los 3 primeros meses»: el contrato vuelve solo a su precio), limitarlas a unos tipos de trastero, a unos locales, a clientes nuevos o a un uso por cliente, editarlas y ver sus resultados.
- **Cupones**: anunciarlos en la web, crear cupones personales de un solo uso (también desde el presupuesto a un contacto) y añadir un cupón al recordatorio de las reservas sin terminar (Cupones → «Reservas sin terminar»).
- **Referidos**: premiar también al recomendado en su primer pago, poner un tope de recompensas por inquilino al año y ver quién recomienda más. Cada inquilino tiene un enlace para compartir, que deja su código puesto en la reserva.
- **Valoraciones**: recordatorio a los 7 días, valoración anual, cifras por periodo y por local, motivo de la baja en la encuesta de salida («Por qué se van» en Analítica → Bajas) y tarea automática al recibir una nota de 0 a 6 (Tareas → Tareas automáticas).

El recordatorio y la valoración anual salen en el repaso diario de valoraciones (worker, 08:00). El descuento de una promoción con duración lo quita el repaso diario de descuentos caducados (worker).

De paso: la factura mensual ya no aplica un descuento con fecha de fin (retención o promoción con duración) a un periodo que empieza cuando ha caducado. Antes, si caducaba el día 1, la factura de ese mes salía todavía con el descuento.

## 146. El primer pago pendiente se ve y se avisa (2026-11-16)

Sin migración ni variables nuevas.

- Al firmar por enlace (reserva online, contrato enviado a firmar desde el panel o trastero adicional del área de clientes) el inquilino recibe un correo con lo que tiene que pagar: el desglose, el total, el plazo y el botón «Pagar ahora». Sustituye al de «Contrato firmado». Se puede apagar en Configuración → Correo («Primer pago pendiente»); entonces sale el de «Contrato firmado» de siempre.
- La factura sigue sin número hasta que se cobra.
- En el panel, la ficha del inquilino enseña ese primer pago: en «Estado de cuenta» (importe y plazo) y en «Historial de pagos».

**Tras desplegar**: a quien haya firmado antes de este cambio y no haya pagado no le llega el correo nuevo; si sigue en plazo, al ampliarle el plazo desde su contrato le llega un correo con lo que tiene que pagar.

## 147. El primer pago en PDF y reenviable desde el panel (2026-11-16)

Sin migración ni variables nuevas. Va después de §146.

- El correo del primer pago lleva un enlace para descargar su detalle en PDF: sin número (la factura se emite al pagar), con el desglose, la fianza, el total y el plazo. Ese mismo enlace, una vez pagado, descarga la factura emitida.
- En el panel, la ficha de la factura del primer pago tiene «Descargar» (el mismo PDF) y «Enviar por correo», que le reenvía lo que tiene que pagar con el PDF y un enlace nuevo para pagar (el del correo anterior deja de valer). Si el plazo ya ha vencido, primero hay que ampliarlo desde el contrato.
- En el área de clientes, el primer pago también tiene su PDF.
- Al ampliar el plazo de un contrato ya firmado, el enlace para pagar dura hasta el plazo nuevo.

**Tras desplegar**: a quien firmó antes de este cambio y no ha pagado, se le puede mandar todo desde la ficha de su factura → «Enviar por correo» (si el plazo ha vencido, ampliarlo antes desde el contrato).

## 148. Marketing: seguridad y atribución sin dobles (2026-11-16)

Migración `20270131100000_marketing_security` (se aplica sola al arrancar el API):

- Google Analytics: una propiedad solo puede estar en un negocio. Si alguna estaba en dos, se queda en el que la conectó antes; el otro pierde la conexión y lo descargado.
- Borra de lo descargado las páginas de firma, que llegaban con el enlace secreto en la dirección.
- Borra las credenciales de anuncios y las conexiones con Google de los negocios ya anonimizados.

Sin variables nuevas. Lo que cambia:

- **Google Analytics**: para conectar la propiedad, el negocio tiene que poner antes el ID de medición de su web («G-…») en Configuración → Marca y SEO, y la propiedad tiene que medir esa web. Las propiedades ya conectadas se comprueban en la siguiente descarga diaria: si no miden la web del negocio, se paran con el motivo.
- **Search Console**: solo el dominio propio verificado del negocio o su dirección en la plataforma (`/s/<identificador>/`). Las ya conectadas que no lo cumplan se paran en la siguiente descarga.
- **Gasto de los anuncios**: Google Ads pasa a la versión v26 de su API y Meta Ads a la v25.0. Las versiones que usábamos (v18 y v21.0) ya no funcionaban, así que la sincronización del gasto fallaba.
- **Tokens fuera de los registros**: el token de Meta va en la cabecera y Sentry (API y worker) ya no guarda tokens en el rastro de las peticiones.
- **Firma del contrato**: el enlace secreto ya no llega a Google Analytics (ni al del negocio ni al de TrasterOS). Tampoco los de invitación o cambio de contraseña.
- **Chat de la web**: topes por IP y día (10 conversaciones nuevas, 3 pasos a una persona y 2 reservas por negocio) y 200 respuestas de la IA por negocio y hora. Pedir una persona sin haber escrito nada ya no avisa al equipo.
- **Canales de marketing**: cada contacto cuenta en un solo canal. Google Ads y Meta Ads solo cuentan el tráfico de sus anuncios (no las visitas desde las búsquedas de Google ni desde las publicaciones de Instagram). Si dos canales recogen el mismo origen, el panel lo avisa.
- **Anonimizar un negocio** borra también sus credenciales de anuncios y sus conexiones con Google Analytics y Search Console.

**Tras desplegar**:

1. En el proyecto de Google Cloud de la cuenta de servicio (la de Search Console y Google Analytics), activar la **Google Analytics Admin API**. Sin ella, conectar Google Analytics da «No se ha podido comprobar la propiedad».
2. Probar la sincronización del gasto de Google Ads con una cuenta real (Marketing → Canales → editar el canal → «Sincronizar gasto ahora»). En las pruebas no se puede llamar a Google.
3. Avisar a los negocios que tengan Google Analytics conectado y no hayan puesto el ID de medición en Marca y SEO: su conexión se parará hasta que lo pongan.
4. Los enlaces de firma que ya llegaron a Google Analytics caducan solos a los pocos días; no hace falta hacer nada.

## 149. Marketing: revisión de fallos medios y menores (2026-11-16)

Migración `20270201100000_marketing_review` (se aplica sola al arrancar el API):

- Chat de la web: horario del equipo por negocio y origen de la visita en cada conversación.
- Canales de marketing: renovación periódica y estado de la sincronización del gasto por canal. Los avisos de renovación ya enviados no se repiten.
- Contratos: copia cifrada del enlace de firma, para que los recordatorios reenvíen el mismo enlace en vez de anularlo.
- Índices nuevos para los informes de Marketing (contactos, visitas y gastos).

Sin variables nuevas. Lo que cambia:

- **Dinero según permisos**: en Marketing, quien no tiene permiso para ver gastos no ve el gasto ni los costes, y quien no ve facturas y cobros no ve lo cobrado ni las cuotas. Quien solo ve unos locales ve los canales, contactos y clientes de sus locales.
- **Rendimiento**: los clientes son los contratos firmados en el periodo (también los que usaron la promoción del canal), el payback se calcula con los que siguen, los canales borrados con datos siguen saliendo y hay una fila con el gasto de marketing sin canal. Las cifras pueden cambiar respecto a antes.
- **Gasto de los anuncios**: al vincular una campaña se traen los últimos 90 días; cada día se recuperan los que faltaran; un día que la plataforma rebaja a 0 se borra; nada de un trimestre cerrado en Fiscalidad se toca. Si un canal falla 3 días seguidos, avisa a quien gestiona Marketing.
- **QR de los canales**: un canal pausado, finalizado o borrado sigue llevando a la web sin contar. Los robots, las vistas previas de WhatsApp y el mismo visitante en 30 minutos ya no cuentan, así que los clics bajarán.
- **Chat de la web**: si nadie responde en 15 minutos, la IA vuelve a contestar; fuera del horario del equipo (Configuración → Asistente IA) se avisa al visitante y se le piden sus datos.
- **Correo mensual de marketing**: sale del día 4 al 10 y se reintenta si falla.
- **Política de cookies**: explica la medición propia de la web; el identificador del visitante dura 13 meses y «Solo necesarias» deja de medir.

**Tras desplegar**:

1. Revisar con la asesoría el texto nuevo de la política de cookies y de privacidad (chat de la web y medición propia).
2. Los negocios con la renovación de un canal en los próximos 7 días ya avisados no recibirán otro aviso por la misma fecha.

## 150. Marketing: mejoras (2026-11-16)

Migración `20270202100000_marketing_features` (se aplica sola al arrancar el API):

- Contactos: el canal con el que llegaron (cambiar después el origen de un canal ya no se los quita) y los identificadores del clic de los anuncios.
- Canales: cupón, presupuesto del mes y los avisos ya enviados.
- Google Ads y Meta: la acción de conversión y el píxel, y una tabla con cada contrato enviado (`ad_conversion_uploads`).
- Visitas de la web: dos tablas ya sumadas (`web_visits` y `web_page_daily`) que leen los informes, **rellenas con las visitas que ya había** (con muchas visitas tarda unos segundos), y el local y el tamaño al empezar una reserva.
- Notas en la gráfica de visitas, aviso de conexión rota de Google Analytics, redes y Search Console, clics al enlace de las publicaciones de Facebook, responsable de cada conversación del chat y aviso al 80 % de sus respuestas.

Variables nuevas, todas opcionales (`x-app-env` de `docker-compose.portainer.yml`):

- `META_APP_ID` y `META_APP_SECRET`: app de Meta de la plataforma para «Conectar con Facebook» en Marketing → Redes sociales. Vacías, cada negocio sigue pegando su token.
- `AD_CONVERSIONS_MODE=stub`: solo en desarrollo, simula los envíos a Google Ads y Meta.

Tareas programadas nuevas: `marketing-budgets.daily` (9:30, API), `marketing.ad-conversions` (cada 30 minutos, worker) y `web-chat.weekly-ratings` (lunes a las 9:15, API).

Lo que cambia:

- **Canales**: filtro por local; enlace de seguimiento para pegar en un anuncio o en la biografía de Instagram; cupón del canal (sus contratos cuentan para el canal); presupuesto del mes con lo gastado y aviso al pasarlo o si a mitad de mes hay gasto y ninguna reserva; QR en PNG grande y en SVG con un código fácil de teclear (los nuevos: 6 letras y cifras en mayúsculas); «Orígenes sin canal» con «Crear canal».
- **Rendimiento**: elegir primer o último contacto, local, embudo completo (visitantes, contactos, reservas, clientes, pagados, cobrado y retorno) y CSV.
- **Resumen**: el mismo mes del año pasado y filtro por local.
- **Visitas**: embudo de la reserva online, nuevos y que vuelven, por dónde entran, cuándo llaman o escriben por WhatsApp, qué locales y tamaños buscan y notas en la gráfica. El navegador del equipo no cuenta; en el dominio propio, abrir la web una vez con `?no_track=1` desde cada móvil u ordenador del equipo.
- **Redes**: «Conectar con Facebook» (con la app de Meta configurada), hasta qué día hay datos y qué funciona en las publicaciones (formato, día y hora).
- **Conversiones a Google Ads y Meta**: los contratos firmados de quien llegó por un anuncio se devuelven a la plataforma (valor: la cuota mensual sin IVA). Solo si el visitante aceptó todas las cookies: con las conversiones activadas, el aviso de cookies sale en la web del negocio aunque no tenga Google Analytics, y la política de cookies lo explica.
- **Chat de la web**: formulario para reservar sin pasar por la IA, «Déjanos tus datos» en cualquier momento, «¿Qué tamaño necesito?», «Nueva conversación» y el chat sigue abierto al cambiar de página; el asistente pide visitas al local (quedan en el calendario de contactos, por confirmar) y manda presupuestos por email; responsable de cada conversación; «Probar el asistente» en Configuración → Asistente IA; cifras con lo cobrado; «Respuestas que no gustaron» con aviso los lunes; aviso al 80 % de las respuestas del mes.
- **Conexión rota**: si la descarga diaria de Google Analytics, Instagram y Facebook o Search Console falla, un aviso (y otro solo cuando vuelva a fallar tras funcionar).

**Tras desplegar**:

1. Para «Conectar con Facebook»: crear en Meta for Developers una app de tipo empresa con «Inicio de sesión con Facebook para empresas», autorizar la dirección de vuelta `https://api.trasteros.pro/v1/marketing/social/oauth/callback`, pedir a Meta los permisos `pages_show_list`, `pages_read_engagement`, `read_insights`, `instagram_basic`, `instagram_manage_insights` y `business_management` (la revisión de la app hace falta para usarlos con cuentas de otros), y poner `META_APP_ID` y `META_APP_SECRET` en Portainer.
2. Probar las conversiones de Google Ads con una cuenta real: en Google Ads, una acción de conversión de tipo «Importar» → «Clics», y su ID (el número) en Marketing → Canales → Google Ads. En Meta, el ID del píxel; el token del negocio tiene que tener acceso a ese píxel. En las pruebas no se llama a ninguna de las dos.
3. Revisar con la asesoría el párrafo nuevo de la política de cookies (identificadores de clic de los anuncios).

## 151. Equipo comercial: perfil «Comercial» en el panel de administración (2026-11-16)

Migración `20270203100000_sales_reps` (se aplica sola al arrancar el API): rol `sales` en `super_admins` con su código, teléfono, WhatsApp y enlace de reservas; destinatario en `super_admin_notifications`; comercial de cada cuenta (`tenants.sales_rep_id/sales_assigned_at/sales_source`, `platform_leads.sales_rep_id`) con su historial (`sales_assignments`); ficha de llamada (`sales_account_profiles`); comisiones (planes, conceptos, extras por aprobar, movimientos, liquidaciones y objetivos); ajustes del equipo (`platform_sales_settings`, un registro); materiales, plantillas y cadencias (con dos cadencias y cuatro plantillas de partida); apertura y caducidad de las propuestas; `platform_coupons.sales_allowed`. Todas son tablas de la plataforma, sin acceso para el rol de la app (`REVOKE`).

Sin variables nuevas. Tareas programadas nuevas en el API: `sales.hourly` (minuto 25: extras contratados, comisiones y avisos de los comerciales) y `sales.daily` (3:40: libera los prospectos sin actividad y pone a cero la cuenta de demostración).

Cómo funciona:

- **Quién es de quién**: una cuenta es de un comercial solo si se registra con su enlace o su QR, si el cliente escribe su código al registrarse o en el formulario de la web, o si la crea el propio comercial desde su panel. Desde la web sin código no se asigna a nadie (no hay reparto automático). Si un prospecto de un comercial se registra sin su código, queda en «Equipo comercial → Por decidir».
- **Lo que ve el comercial**: solo su cartera (prospectos y clientes), con su ficha de llamada, seguimientos, propuestas, lo que podría ofrecer y sus comisiones. Nunca los inquilinos ni la facturación de sus clientes, ni puede entrar en sus cuentas. Puede crear cuentas (prueba estándar), ampliar pruebas hasta su tope, dejar probar un extra y enviar propuestas con los cupones marcados para comerciales; lo demás lo pide a la dirección.
- **Comisiones** (las fija la dirección en la ficha de cada comercial): % de lo que pagan sus clientes (sin IVA) durante los meses que se indiquen, un fijo por venta, un fijo por cada extra que contrate un cliente **después** de la venta y que la dirección apruebe (si lo contrata sin mediación del comercial, se rechaza y no cuenta), y trabajos extra como la migración de datos. Las liquidaciones mensuales solo dejan constancia: el pago se hace por nómina.

**Tras desplegar**:

1. En «Equipo comercial → Comerciales», «Nuevo comercial» por cada persona: le llega un correo para elegir su contraseña y, al entrar, tiene que activar la verificación en dos pasos antes de ver nada.
2. En la ficha de cada uno, sus condiciones (%, meses, fijos y trabajos extra) y sus objetivos.
3. Revisar las reglas del equipo (días de prueba de más con el código, liberar prospectos sin contacto, topes de días) y crear la cuenta de demostración.
4. En «Catálogo y precios → Cupones», marcar «Lo pueden usar los comerciales» en los cupones que puedan ofrecer.
5. Subir el material de venta (dossier, tarifas, guion) en «Equipo comercial → Materiales y plantillas» y revisar las plantillas de partida.

## 152. Ajustes del equipo comercial (2026-11-17)

Migración `20270204100000_sales_two_factor_exempt` (se aplica sola al arrancar el API): `super_admins.sales_two_factor_exempt`, por defecto no. Sin variables nuevas.

- **Verificación en dos pasos**: sigue siendo obligatoria para los comerciales, pero en la ficha de cada uno («Equipo comercial → Comerciales») está «Quitar verificación en dos pasos». Sin ella entra solo con su contraseña; «Exigir verificación en dos pasos» la vuelve a pedir.
- **Enlace del comercial**: el registro y la web llevan `?team=CÓDIGO` (antes `?comercial=`).
- **Liquidaciones en efectivo**: «Liquidar» en la ficha del comercial la deja pagada en el acto. No se le avisa: la ve en «Mis comisiones» → Liquidaciones.
- La página «Clientes» del comercial ya no dice que no ve los inquilinos ni la facturación de sus clientes.

## 153. Revisión del equipo comercial (2026-11-18)

Migración `20270205100000_sales_review` (se aplica sola al arrancar el API): `sales_commission_items.split`, tabla `sales_wins` y `platform_sales_settings.demo_resetting_at`. Sin variables nuevas.

- **Comisiones**: un reembolso, contracargo perdido o adeudo SEPA devuelto se descuenta del % del comercial en el siguiente cálculo horario (y, si se devuelve todo, el fijo por la venta). Contratar o quitar un extra no cambia la comisión de cobros anteriores. Un comercial desactivado deja de sumar comisiones nuevas.
- **Extras**: en «Equipo comercial → Por decidir», «Extras ya decididos» permite cambiar la decisión; si el fijo ya se liquidó, va un ajuste.
- **Objetivos**: cuentan lo que aportaba cada cliente al pagar por primera vez (no lo que paga hoy).
- **Demo**: el reinicio de cada noche deja también tipos, locales y trasteros como al crearla. Si falla, aviso en el panel («La cuenta de demostración no se ha podido poner a cero»).
- **Leads**: no se puede descartar ni borrar el lead de un cliente que lleva un comercial sin quitarle antes el comercial.

## 154. Funcionalidades del equipo comercial (2026-11-18)

Migración `20270206100000_sales_features` (se aplica sola al arrancar el API). Sin variables nuevas. La tarea `sales.hourly` cierra además el mes anterior (tramos y bonus, una vez).

- En la ficha de cada comercial («Equipo comercial → Comerciales»): **garantía de la venta** en meses, **bonus por cumplir el objetivo** y **tramos** del fijo por venta. Vacío o 0 = no se aplica.
- **Liquidaciones**: el comercial pulsa «Recibido» en «Mis comisiones → Liquidaciones» y los dos pueden descargar el justificante en PDF.
- «Equipo comercial» enseña la **comparativa del equipo** (con periodo) y las **comisiones previstas** de los próximos 6 meses; el comercial ve las suyas en «Mis comisiones».

## 155. Plan Basic por trastero, segundo usuario y Pro hasta 1.000 trasteros (2026-11-18)

Migración `20270207100000_plan_basic` (se aplica sola al arrancar el API). Sin variables nuevas. El `bootstrap` crea el plan **Basic** y los extras **«Trasteros de más»** y **«Segundo usuario»**.

- **Basic**: 1 € por trastero con un mínimo de 19 € (incluye 19), hasta 50 trasteros, 1 local y 1 usuario. Solo pago mensual. Sin funciones de pago; la domiciliación SEPA se puede contratar como extra (como en Starter; en Pro y Administrador va incluida).
- Los trasteros que pasan de los incluidos van en el extra interno «Trasteros de más» (1 €). La tarea `extra-units.daily` (06:15, hora de España) los fija **7 días antes de cada cobro** con los trasteros dados de alta ese día; lo que se dé de alta después cuenta en el siguiente. Sin prorrateos. Con Stripe van en la propia suscripción (y ya en el primer pago del Checkout); con remesa SEPA o Redsys, en el mismo cargo; con pago a mano, en la bandeja «Hoy» el día del cobro.
- **Segundo usuario** (10 €): solo en Basic, uno como mucho.
- **Pro** pasa a tener hasta **1.000 trasteros** y **Administrador** hasta **1.500** (los que ya tenían más no pierden nada: el límite solo frena altas nuevas). Al llegar al tope, el cliente ve que le contactaremos con un precio a medida y el equipo recibe un aviso y un seguimiento «Precio a medida» (de su comercial, si lo tiene), una sola vez mientras siga pendiente. Se amplía asignándole un extra que dé más trasteros con el precio pactado.
- El plan **gratis** deja de ofrecerse (se oculta de la web y del cambio de plan); quien lo tiene sigue igual hasta la siguiente PR.
- Los extras pueden limitarse a ciertos planes y a una cantidad máxima (panel admin → Extras). Al cambiar de plan, el cliente pierde los extras que su nuevo plan ya incluye o no admite, con un aviso en su panel. Bajar de plan exige caber en sus límites (`plan_limits_exceeded`).
- **Tras desplegar**: revisar en `/admin/plans` el precio de Basic y en `/admin/addons` el de los dos extras nuevos. Si se cobra por Stripe, los Price de los extras se crean solos la primera vez.

## 156. Prueba con el plan elegido, solo lectura al acabar y fin del plan gratuito (2026-11-18)

Migración `20270208100000_plan_trial` (`tenants.free_plan_ends_at`; se aplica sola). Sin variables nuevas.

- **Registro**: se elige el plan de la prueba (Basic, Starter, Pro o Administrador; Starter por defecto). Los botones de la tabla de precios llevan a `/register?plan=…`. La prueba dura 30 días, sin tarjeta, con los límites del plan elegido.
- **Fin de la prueba sin pagar**: la cuenta conserva su plan y pasa a **solo lectura** (suscripción `expired`): puede consultarlo todo, pagar, escribir a soporte y gestionar su perfil; cualquier otro cambio da 403 `subscription_expired_read_only`. Sus inquilinos, su web y los cobros siguen funcionando. Al pagar vuelve a la normalidad sola. «Finalizar prueba» del panel admin hace lo mismo y «Ampliar prueba» la reabre con su plan.
- **Avisos**: los correos de 7, 3 y 1 día antes dicen el plan, el día y lo que pagaría al mes (IVA incluido); el del fin y un aviso en el panel explican el solo lectura.
- **Plan gratuito**: la tarea diaria del ciclo de vida avisa una vez a cada cuenta (correo y aviso en el panel) con lo que pagará en Basic y, a los 30 días, la pasa a Basic; si no ha pagado, queda en solo lectura. Corre siempre, aunque los correos automáticos estén apagados.
- **Correos editados**: si en Comunicación → Correos automáticos se editaron «La prueba termina pronto» o «La prueba ha terminado», se mantiene ese texto: conviene revisarlo (ya no se pasa al plan gratuito) y usar las variables nuevas `{plan}`, `{fecha}` e `{importe}`. Hay dos correos nuevos: «El plan gratuito se acaba» y «Ha pasado al plan Basic».
- **Tras desplegar**: la primera ejecución diaria avisa a todas las cuentas del plan gratuito a la vez (pasan a Basic 30 días después).

## 157. Revisión de los planes nuevos (2026-11-18)

Sin migración ni variables nuevas. Arreglos tras analizar el plan Basic y la prueba con solo lectura (#973 y #974), y decisiones de Jota:

- **Trasteros de más de Basic**: se cuentan **en el momento de cobrar** y van siempre en el mismo cargo que la cuota, por cualquier vía (Stripe, remesa SEPA, Redsys —también el pago suelto— y pago a mano). Nunca se cobran aparte, no salen en «Hoy» ni se suspenden solos; el admin no puede quitarlos, suspenderlos ni cambiarles el slug. La tarea `extra-units.daily` los pone al día cada día (con Stripe deja la cantidad de la próxima factura, sin prorrateos). Solo cuentan los trasteros de locales que no están borrados. Un plan por trastero no se paga por adelantado por Redsys.
- **Solo lectura**:
  - A los **30 días** sin pagar se suspende como un impago (tarea del ciclo de vida diario; el correo de fin de prueba lo avisa).
  - Un pago tardío desde el solo lectura cuenta **desde el día en que paga** (pago a mano, Redsys y remesa).
  - Firmar el mandato SEPA en prueba o en solo lectura pasa la cuota a domiciliación; la remesa admite cuentas en solo lectura y al cobrarse vuelven a la normalidad.
  - En solo lectura se puede también desactivar usuarios, retirar invitaciones, aceptar los términos y exportar los datos.
- **Fin del plan gratuito**: al cancelar en Stripe la cuenta conserva su plan en solo lectura; «Pasar a Free» desaparece de Cobros pendientes y el panel ya no asigna ni da de alta el plan gratuito (400 `plan_retired`). En instalaciones nuevas el plan gratuito nace oculto.
- **Pagar el plan que ya tienes** está permitido aunque no quepas en él (solo no puedes crecer).
- **Panel admin**: las cuentas en solo lectura salen como «Solo lectura» (sin aportar al mes, salud baja), con «Reabrir la prueba» en la ficha (también para su comercial). La vista previa del cambio de plan incluye los trasteros de más y los extras que se darán de baja. El simulador y la propuesta a un contacto usan los trasteros reales, no ofrecen Basic anual ni extras de otro plan, y los selectores ya no ofrecen el plan gratuito.

## 158. Leads del admin asignados a un comercial (2026-11-18)

🐛 Un lead creado o editado en Leads del panel admin y asignado a un comercial solo guardaba «quién lo lleva» en el tablero, no el comercial (`sales_rep_id`), así que no salía en el panel del comercial. Ahora, si el asignado tiene el rol comercial, el lead pasa a su cartera con su asignación (y su cuenta, si ya la tiene y no tiene comercial) y se le avisa; reasignarlo a otro comercial lo cambia de cartera. La migración `20270209100000_lead_sales_rep_backfill` arregla los leads ya afectados (activos, sin comercial y asignados a un comercial activo). Sin variables nuevas.

## 159. Citas de los comerciales (2026-11-18)

Migración `20270210100000_sales_appointments` (tabla global `sales_appointments`, con REVOKE). Sin variables nuevas.

- **Comercial**: tarjeta «Citas» en la ficha de cada prospecto o cliente (llamada, videollamada o visita, con día, hora, duración, lugar o enlace y notas), página **Mis citas** (próximas y pasadas) y «Citas de hoy» en su «Hoy». Cada cita se marca como hecha, cancelada o «no se presentó».
- **Dirección**: pestaña «Citas» en la ficha del lead (Leads del panel admin) para ponerle una cita a un comercial, y **Equipo comercial → Citas** con las de todos y filtro por comercial. Si el lead aún no tiene comercial, pasa a la cartera del elegido; si es de otro, hay que reasignarlo antes.
- **Avisos al comercial** (campana y notificación en el móvil): al ponérsela otra persona (también al cambiarla o cancelarla), el día antes (24 h) y una hora antes. La tarea `sales.appointments` corre cada 5 minutos en el API; cada aviso se reserva en la propia cita. La dirección no recibe avisos de citas.

## 160. El primer pago en un solo pago (2026-11-19)

Sin migración ni variables nuevas. El primer pago de un contrato (la factura del alquiler y la fianza que va con ella) es un solo pago en todos los caminos:

- 🐛 **La página del enlace (`/sign`, «Completar el pago») cobraba la fianza sola** (el primer documento pendiente era el justificante, creado después de la factura) y el inquilino tenía que volver para pagar el alquiler: ahora cobra la factura con su fianza y enseña el total con el desglose.
- Pagar la fianza suelta mientras su factura está pendiente (tarjeta, Redsys, transferencia o en el local) cobra las dos. En el área de clientes salen como un solo pago, con «Alquiler + fianza = total» y el botón por el total.
- **Un solo «Pago recibido»**: con Redsys llegaban «Pago recibido» y «Fianza recibida»; el correo de la transferencia, el recordatorio de reserva sin pagar, «Enviar por correo» y los recordatorios de una factura con fianza pendiente dicen el total.
- **«Registrar cobro»** de una factura con fianza pendiente: casilla «Incluye la fianza», marcada por defecto, que registra las dos con la misma forma de pago.
- **Panel**: filtro «Pendiente de pago» en Facturas (`?awaiting=1`), búsqueda por número de contrato, «Contrato …» y «+ fianza … en el mismo pago» bajo el número, lo pendiente cuenta el primer pago, el primer pago se ve en la ficha del contrato y en «Hoy» hay una tarjeta «Primeros pagos pendientes» con el total y el plazo.

## 161. Revisión de Analítica (2026-11-19)

Sin migración ni variables nuevas. Arreglos tras analizar Analítica entera; decisiones de Jota: aplicar el precio de un tipo cambia también sus trasteros libres, las facturas de los propietarios van aparte (como en Fiscalidad) y los locales por abrir no cuentan hasta que abren.

- **Cambian cifras que ya se veían** (no es un error al desplegar):
  - **Ocupación y cuotas con todo alquilado** de toda la empresa sin los locales por abrir.
  - **Cobrado** sin la fianza aplicada a una factura (como la caja).
  - **Cuotas al mes** con el descuento por prepago de los contratos semestrales y anuales.
  - **Ingresos y deudas** solo de tu empresa si hay propietarios (selector «Facturas de…» para verlos o verlo todo).
  - **Bajas**: cuenta también quien entra y se va el mismo mes; la tasa va sobre los activos al empezar más las altas.
  - **Riesgo de baja** por inquilino (no por contrato); «sin método de pago» solo si el negocio cobra solo y «nunca ha entrado» solo con puertas conectadas.
  - **Ocupación mes a mes** desde quién tuvo cada trastero (los meses de una cartera importada dejan de salir a 0 %).
  - **Previsión** sin redondear mes a mes y con las medias de los meses que el negocio lleva funcionando.
  - **Comparativa del sector**: mínimo 10 negocios, sin demos ni cuentas exentas (puede dejar de salir hasta que haya suficientes).
- **Permisos**: Ingresos y Deudas solo para quien ve facturas y cobros; sin ese permiso el resto de Analítica y el Resumen no enseñan importes.
- **Aplicar el precio de un tipo** cambia también el de sus trasteros libres en todos los locales (antes solo el de catálogo, que no usaba la reserva online).

## 162. Mejoras de Analítica (2026-11-19)

Sin migración ni variables nuevas. Lo que cambia en Analítica:

- **Arriba, una línea con cómo va el mes** frente al pasado hasta el mismo día (facturado, ocupación, altas y bajas, contactos y lo vencido).
- **Periodo**:
  - comparar con el periodo anterior o con el mismo del año pasado;
  - opción «Sin el mes en curso»;
  - la pestaña y el periodo se recuerdan en el navegador.
- **Deudas**: quién debe más, por local, días hasta cobrar y retraso medio, con enlace a Deudores.
- **Riesgo de baja**: cuotas en juego y botones para llamar, escribir por WhatsApp u ofrecer retención.
- **Precios**:
  - «Aplicar todas» en la vista por trastero;
  - columna de libres y lo que sumaría aplicar todo en la vista por tipo;
  - pestaña «Inquilinos por debajo del precio» (candidatos a una subida).
- **Previsión**: escenarios prudente, esperado y optimista, el mes en que te llenarías y cuándo se llena cada local y tamaño.
- **Ocupación**: rendimiento por tipo de trastero (cuotas por m² y cuota media frente al precio de hoy).
- **Bajas**: cuotas que entran y salen cada mes, y cuánto llevaban los que se van.
- **Contactos**: tiempo hasta responder y hasta contratar, y coste por cliente de cada canal de Marketing.
- **Resumen del mes en PDF**: botón en Analítica; el informe queda también en Informes.
- **Tras desplegar**: los informes se generan en el worker, que debe tener esta versión para el «Resumen del mes».

## 163. Revisión de Mercado: Competencia y Posiciones en Google (2026-11-19)

Migración `20270210100000_search_console_days` (tabla `search_console_days` con RLS, totales de cada día de Search Console). Sin variables nuevas.

- **Cambian cifras que ya se veían**:
  - **Ocupación de mercado**: la tuya es la de Analítica (sin locales por abrir). La de la competencia solo cuenta inventarios completos comprobados en los últimos 180 días; la estimada con su total conocido sale aparte.
  - **Posiciones en Google**: los totales son los del panel de Search Console (algo mayores que la suma de las búsquedas). Los primeros días tras desplegar, hasta la siguiente descarga diaria, siguen saliendo como antes; se puede pulsar «Actualizar ahora».
- **«Sin revisar»**: cuenta cualquier comprobación de un trastero; los competidores fichados con trasteros recientes dejan de salir en el aviso.
- **Precios de 0 €** ya no se aceptan. Los que hubiera guardados se quedan: conviene corregirlos.
- La página de Competencia sigue el local de la cabecera.
- El informe mensual de SEO no se envía vacío ni a negocios suspendidos. «Enviármelo ahora» va solo a quien lo pulsa.

## 164. Mejoras de Mercado: Competencia y Posiciones en Google (2026-11-19)

Migración `20270211100000_market_improvements`: `competitor_facilities.review_every_days` y `promo_ends_at`, tabla `competitor_promotions` (histórico; se rellena con la promoción que tenía cada competidor), `tenant_search_console.brand_terms`, `report_recipient_ids` y `last_drop_alert_at`, y tablas `seo_tracked_keywords` y `search_console_devices`, todas con RLS. Sin variables nuevas.

- **Competencia**: tu precio frente al mercado por tipo de trastero (con gráfica), precio comparable y por m² en cada trastero suyo, evolución mensual de cada competidor, promociones con fecha de fin y su histórico, plazo de revisión por competidor, «Sin cambios» en un clic, pegar una tabla de trasteros, leer su página de tarifas con IA (necesita el asistente IA en el plan y gasta una consulta), tus características frente a las suyas, avisos de subidas de precio y de tamaños agotados y exportación a CSV.
- **Posiciones en Google**: clics por semana, comparación con el año pasado, búsquedas con tu marca frente a las demás, dispositivos, búsquedas que sigues con su objetivo, detalle de cada búsqueda y página, de Google a reservas, páginas que salen pero casi nadie pulsa, buscar, ordenar y exportar las búsquedas, elegir quién recibe el informe y aviso de caídas de clics.
- **Tras desplegar**: los negocios que ya tenían Search Console conectado no tienen los datos por dispositivo ni el año pasado hasta que se descarguen. Para traerlos, desconectar y volver a conectar (baja 16 meses de totales), o esperar: la descarga diaria va llenando los dispositivos desde el día del despliegue.

## 165. Cuenta de demostración con datos de todo tipo (2026-11-19)

Sin migración ni variables nuevas. El reinicio de cada noche (y «Reiniciar» en Equipo comercial → Demo) rellena la cuenta de demostración con datos para enseñar todas las pantallas (`apps/api/src/modules/admin/sales/sales-demo-data.ts`):

- **Inquilinos y contratos**: ~75 % de ocupación, con contratos en marcha, con baja pedida, terminados (fianza devuelta), altas y bajas de este mes y dos borradores esperando la firma. Seguro en ~30 %. Correos `@example.com`.
- **Facturas de los últimos seis meses** numeradas en orden (`FA/<año>/…`; la serie sigue desde la última), casi todas cobradas (tarjeta, domiciliación, transferencia y efectivo), las de este mes por cobrar, deudores con facturas vencidas, un cobro rechazado, un pago a cuenta y los justificantes de fianza.
- **El resto**: un trastero en mantenimiento y otro bloqueado, reservas y lista de espera, 12 contactos en todas las fases con seguimientos y llamadas, tareas, incidencias, seis meses de gastos (uno pendiente), puertas con PIN y una semana de entradas (los deudores, con el acceso cortado), valoraciones, mensajes, avisos y comunicaciones ya enviadas.
- **Lo que el vaciado conserva** (competencia, productos, plan de seguro y promoción) se crea solo si falta; los contactos de la demo (`metadata.demo`) se rehacen cada vez.
- La cuenta queda con la puesta en marcha completa (IBAN de transferencia, pago en el local y emisión automática de las facturas del mes).

**La cuenta de demostración nunca envía correos ni WhatsApp**: `CommunicationsService.dispatch` deja `skipped` cualquier envío de ese tenant («Cuenta de demostración: no se envía»).

Tras desplegar, **pulsar «Reiniciar» en Equipo comercial → Demo** para ver los datos sin esperar a la noche.

## 166. Demo: área de clientes y web pública (2026-11-19)

Sin migración ni variables nuevas. Además de «Abrir la demo» (el panel del negocio), el comercial (Mi enlace y QR → Cuenta de demostración) y la dirección (Equipo comercial → Cuenta de demostración) tienen:

- **Área de clientes**: entra como Laura Martín, una inquilina de la demo (contrato con seguro, la factura de este mes por pagar, su PIN a la vista y una conversación con el equipo). Lo que haga (un mensaje, pedir otro trastero, una incidencia) le llega al negocio de la demo. Es un enlace de un solo uso (`POST /admin/sales/demo/portal`, auditado `admin.sales.demo_portal_opened`).
- **Web pública**: `/s/<slug de la demo>`. Desde ahí se reserva como un cliente nuevo (pago por transferencia o en el local) y la reserva sale en el panel (contrato por firmar, trastero reservado y aviso).

La demo tiene los avisos por correo al equipo apagados y un contacto de ejemplo (`hola@example.com`): antes salía el correo real de quien la creó en la web y en el contrato que firma el cliente.

Tras desplegar, **poner la demo a cero** para que aparezca la inquilina.

## 167. Revisión de la demo (2026-11-19)

Sin migración ni variables nuevas. Arreglos tras revisar la cuenta de demostración, su área de clientes y su web:

- **Las puertas simuladas no avisan de «sin señal»**: una hora después de cada reinicio salían en «Hoy» del panel de administración (y en el aviso al móvil) como dispositivos sin conexión. Los dispositivos con proveedor `stub` quedan fuera de ese aviso.
- **La web de la demo no se indexa**: `noindex` en sus páginas y fuera del sitemap (`PublicTenantBrandDto.noindex`, etiqueta `demo` del tenant). El sitemap del web se renueva cada hora.
- **Los contactos de las reservas hechas en cada demo se borran al reiniciar** (el vaciado conserva los contactos y se acumulaban).
- **El resumen mensual de marketing no se envía desde la demo** (llegaba al correo real de quien la creó).
- **Nunca se envía correo a direcciones de ejemplo** (`@example.com`, `.test`, `.invalid`…) en producción: `EmailService` lo deja como no enviado. Cubre los enlaces de acceso al área de clientes de los inquilinos de la demo.
- **Datos más coherentes**: Laura es siempre la misma inquilina (un mediano del local Centro, con seguro, al día y con la factura del mes por pagar); los nombres no se repiten; las facturas vencidas llevan su escalado (recordatorio, segundo aviso, corte de acceso y aviso legal) y solo tiene el acceso cortado quien el escalado cortó; el tamaño Grande está siempre agotado en el local Norte, con su lista de espera («Agotado · Avísame» en la web).

Tras desplegar, **poner la demo a cero**.

## 168. Mejoras de la demo: pago con tarjeta simulado, extras y configuración (2026-11-19)

Sin migración ni variables nuevas.

- **Pago con tarjeta simulado**, solo en la cuenta de demostración: en la firma de la reserva y en el área de clientes sale «Pagar con tarjeta» con una tarjeta de prueba y el aviso de que no se cobra nada. `POST /portal/me/invoices/:id/demo-card-payment` (`DemoCardPaymentService`) no llama a ninguna pasarela: apunta el cobro dentro de la demo como un cobro a mano (forma de pago tarjeta, sin pasarela ni identificador externo, nota «Pago con tarjeta simulado…»), con su fianza, y emite el acceso como un pago real. Cualquier otro negocio recibe **403 `demo_only`**; `PortalPaymentOptionsDto.demoCard` solo es `true` en la demo.
- **El script de Stripe ya no se carga al abrir la firma o el área de clientes** (`@stripe/stripe-js/pure`): solo al pagar con Stripe.
- **Extras activados en la demo**: Web Premium (plantilla Cabe con textos, opiniones, preguntas, formulario y blog) y SEO local.
- **Configuración y catálogo se reinician**: color, plantilla y textos de la web, ajustes de cobro, referidos, pase nocturno e impagos vuelven a su valor, y se rehacen cupones, promociones, seguros, productos, competencia, preguntas frecuentes, canales, automatizaciones, planes de mantenimiento y entradas del blog. **Se conservan** las fotos de los locales, el logo, el favicon y las fotos de la portada: súbelas una vez desde la demo.
- **Datos nuevos**: 5 preguntas frecuentes, 2 entradas del blog, el cupón `TRESMESES`, 3 canales de marketing con su QR, 2 automatizaciones, 2 planes de mantenimiento, un mes de visitas de la web por origen, un expediente de impago con el candado puesto, el cierre de caja de ayer, 2 pases nocturnos (el local Norte cierra de 23:00 a 6:00) y los referidos de Laura (código `LAURA15`).

Tras desplegar, **poner la demo a cero** y, si quieres, subir las fotos de los dos locales.

## 169. Revisión de Informes y del Asistente IA (2026-11-19)

Migración `20270212100000_report_run_scope` (se aplica sola al arrancar el API). Sin variables nuevas.

- **Los informes en PDF vuelven a generarse**: fallaban todos (Puppeteer se cargaba con un `import` que en el servidor compilado es un `require`). Hay una prueba que impide que vuelva a pasar en cualquier PDF.
- **Cada informe sale con los locales de quien lo pide**. Con más de un local a la vista se puede pedir de uno solo. Quien solo ve algunos locales ve en la lista únicamente los informes que pidió él, y cada informe pide su permiso (facturas, cobros, contratos…).
- **Las cifras son las del Resumen**: los justificantes de fianza ya no cuentan como facturas ni como cobros, y la cuota de cada contrato lleva su descuento. «Facturas vencidas» con una fecha pasada enseña lo que se debía ese día.
- Textos en español (estados, cabeceras, nombres), fechas `dd/mm/aaaa`, apaisado con muchas columnas y pie con la hora del negocio.
- Las fechas se comprueban al pedir el informe; un informe que se queda a medias se da por fallido a los 15 minutos; los errores técnicos ya no se enseñan tal cual.
- En la lista: periodo y quién lo pidió, «Repetir» y «Quitar», y la descarga baja el fichero con su nombre (ya no abre otra pestaña).
- **Asistente IA**: quien solo ve unos locales ya no llega por el asistente a inquilinos, contactos, envíos, valoraciones ni planes de pago de otros; tampoco puede preparar un mensaje para ellos ni pedir una respuesta sugerida. Las notas internas no entran en la respuesta sugerida.
- **Importes del asistente como en el panel**: cuotas con descuento, deuda sin fianzas, la retención de IRPF no se resta dos veces, una factura cancelada o rectificada no debe nada, y los meses van en la hora del negocio. Sin permiso de facturas y cobros no da importes.
- «Facturas de octubre» ya incluye las del día 31 (el filtro se corría un día).
- Una consulta que falla ya no deja la pregunta sin respuesta; el chat no repite sola una pregunta que ya estaba en marcha; la conexión no se corta mientras el asistente piensa.
- Pantalla: «4 de 300 consultas» (salía «4,00 de 300,00»), conversaciones anteriores también en el móvil, el mensaje que se va a enviar se lee entero antes de confirmar y no se pierde lo escrito si falla el envío.

## 170. Asistente IA: arreglos pendientes de la revisión (2026-11-19)

Sin migración ni variables nuevas.

- **Cortes claros**: si Anthropic está saturado o tarda más de 2 minutos, el usuario ve «El asistente está muy ocupado…» en vez de un error genérico, y la consulta no cuenta. Una respuesta cortada por larga lo avisa al final; el tope de la respuesta sube de 2.048 a 4.096 tokens.
- **Si el usuario se va**, se deja de llamar al modelo (antes seguía gastando hasta el final).
- **Conversaciones largas**: se mandan los 40 últimos mensajes (antes, todos en cada pregunta).
- La octava vuelta de herramientas ya no deja acciones preparadas sin explicar.
- Acciones: una fecha que no existe se rechaza al prepararla; mientras se ejecuta sale «En curso»; una que falló se puede reintentar.
- «Sugerencias de hoy» usa la clave propia del negocio si la tiene (antes, la de la plataforma).
- El asistente trata como datos, no como órdenes, los textos que escriben inquilinos y contactos.
- La conversación abierta va en la dirección (`/assistant?c=…`): al recargar sigue abierta.
- Recuentos sin decimales («12» y no «12,00») en Mensajes, el informe de accesos, la tarjeta de IA del admin y el vaciado de datos de prueba.

## 171. Mejoras de Informes y del Asistente IA (2026-11-19)

Migraciones `20270213100000_report_schedules` y `20270213110000_ai_scheduled_questions` (se aplican solas al arrancar el API). Sin variables nuevas: los enlaces de los correos usan `API_BASE_URL` y `WEB_BASE_URL`, que ya están.

**Informes**

- **Seis informes nuevos**: deudores por inquilino (con teléfono y último contacto), vencimientos y bajas próximas, trasteros libres (días que llevan vacíos), fianzas retenidas (cobradas y sin cobrar), facturación por tipo de trastero y contactos por origen (con la conversión).
- **Vista previa**: antes de generar el informe se ven las primeras filas y los totales.
- **Marca del negocio**: el PDF y el Excel llevan el nombre y el color del negocio, y el logo si está subido (Configuración → Marca y SEO).
- **Envíos por correo**: un informe se puede recibir cada semana o cada mes, con el periodo que acaba de terminar, a hasta 5 direcciones (la asesoría, por ejemplo). El correo lleva un enlace que descarga el fichero durante 7 días. Si quien lo programó deja el equipo o pierde el permiso, el envío se pausa. La tarea va en el **worker** cada cuarto de hora.
- **Desde Analítica**: «Descargar como informe» abre el informe de esa pestaña con el periodo y el local que se estaban viendo.

**Asistente IA**

- **Detener** la respuesta en curso.
- Respuestas con formato (negritas, listas, tablas) y **enlaces a las fichas** de inquilinos, contratos, facturas, trasteros y locales.
- **Acciones nuevas** que se confirman antes de hacerse: apuntar una nota en la ficha de un inquilino, programarle un seguimiento y mandar un recordatorio de pago a varias facturas a la vez. Una propuesta sin confirmar caduca a los 7 días.
- **Preguntar al asistente** desde la ficha de un inquilino, contrato, factura o trastero: el asistente ya sabe de quién se habla.
- **Sugerencias del día** según lo que pasa: facturas vencidas, entradas y salidas de hoy, contratos que vencen, tareas atrasadas y trasteros libres.
- **Preguntas programadas**: una pregunta que el asistente responde cada día o cada semana y llega por correo a quien la programó (cada respuesta gasta una consulta). La tarea va en el **API** (el asistente no está en el worker).

## 172. Revisión de Configuración del panel del tenant: fallos (2026-11-20)

Migración `20270214100000_invoice_series_single_default` (se aplica sola): deja una sola serie por defecto por emisor (si hubiera varias, se queda la más antigua activa) y crea un índice único. Sin variables nuevas.

Qué cambia para los usuarios:

- **Entrar con verificación en dos pasos** ya no rompe el panel (también al aceptar una invitación).
- **Desactivar la verificación en dos pasos** funciona otra vez (antes la página se rompía).
- **Cerrar la sesión de otro dispositivo** ya no cierra también la tuya.
- **Roles a medida**: solo el propietario puede transferir la propiedad, crear roles, asignarlos y asignar locales.
- **Claves de API**: las nuevas tienen otro formato (`sk_live_<negocio>.<id>_<secreto>`); las antiguas siguen valiendo. Ahora piden al menos un permiso.
- **Recargo por mora**: se configura solo en Escalado de impagos.
- **Páginas sin permiso**: quien abra por dirección una página de Configuración que no le corresponde ve un aviso en vez del formulario.

Tras desplegar, revisar en Facturación que cada emisor tiene su serie por defecto.

## 173. Mejoras de Configuración del panel del tenant (2026-11-20)

Migración `20270215100000_settings_improvements` (se aplica sola): rol y locales en las invitaciones, fecha de recepción y motivo en las solicitudes de protección de datos, preguntas frecuentes en inglés, publicación programada del blog, recordatorios de impago por WhatsApp, dirección de respuesta de los correos y la tabla `web_slug_redirects` (con RLS). Sin variables nuevas.

- **Tarea nueva en el worker**: `blog.publish-scheduled` (cada 5 minutos) publica las entradas programadas.
- **Dominio propio con y sin `www`**: la web responde en las dos formas y redirige a la principal, pero para eso **el Proxy Host de NPM del tenant tiene que incluir las dos** (`dominio.com` y `www.dominio.com`) con su certificado. Al dar de alta un dominio nuevo, añadir las dos. En los que ya están, añadir la forma que falte cuando el tenant lo pida.
- **API de lectura**: los tenants pueden leer inquilinos, contratos y facturas con sus claves de API (`/v1/integrations/…`), con un límite de 120 peticiones por minuto por clave.

Qué cambia para los usuarios:

- **Equipo**: se ve cuántos usuarios del plan quedan; se puede invitar con un rol a medida y unos locales; el propietario puede quitar la verificación en dos pasos a un empleado que perdió el móvil.
- **Páginas con un solo «Guardar»**: Web, Marca y SEO, Textos legales y Plantilla de contrato guardan todo de una vez y avisan si sales con cambios sin guardar.
- **Suscripción**: se puede pasar de mensual a anual (y al revés) en el mismo plan.
- **Cobros**: «Probar TPV» de Redsys, y aviso de cuántas tarjetas o mandatos hay guardados antes de apagar una pasarela.
- **Escalado de impagos**: los recordatorios pueden salir también por WhatsApp.
- **Correo**: vista previa de cada correo automático, «Enviarme uno de prueba» y dirección de respuesta propia.
- **Horario de atención** con turno partido y días cerrados.
- **Blog y landings**: publicación programada, «Redactar con IA» y la dirección antigua redirige a la nueva.
- **Preguntas frecuentes** en inglés.
- **Protección de datos**: vista previa antes de anonimizar, fecha de recepción y motivo al denegar.
- **Integraciones**: evento de prueba, editar webhooks, cuatro eventos nuevos y API de lectura.

## 174. Revisión de Novedades, Cómo funciona y Soporte del panel del tenant: fallos (2026-11-21)

Migración `20270216110000_support_ticket_closed_reason` (se aplica sola): `support_tickets.closed_reason` (`tenant`, `admin` o `inactivity`). Sin variables nuevas.

Qué cambia para los usuarios:

- **Novedades**: quien entra nuevo ya no ve como «sin leer» lo publicado antes de su alta, la ventana de «novedad destacada» solo sale con novedades del último mes, la marca «Sin leer» se mantiene durante la visita, «Ver» solo sale si puede abrir esa página, error con reintentar y «Cargar más».
- **Cómo funciona**: once guías nuevas (WhatsApp, Informes, Asistente IA, Vencimientos, Gastos, Propietarios, Mensajes, Lista de espera, Cierre de caja, Cámaras y Veri\*Factu), los enlaces respetan permisos y plan, el enlace a una guía baja hasta ella y el buscador encuentra también por los enlaces y en plural.
- **Soporte**: validaciones en español, el aviso del menú cuenta los mensajes de TrasterOS, límite de 5 tickets por hora y 20 al día por persona, motivo del cierre en la ficha, no se valora un ticket sin respuesta, quién abrió cada ticket y su categoría, «Cargar más», lista legible en el móvil y firma «Soporte de TrasterOS».
- **Sesión de soporte (impersonación)**: entrar en el panel de un tenant ya no deja leídos sus tickets, mensajes ni novedades.

## 175. Mejoras de Novedades, Cómo funciona y Soporte del panel del tenant (2026-11-21)

Migraciones (se aplican solas): `20270217100000_product_updates_improvements` (novedades dirigidas por plan y rol, reacciones, pruebas de extras y mes del último resumen enviado), `20270217110000_help_topics` (guías editables, tabla global) y `20270217120000_support_improvements` (contexto del ticket, compañeros en copia y estado del servicio). Sin variables nuevas.

- **Tarea nueva en el worker**: `product-updates.digest` (día 2 a las 9:00 de Madrid) envía a cada usuario el resumen de las novedades del mes anterior; cada uno se da de baja desde su perfil o el enlace del correo.
- **Estado del servicio**: panel admin → Seguridad y sistema → «Estado del servicio». Cuando haya una incidencia, márcala ahí: los tenants la ven en Soporte y no abren tickets por lo mismo. Al resolverla, vuelve a «Todo bien».
- **Guías de ayuda**: panel admin → Comunicación → «Guías de ayuda». Las guías del código siguen siendo la base; desde ahí se cambian, se ocultan, se añaden y llevan imagen o vídeo de YouTube/Vimeo.

Qué cambia para los usuarios:

- **Novedades**: filtros por tipo, buscador y «Solo lo de mi plan»; «¿Te ha sido útil?»; «Probar gratis 14 días» en las de una función que no tienen (una prueba por función); resumen mensual por correo; el admin puede dirigir una novedad a unos planes o roles.
- **Cómo funciona**: botón «?» en la cabecera que lleva a la guía de la pantalla, búsqueda que se guarda en la dirección y resalta lo encontrado, y «Preguntar al asistente» cuando no hay guía.
- **Soporte**: guías relacionadas al escribir, temas fijos, la pantalla desde la que escribes, «Preguntar antes al asistente», filtros y búsqueda, reabrir durante 7 días, cambiar la prioridad, confirmación por correo, compañeros en copia, plazo de respuesta orientativo y aviso de incidencias.

## 176. Trasteros cedidos (2026-11-21)

Migraciones (se aplican solas): `20270218100000_unit_status_ceded` (estado `ceded` del trastero, va sola porque Postgres no deja usar un valor nuevo de un tipo en la misma transacción) y `20270218110000_unit_cessions` (tabla `unit_cessions` con RLS). Sin variables nuevas. Tarea nueva `unit-cessions.notices` (cada hora, en el worker).

**Está desactivado para todos los negocios.** Se activa uno a uno desde el panel admin → ficha del tenant → tarjeta de funciones → «Trasteros cedidos». No está en ningún plan ni se vende como extra.

Qué hace, con la función activada:

- El **propietario** (solo él) cede un trastero libre, en mantenimiento o bloqueado a una persona (nombre y teléfono) o a un inquilino, durante N meses o hasta un día. No hay contrato, cobro ni factura, y no se envía nada a nadie.
- El trastero queda **«Cedido»**: no sale en la web ni en la reserva online, no se puede reservar ni contratar y, en las cifras, cuenta como uno en mantenimiento.
- Se crea un **acceso PIN** solo para ese trastero, sin caducidad. El código se ve en la ficha para dárselo en mano y desde ahí se cambia, se deniega o se vuelve a permitir. No aparece en el área de clientes del inquilino enlazado.
- **Avisos al equipo** 7 días antes y el día del fin, también en «Hoy» (pestaña Operación). Al vencer **no se libera** ni se corta el acceso: hay que terminar la cesión a mano, y si quedan días pide confirmación con el tiempo que falta.
- Si se desactiva la función a un negocio con trasteros cedidos, sigue pudiendo terminar esas cesiones y gestionar su acceso, pero no cede nuevos trasteros ni amplía las cesiones.

## 177. Trasteros cedidos: arreglos (2026-11-21)

Sin migración ni variables nuevas.

- «Cedidos» solo sale en la lista y el plano a quien tiene la función o algún trastero cedido.
- El último día de una cesión cuenta como «vence hoy» y la vencida es desde el día siguiente (lista, ficha, «Hoy» y avisos con el mismo criterio). Ampliar una vencida cuenta los meses desde hoy.
- Fechas validadas: no existe un 31 de febrero, el inicio es hoy o antes y no se crea una cesión ya vencida.
- No se puede borrar un local con trasteros cedidos; una cesión sin acceso puede crearlo después; el repaso de credenciales retira el código de una cesión terminada.
- Ceder, reservar y contratar el mismo trastero a la vez ya no se cuelan (mismo candado por trastero, también en la reserva online).
- Durante una sesión de soporte no se ve ni se cambia el código de una cesión.

## 178. Trasteros cedidos: mejoras (2026-11-21)

Migración `20270220100000_unit_cessions_improvements` (se aplica sola): fecha de fin opcional, días de aviso, aplazamiento, recordatorio de las cesiones sin fecha y motivo de fin. Sin variables nuevas.

- **Avisos al propietario** también al móvil y por correo (tipo de aviso «Trasteros cedidos», solo propietarios, desactivable en su perfil o en Ajustes → Correo). A la persona cedida no le llega nada.
- **Página «Cesiones»** (menú Inventario): en curso y terminadas, con filtros, buscador y CSV.
- **Última entrada** de la persona en la tarjeta del acceso («No ha entrado en N días» a partir de 60).
- **Ampliar en un clic** (+1 mes, +3 meses) desde «Hoy» y la página.
- **Pasar a contrato**: termina la cesión y abre el asistente de contrato con el trastero (y el inquilino, si estaba enlazado), sin avisar a la lista de espera.
- **Sin fecha de fin**, con recordatorio cada 1, 3, 6 o 12 meses.
- **Avisar N días antes** (0, 3, 7, 15 o 30) y **posponer el aviso** de una vencida 7 o 30 días.
- **Acceso 24 h** y hasta 5 códigos por cesión, cada uno con su nombre.
- **Descuadres**: la revisión de inventario avisa de un «Cedido» sin cesión y de una cesión cuyo trastero no está cedido.

## 179. «Hoy» del super admin: arreglos (2026-11-21)

Migración `20270221100000_admin_today_snooze_fingerprint` (se aplica sola): huella de lo apartado. Sin variables nuevas.

- Lo apartado vuelve a salir si empeora (el cliente escribe, sube la deuda, hay más fallos…), con el motivo.
- «Colas con fallos» cuenta solo las últimas 24 h; webhooks, solo si siguen fallando.
- Si una sección no carga, el resto sigue y se avisa de cuál falló.
- Los números cuadran: la cabecera son las acciones urgentes y cada pestaña dice cuántas lleva.
- Leads asignados a un comercial ya no cuentan como urgentes del admin.
- El aviso inmediato no se repite cada día por lo mismo.
- Listas largas plegadas, contador del menú ligero (`GET /admin/today/count`, cacheado 30 s) y textos en plural correcto.

## 180. «Hoy» del super admin: mejoras (2026-11-21)

Migración `20270222100000_admin_today_improvements` (se aplica sola): `admin_reviewed_jobs` (trabajos de cola revisados) y `admin_today_visits` (última visita de cada admin), globales con REVOKE. Sin variables nuevas.

- **€ en riesgo hoy** (deuda vencida, pruebas que terminan, extras por cobrar y clientes que dejaron de entrar) y lo que hay en juego en cada fila.
- **Desde tu última visita**: nuevos, resueltos y empeorados.
- **Cobros de la suscripción rechazados** (Stripe, Redsys, SEPA devueltos) y **clientes de pago que han dejado de entrar** (14 días).
- **Tickets con plazo de respuesta**: urgentes solo si vencen en menos de 2 h o ya están fuera de plazo.
- **Leads**: sin asignar (urgentes) y asignados sin atender más de 24 h, con «Asignarme» y «Responder».
- **Colas**: los fallos de 24 h con reintentar y marcar revisado (solo superadmin).
- **Acciones en lote** (apartar, asignarme, recordar el pago), **atajos de teclado** (`j`/`k`, `Intro`, `a`, `m`, `?`) y botón «Siguiente».
- Orden por importancia en todas las listas.
- Un ticket con prioridad «urgente» cuenta siempre como urgente, aunque acabe de abrirse.

## 181. Métricas y Finanzas del super admin: arreglos (2026-11-22)

Migración `20270223100000_mrr_snapshots_without_vat` (se aplica sola): pasa a sin IVA las fotos mensuales de MRR ya guardadas, para que el primer mes no salga como una caída. Sin variables nuevas.

**Cambian cifras que ya se veían (a propósito):**

- **MRR, ingreso medio, cuotas de «Hoy» y de la lista de tenants**: sin IVA, con la cuota anual repartida entre 12 y con el descuento del último pago. Bajan respecto a antes (79 € → 65,29 €).
- **Activos**: ya no cuentan las cuentas en solo lectura (prueba terminada sin pagar) ni las de pago atrasado, que salen aparte.
- **Bajas, churn, retención y churn por razón**: solo de quien llegó a pagar. Una prueba que no pagó no es baja.
- **Pago atrasado**: sigue en el MRR hasta que se suspende la cuenta (ya no sale como baja y luego reactivación).
- **«Devuelto»**: en el mes de la devolución.
- Meses en hora de España; la previsión no proyecta con menos de 3 meses cerrados.

## 182. Métricas y Finanzas del super admin: mejoras (2026-11-22)

Migración `20270224100000_admin_metrics_finance_improvements` (se aplica sola): `mrr_forecasts`, `platform_finance_settings`, `platform_marketing_spend`, `platform_metric_annotations` (globales con REVOKE), `platform_alert_settings.alert_concentration_pct` (25) y `platform_business_goals.collected_target_monthly`. Sin variables nuevas.

**Después de desplegar, revisar en Finanzas → Margen → «Costes»** las estimaciones (las pasarelas no guardan su comisión real):

| Coste                      | Por defecto              |
| -------------------------- | ------------------------ |
| Stripe                     | 1,5 % + 0,25 € por cobro |
| Redsys                     | 0,4 %                    |
| Remesa SEPA                | 0,30 € por adeudo        |
| Dólar → euro (coste de IA) | 0,92                     |
| Cada correo enviado        | 0,001 €                  |

El gasto de marketing de cada mes se apunta ahí mismo (cuenta para el coste de adquisición). La precisión de la previsión empieza a llenarse con el cron mensual del worker.

## 183. Salud, Adopción y Uso del super admin: arreglos (2026-11-22)

Sin migración ni variables nuevas. Tarea nueva en el worker: `tenant-health.daily-snapshot` (03:20, hora de España) guarda la foto de salud del mes (la tendencia ya no depende de que alguien abra la página).

**Cambian cifras que ya se veían (a propósito):**

- **Salud**: por defecto solo clientes que pagan; pruebas (con su puntuación de activación), sin pagar y exentas en pestañas aparte. El último acceso cuenta el uso real de la sesión (la app instalada ya no parece inactiva) y la facturación mira si cada contrato factura dentro de su ciclo.
- **Adopción**: uso en los últimos 90 días; el control de accesos solo con puertas o accesos reales; la cuota, sin IVA (0 en prueba, «pagaría X»); candidatos por llegar a un límite con margen y solo con planes públicos.
- **Coste de IA**: con el precio de cada modelo (Opus 5.5 4/20 $, Sonnet 5.5 2/10 $, Haiku 5.5 0,10/0,50 $…); las variables `AI_COST_*` quedan de respaldo para modelos desconocidos.

## 184. Salud, Adopción y Uso del super admin: mejoras (2026-11-22)

Migración `20270226100000_admin_health_adoption_usage_improvements` (se aplica sola): `users.last_active_day`, tablas `tenant_activity_days`, `tenant_health_daily`, `platform_health_settings` (un registro con los pesos y umbrales por defecto) y `tenant_storage_usage_history` (copia la medición actual como la del mes en que se hizo). Todas globales del admin (`REVOKE` a `storageos_app`). Sin variables nuevas.

- **Actividad del equipo**: desde este despliegue se anota cada día de uso del panel (al entrar o al renovar la sesión, una vez por usuario y día). La frecuencia (días activos en 30) solo entra en la puntuación cuando el tenant lleve un mes de registro: hasta entonces la salud no cambia.
- **Foto diaria**: la tarea `tenant-health.daily-snapshot` (03:20, worker) guarda además la foto del día (historial de 90 días, mini gráfica de 8 semanas, se borra a los 400 días) y avisa al super admin cuando un cliente cae 15 puntos o más en una semana (aviso `health.drop`, una vez por caída en 7 días; también en los avisos de negocio).
- **Almacenamiento**: la medición diaria (`storage-usage.daily`) guarda también la del mes; la previsión necesita al menos dos meses medidos.
- **Ajustes** (Salud → «Ajustes» y Uso → «Ajustes», solo superadmin): pesos de los factores (deben sumar 100), puntos de caída y umbrales del consumo anómalo (3 veces la media de los 3 meses anteriores y por encima de 500 correos, 5 $ de IA o 1024 MB).
- **Avisos de negocio**: dos tipos nuevos, `health_drop` y `usage_anomaly`, en el resumen semanal y por chat si los avisos de negocio están activos.

## 185. Leads del super admin: arreglos (2026-11-22)

Migración `20270227100000_platform_leads_review` (se aplica sola): `platform_leads.awaiting_reply_since`. Sin variables nuevas.

- **CSV**: los textos que empiezan por `=`, `+`, `-` o `@` salen con `'` delante en todos los CSV del panel admin (leads, contacto, correos, facturas de suscripción, Negocio y Finanzas): una fórmula colada por el formulario de la web ya no se ejecuta en Excel.
- **Reasignar un lead mueve también la cartera del comercial** (decisión de Jota); si ya es cliente de un comercial, su cuenta no se toca.
- **Cambian cifras de Resultados (a propósito)**: el embudo no cuenta como contactados a quien se registró solo (sale aparte), la primera respuesta solo mide a quien escribe solo, «Pagan al mes» va sin IVA y el periodo empieza el día 1 del mes.
- Una prueba terminada solo pasa a «Perdido» a los 7 días, en solo lectura y sin cobros en marcha; un cliente que se da de baja pasa a «Cliente que se dio de baja».

## 186. Leads del super admin: mejoras (2026-11-22)

Migración `20270228100000_platform_leads_improvements` (se aplica sola): columnas nuevas en `platform_leads` (motivo de descarte, fusión, dirección de respuesta, reparto, parados, sin secuencia), `platform_lead_activities.attachments`, `platform_quote_offers.open_count/last_opened_at/open_notified_at` (las ya abiertas cuentan una vez y no vuelven a avisar) y tablas globales `platform_lead_settings`, `platform_lead_sequences` y `platform_lead_sequence_enrollments` (con `REVOKE` a `storageos_app`). Crea la secuencia por defecto «Si no contesta» (días 2, 5 y 10). Sin variables nuevas.

- **Respuestas por correo al hilo**: usa `INBOUND_EMAIL_DOMAIN` (la misma de los contactos de los tenants). Sin ella, los correos a los leads salen como hasta ahora (al comercial o al email del formulario) y las respuestas no vuelven a la ficha.
- **Secuencias automáticas**: activadas por defecto; empiezan solas con el primer correo o la propuesta de los leads abiertos y las manda el **worker** (tarea `platform-leads.sequences`, cada 15 minutos): redesplegar también el worker. Se pueden desactivar en Leads → Ajustes → «Correos automáticos».
- **Reparto automático**: apagado por defecto (Leads → Ajustes → «Reparto»). Plazo de primera respuesta 4 h y reasignación una vez; leads parados con 1/5/7/10 días según la fase y «alto valor» desde 150 € al mes sin IVA. La reasignación y los avisos de parados van en la vigilancia de los leads del API (cada 15 minutos).
- **Cambia «Hoy»**: sección nueva «Leads parados» (urgentes solo los de alto valor). La primera vez saldrán todos los parados de antes; se pueden apartar.
- **Alta rápida**: `/admin/leads/capture` (y «Alta rápida» en el panel de los comerciales): conviene guardarla en la pantalla de inicio del móvil.

## 187. Tenants del super admin: arreglos (2026-11-23)

Migración `20270301100000_admin_tenants_review` (se aplica sola): `users.tokens_valid_after`. Sin variables nuevas. Redesplegar api, worker y web.

- **Cerrar sesiones corta ya**: «Cerrar sesiones» de un usuario (soporte, cambio de contraseña…) invalida también su acceso en curso (401 `session_revoked`), no solo la renovación.
- **Cobros que ya no reactivan a quien se suspendió a mano**: un cobro de Stripe o un pago manual solo saca de la suspensión a quien se suspendió por impago (decisión de Jota). Al suspender, el panel avisa si Stripe, SEPA o Redsys siguen cobrando.
- **Quitar la exención**: el periodo empieza el día que se quita (un mes) y los extras manuales cobran en un mes; ya no aparecen meses de deuda por el tiempo exento.
- **Vaciar los datos de prueba**: se bloquea si el tenant ya pagó cuotas (`paid_subscription`) o hay cobros reales por pasarela (`live_gateway_payments`); la vista previa enseña en rojo las facturas emitidas.
- **Impersonación**: la sesión de solo lectura (ahora la opción por defecto) lleva los permisos del propietario para verlo todo; con cambios, no puede crear claves de API ni webhooks, traspasar la propiedad, invitar ni dar acceso al portal.
- **Rol soporte**: ve el documento de los inquilinos enmascarado (`***` + 4 últimos) y la lista llega a 500; sincronizar pagos y descargar el mandato SEPA pasan a ser de superadmin.
- **Anonimizar**: cancela antes la suscripción de Stripe (si Stripe no lo confirma, no anonimiza: 409 `stripe_cancel_failed`), da de baja el mandato SEPA y la tarjeta de Redsys y borra mucho más (tareas, comentarios, expedientes, registros de acceso, cámaras, correos de la plataforma, enlaces de un solo uso, dominio propio…).
- **Cambian cifras (a propósito)**: facturación, resumen y cabecera del tenant con las definiciones del Resumen (sin fianzas, sustitutivas solo la diferencia, inquilinos de prueba fuera, contratos vigentes y usuarios activos); el límite de IA = el propio (o el del plan) más los extras.
- **Aprobaciones**: caducan a los 30 días (al aprobar una vencida: 409 `approval_expired`).

## 188. Tenants del super admin: mejoras (2026-11-23)

Migración `20270302100000_admin_tenants_improvements` (se aplica sola): bajas y anonimizaciones programadas en `tenants`, pagos a mano anulados, usuario de la impersonación, estado del tenant en las aprobaciones, columnas y orden en las vistas guardadas, nota fijada del historial y tabla `tenant_data_exports` (con RLS). Sin variables nuevas. Redesplegar api, worker y web.

- **Cron nuevo** `admin-tenants.scheduled` (00:30, hora de España, en el **API**): aplica las bajas programadas que tocan y ejecuta las anonimizaciones cuyo periodo de gracia acaba.
- **Exportación en segundo plano**: la del super admin la genera la cola `reports` (en producción, el **worker**): hay que redesplegar el worker para que se procese. Avisa en la campana al terminar.
- **Dar de baja ≠ suspender**: «Dar de baja» corta todos los cobros y cuenta como baja; «Suspender» sigue siendo cortar el acceso un tiempo.
- **Anonimizar** pasa a cuatro pasos y, por defecto, con 30 días de gracia y aviso al propietario (0 = ahora).
- **Cambia a propósito**: la lista de Tenants incluye los anonimizados (pestaña «Bajas»), su ficha se abre con lo que queda y el rol soporte puede cortar las impersonaciones que abrió él.

## 189. Comerciales: reparto masivo de prospectos (2026-11-24)

Migración `20270303100000_sales_bulk_assign` (se aplica sola): en `platform_leads`, el lote del reparto (`sales_batch`), cuándo abrió el comercial el prospecto (`sales_seen_at`; lo que ya llevaban los comerciales queda como visto) y el aviso previo a la liberación (`sales_release_warned_at`). Sin variables nuevas. Redesplegar api y web.

- **Reparto desde la dirección**: «Importar y repartir prospectos» en Equipo comercial y en la ficha de cada comercial (CSV o Excel con vista previa), y «Repartir entre comerciales» en la selección de Tenants → Leads (lista). Solo el rol superadmin.
- **Duplicados** (decisión de Jota): sin comercial → se asigna; de otro comercial → no se toca (sale en la vista previa con su nombre); con cuenta → se omite.
- **Avisos**: un solo aviso por comercial y reparto, en su panel y por correo (remitente de «avisos al equipo»). Los prospectos le salen como «Nuevo para ti» hasta que los abre.
- **Cambia la liberación por inactividad** (decisión de Jota): también se liberan los que repartió la dirección, contando desde el reparto, pero **antes se avisa a la dirección** (campana del panel, con la lista) hasta 7 días antes. Tras el despliegue, los prospectos que ya estaban pasados del plazo no se liberan esa noche: primero se avisa y quedan libres a los 7 días.

## 190. Comerciales: cartera manejable (2026-11-24)

Sin migración ni variables nuevas. Redesplegar api y web (va apilada sobre el §189).

- **Prospectos del comercial en tres vistas** (`/admin/sales/leads`): «Por hacer» (la cola del día con su motivo: seguimientos atrasados y de hoy, nuevos sin tocar por cuota prevista, calientes sin hablar en 7 días y pruebas que acaban en 7 días), «Lista» y «Tablero» por fases. El aviso de un reparto (`?filter=new_for_you&batch=…`) abre la lista.
- **Modo llamadas** (`/admin/sales/leads/calls`, también desde «Hoy»): recorre la cola ficha a ficha; anotar el resultado (con su siguiente seguimiento) pasa al siguiente.
- **Lista sin corte de 500**: por páginas («Cargar más»), orden por prioridad, cuota prevista, último contacto o asignación, filtros por lote, ciudad, tamaño, temperatura, «sin tocar» y «nuevos para ti», vistas guardadas propias y acciones en lote (seguimiento, cadencia, fase y «no interesado», que de momento lo pierde con su motivo). En el móvil, tarjetas.
- **Clientes**: filtros (prueba que acaba, con deuda, con algo que ofrecer…), búsqueda, temperatura, lote, orden y vistas guardadas.
- Las vistas guardadas de los comerciales usan la misma tabla que las del panel (`super_admin_saved_views`, páginas `sales_leads` y `sales_clients`): un comercial solo ve y guarda las suyas de esas dos pantallas.
- Tras desplegar, mirar como comercial en el móvil «Prospectos» (las tres vistas) y el modo llamadas.

## 191. Comerciales: no interesados y recuperación (2026-11-24)

Migración `20270305100000_sales_recovery` (se aplica sola): `platform_leads.sales_archived_at`, `sales_recover_on`, `sales_recover_notified_at` y `do_not_contact`; `platform_sales_settings.recover_months`; tabla `sales_recoveries` (global, sin acceso del rol de la app) y `sales_commission_items.recovery_id`. Los perdidos que ya tenían los comerciales pasan a sus archivados y la migración `20270305110000_sales_recovery_backfill` les pone la fecha de volver a intentarlo según su motivo, contando desde que se perdieron (decisión de Jota): los perdidos hace más de ese plazo salen en «Para recuperar» desde el primer día. Sin variables nuevas. Redesplegar api y web (va apilada sobre el §190).

- **«No interesado»** (en la ficha, en lote y al anotar una llamada): el prospecto sale de la cartera activa a «Archivados» con la fecha de volver a intentarlo (propuesta por el motivo y editable) o como «No volver a contactar». Sigue siendo del comercial y, con fecha (o «No volver a contactar»), no se libera por inactividad.
- **Plazos por motivo** en Equipo comercial → Reglas del equipo (por defecto: no es el momento 6 meses, caro u otro programa 12, no responde 3, el resto y las bajas 12).
- **Al llegar la fecha**: «Para recuperar» en «Hoy» y en «Por hacer», y un aviso cada mañana (tarea `sales.recovery`, 08:10, en el API) al comercial; si ya no está activo, a la dirección. «Recuperar» lo devuelve activo con su historial.
- **«No volver a contactar»**: sin recordatorios, correos, secuencias ni cadencias; el reparto no lo da a nadie.
- **Clientes que se dan de baja**: pasan solos a los archivados de su comercial con recordatorio a 12 meses; si vuelven a contratar, el comercial cobra la mitad de la comisión (venta y cuota según su plan), marcada «Recuperación».
- **Recuperados** por comercial en «Mis comisiones» y en la comparativa del equipo; lista para la dirección en `GET /admin/sales-team/recoveries`.
- Tras desplegar, mirar como comercial (escritorio y móvil) «No interesado» en una ficha, «Prospectos» → «Archivados» y «Hoy»; como dirección, las Reglas del equipo y la comparativa.

## 192. Comerciales: carteras para la dirección (2026-11-24)

Migración `20270306100000_sales_portfolios_view` (se aplica sola): `platform_sales_settings.first_contact_alert_days` (5 por defecto) y `platform_leads.sales_first_contact_warned_at`. Sin variables nuevas. Redesplegar api y web (va apilada sobre el §191).

- **Equipo comercial → Carteras** (`/admin/sales-team/portfolios`, solo superadmin; soporte no la ve en el menú y el API le responde 403, igual que a los comerciales): todos los prospectos y clientes de todos los comerciales en una tabla con comercial, fase, temperatura, último contacto, siguiente paso, valor, días sin tocar, lote y archivado. Embudo por fases, archivados y «sin tocar» arriba; filtros (comercial o sin comercial, temperatura, nunca contactados o sin tocar en 7-90 días, lote, prospectos o clientes, activos o archivados), orden, «Cargar más» y CSV (hasta 5.000 filas).
- **Ficha en un panel lateral**: ficha comercial, cronología entera (llamadas, notas, correos, citas, propuestas, cadencias, seguimientos, reparto, archivo y recuperación) y lo que puede hacer la dirección: **nota al comercial** (le llega un aviso), **reasignar** (a otro o sin comercial), **editar la ficha comercial**, **mover de fase**, **archivar** y **recuperar**. Todo queda marcado «Dirección» en la cronología, en el registro de acciones (`admin.sales.direction_*`) y con aviso al comercial. Una nota o un cambio de la dirección no cuenta como contacto con el cliente (no mueve el último contacto ni lo saca de «sin tocar») ni como trabajo del comercial para la liberación por inactividad.
- La pestaña **Cartera** de la ficha de cada comercial usa esa misma tabla filtrada por él, con su embudo y sus sin tocar arriba («Pasar su cartera a otro» sigue debajo).
- **Aviso a la dirección**: en la tarea nocturna de comerciales (`sales.daily`, 03:40, en el API), los prospectos que repartió la dirección (en un reparto o a mano) sin primer contacto de su comercial en los días de Reglas del equipo («Avisarte si no llaman a un prospecto que repartiste en…», 0 = nunca) salen en un aviso con la lista, una vez por prospecto y reparto.
- Tras desplegar, mirar como dirección (escritorio y móvil) Equipo comercial → Carteras, abrir una cuenta y dejar una nota, y la pestaña Cartera de un comercial.

## 193. Seguimientos, Trials, En riesgo y Oportunidades: arreglos (2026-11-25)

Migración `20270307100000_risk_snooze_kind` (se aplica sola): `tenants.risk_snoozed_kind`. Los tenants ya ignorados en «En riesgo» (sin sección guardada) siguen ocultos en todas las secciones hasta que venza su plazo; lo que se ignore a partir de ahora solo se oculta en su sección. Sin variables nuevas. Redesplegar api y web.

- **Seguimientos**: los de los prospectos de los comerciales ya no salen en la bandeja de la dirección ni en «Hoy» (están en Carteras). Lo que crea un super admin desde la ficha, el playbook o las propuestas queda a su nombre salvo que diga otro (los automáticos, sin asignar). «Precio a medida» ya no se asigna al comercial (no podía verlo): va sin asignar con su nombre en la nota. Fechas en hora de España. La bandeja avisa si llega a su tope (500 de tenants, 300 de leads), avisa de los errores en vez de quedarse cargando, los leads tienen el mismo «Posponer» y «Quién se encarga» que los tenants y en el móvil las acciones van debajo del título.
- **Trials**: una prueba vencida que la tarea nocturna aún no ha cerrado sale como «Vencida» (también en En riesgo y en «Hoy»); «Vence hoy» y los días cuentan en hora de España. El rol soporte ya no ve «+14 días», la selección ni el lote (le daban 403). «+14 días» pide motivo y el lote dice cuáles se ha saltado y por qué.
- **En riesgo**: «Ignorar» oculta solo la sección en la que se pulsa (un impago o un fin de prueba nuevo sale igual) y «Hoy» no lo tiene en cuenta (tiene su propio «apartar»). Lista plegable «Ignorados» con la sección, hasta cuándo, el motivo y «Volver a mostrar». «Inactivos» son solo los que pagan y llevan más de 14 días de alta; las pruebas caducadas sin pagar (en solo lectura) tienen su propia sección. Textos claros («La cuota no se ha podido cobrar», «Debe desde»), el nombre lleva a la ficha y la fila dice si ya se lanzó el playbook (y el botón espera).
- **Oportunidades**: el mismo extra no se vuelve a proponer al mismo tenant en 14 días (409 `addon_offer_recent`); una sola prueba gratis por extra y tenant, también desde el panel (409 `addon_trial_used`); a suspendidos o de baja, nada (400 `tenant_not_live`); sin destinatarios no se activa la prueba ni se deja nada (400 `no_recipients`). La propuesta es comercial: no llega a quien se dio de baja de las ofertas y lleva su enlace de baja. Cámaras solo a quien usa el control de accesos de verdad; SEPA y automatizaciones cuentan inquilinos con contrato vivo; los extras de capacidad usan el 80 % (como Adopción) y cuentan lo que ya dan sus extras, y hay regla para el de usuarios. La página oculta por defecto a los tenants en prueba («Incluir pruebas»). El interés en funciones ya no cuenta lo que hace el soporte entrando como el tenant.
- Tras desplegar, mirar en el panel admin (escritorio y móvil) Seguimientos, Trials, En riesgo (ignorar una fila y verla en «Ignorados») y Oportunidades.

## 194. Seguimientos, Trials, En riesgo y Oportunidades: mejoras (2026-11-25)

Migraciones (se aplican solas): `20270308100000_followup_outcome` (`tenant_followups` y `platform_lead_followups` ganan `outcome` y `completed_by_id`) y `20270308110000_opportunity_dismissals_offers` (tablas de la plataforma `platform_opportunity_dismissals` y `platform_addon_offers`, sin acceso del rol de la app; rellena `platform_addon_offers` con las propuestas que ya constaban en el registro de acciones). Sin variables nuevas. Redesplegar api y web (va apilada sobre el §193).

- **Seguimientos** (`/admin/followups`): una sola bandeja para tenants y leads con pestañas Hoy, Atrasados, Próximos y Hechos (30 días, con quién lo cerró y «qué pasó»), buscador, filtro por responsable y por tipo, «Nuevo seguimiento» con buscador de tenant o lead, editar (título, nota, fecha, responsable), posponer, reasignar y marcar hechos varios a la vez. Al marcar hecho se puede escribir qué pasó (queda en la conversación del tenant o en la actividad del lead) y crear el siguiente seguimiento. El menú «Seguimientos» avisa de los atrasados tuyos o sin asignar.
- **Trials** (`/admin/trials`): cifras arriba (pruebas en curso, conversión del mes, días hasta pagar, ampliadas este mes), buscador, filtros (vencen esta semana, vencidas, sin usar, con uso real, por comercial), páginas de 25, progreso de la puesta en marcha con lo que falta y probabilidad de pagar con su motivo, comercial y lead de origen, escribir a varios con plantillas (sale como anuncio a esos tenants) y la pestaña «Caducadas sin pagar» (reabrir la prueba, pasar a un plan, escribir).
- **En riesgo** (`/admin/at-risk`): cuota en juego por fila y en total, secciones de más dinero a menos, quién lo lleva y último contacto, y dos secciones nuevas: «Baja programada» y «Cancelará al final del periodo» (se ignoran por sección, como las de la §193). Sigue siendo un solo endpoint (`GET /admin/tenants/at-risk`, ampliado). El playbook abre un diálogo con el correo propio del motivo (impago, prueba que vence o caducada, inactivo, salud baja, baja) y un mensaje opcional, con vista previa; se mantiene el enfriamiento de 14 días.
- **Oportunidades** (`/admin/opportunities`): ingreso posible por extra y en total (con «IVA incl.» o «sin IVA» según los precios de la plataforma), vista «Por cliente», buscador, estado de cada propuesta (enviada, probándolo, contratado, sin respuesta tras 14 días) y tasa de aceptación por extra en 90 días, «No le interesa» (30/90/180 días o siempre, con motivo; lista de descartados con deshacer), proponer a varios a la vez con vista previa de los correos y de los que se saltan, y «Al comercial» si el tenant tiene comercial (seguimiento en su prospecto y aviso en su campana).
- Tras desplegar, mirar como superadmin (escritorio y móvil) las cuatro pantallas, y como soporte que no salen los botones de escritura de Trials, En riesgo y Oportunidades.

## 195. Problemas de facturación y Dominios propios: arreglos (2026-11-26)

Migración `20270309100000_admin_custom_domain_health` (se aplica sola): `tenants.custom_domain_paused_verified_at`, `custom_domain_checked_at`, `custom_domain_check_ok` y `custom_domain_check_issue`. Sin variables nuevas. Redesplegar api, worker y web.

- **Dominio propio en pausa por plan.** Si un negocio con dominio activo deja de tener la función (cambio de plan, cortesía o prueba que caduca, extra que se quita), su dominio pasa a «En pausa»: `custom_domain_verified_at` queda en null (los enlaces de firma, portal, reserva, correos, avisos, web y CORS vuelven solos a la dirección de la plataforma, sin tocar los ~40 sitios que construyen enlaces) y la fecha de activación se guarda en `custom_domain_paused_verified_at`. Si recupera la función, se reactiva solo. Lo sincroniza `reconcileCustomDomainPause` (`common/custom-domain-pause.ts`) al cambiar de plan o de funciones desde el panel, al contratar o quitar un extra y al caducar una cortesía, y la tarea `custom-domains.plan-sync` (cada 10 minutos, API) como red de seguridad: tras un cambio hecho por otro camino (p. ej. el webhook de Stripe) puede tardar hasta 10 minutos.
- **Activar un dominio** (`POST /admin/tenants/:id/custom-domain/verify`) comprueba el plan, el DNS (principal y su forma con o sin `www`) y que responda por https; si no, 409 `custom_domain_not_ready` con el detalle por nombre. `{ "force": true }` («Activar igualmente», solo superadmin) salta las comprobaciones; sin la función del plan queda activo pero «En pausa». Al activar o desactivar, el tenant recibe un aviso en el panel y un correo a sus propietarios. «Desactivar» pide confirmación.
- **Vigilancia de los dominios activos**: tarea diaria `custom-domains.active-check` (06:40, API; con las mejoras del §196 la sustituye la comprobación completa `custom-domains.full-check`, que da el mismo estado y el mismo aviso) y «Comprobar ahora» en la fila. Si el DNS deja de apuntar o el https no responde, aviso al super admin `custom_domain.broken` (una vez por episodio) y la fila muestra «Ya no apunta». Un dominio pendiente cuyo DNS deja de apuntar pierde su «DNS listo desde…». Si el tenant cambia o quita su dominio, el super admin recibe `custom_domain.removed` («borra el Proxy Host de…»).
- **Problemas de facturación** (`/admin/billing-health`, también «Hoy»): salen los registros de Veri\*Factu que nunca llegaron a enviarse (más de 48 h pendientes o con el emisor fallando 3 veces seguidas, con el último error), las facturas aceptadas con errores, los envíos enteros fallidos o rechazados de los últimos 7 días (si no hay uno correcto después) y los tenants con Veri\*Factu activado y envío real sin certificado. Los certificados de propietarios cuentan y se nombran. Los tenants borrados, cancelados o con Veri\*Factu apagado, y el certificado de quien emite en Holded, ya no cuentan. La lista de facturas dice «se muestran las 50 más recientes de N». Con «Solo con problemas» desmarcado se ven también los tenants con Veri\*Factu activo y sano (último envío y modo: simulado, pruebas o real).
- «Reenviar» una factura a la AEAT pide confirmación y un motivo (3 caracteres como mínimo, `POST /admin/billing-health/invoices/:id/resend-aeat {reason}`), que viaja a la subsanación y queda en el historial del tenant y en el registro de acciones.
- Tras desplegar, mirar en el móvil y en escritorio **Dominios propios** (las tres listas, «Comprobar ahora», «Activar igualmente») y **Problemas de facturación**, y repasar los dominios que ya estaban activos: los que su plan no incluya pasan a «En pausa» en los 10 primeros minutos.

## 196. Problemas de facturación y Dominios propios: mejoras (2026-11-26)

Migración `20270310100000_admin_domains_ops` (se aplica sola): tablas globales (sin acceso del rol de la app) `platform_domain_checks` (cada comprobación completa de un dominio), `platform_domain_checklists` (casillas de la guía por tenant), `platform_domain_cleanups` (Proxy Hosts por borrar) y `platform_domain_settings` (un registro: aviso por correo al tenant, **apagado por defecto**). Sin variables nuevas. Redesplegar api y web (va apilada sobre el §195). `BillingModule` exporta ahora `VerifactuDispatcher`.

- **Problemas de facturación** (`/admin/billing-health`, ahora con pestañas): **Resumen** (lo de siempre), **Facturas** (lista por páginas de 25 con filtro por tenant y tipo —rechazada, con error, aceptada con errores, sin respuesta, sin enviar—, selección y acciones en lote de hasta 50, exportar a CSV de hasta 5.000 filas, y la ficha de cada una), **Envíos atascados** (emisores con registros en cola desde hace más de 30 minutos o con envíos fallidos seguidos, con el último error y «Reintentar ahora», solo superadmin), **Tenants** (todos los que tienen Veri\*Factu, también los sanos: modo —pruebas, real o simulado—, último envío correcto, pendientes y certificado, con «Avisar al tenant»), **Certificados** (calendario a 60 días, incluidos los de propietarios; quien emite en Holded no cuenta) y **Otros** (primera factura sin emitir, factura de suscripción sin NIF o domicilio, sin serie por defecto, sin datos fiscales).
- **Ficha de la incidencia**: mensaje completo de la AEAT, código, qué hay que hacer (tabla de códigos frecuentes en `packages/shared/src/admin/billing-ops-health.ts`, orientativa: manda el mensaje de la AEAT), el registro y su historial, y acciones: consultar, reenviar con motivo obligatorio (superadmin; queda en el historial del tenant y en el registro de acciones), copiar el XML guardado y abrir la ficha del tenant (la impersonación de solo lectura se lanza desde allí).
- **Avisos al tenant** con el correo ya redactado (certificado a punto de caducar, falta el certificado, facturas rechazadas, Holded para revisar), vista previa y mensaje opcional; no se repite el mismo aviso al mismo tenant en 7 días. Queda en el historial del tenant.
- **Dominios propios** (`/admin/custom-domains`): «Comprobar ahora» hace la comprobación completa (DNS de la raíz y de `www`, respuesta https con su tiempo y validez y caducidad del certificado; en el servidor se conecta solo a dominios válidos que no resuelvan a direcciones internas) y deja el resultado en la fila; «Comprobar todos»; buscador y filtros (pendientes, activos, en pausa, con problemas); «Cómo se activa» (registros DNS exactos y pasos de Nginx Proxy Manager para copiar, con casillas de lo hecho); «Historial» por dominio; dominio de correo del tenant en la fila.
- **Una sola vigilancia** (tarea `custom-domains.full-check`, 06:40, en el API; sustituye a la `custom-domains.active-check` del §195): comprueba cada día los dominios activos y en pausa con la comprobación completa (DNS, https y certificado) y guarda el resultado en las mismas columnas del §195 (la fila dice «Responde», «Ya no apunta», «No responde por https» o «Certificado con problema»). Si un activo deja de responder, un único aviso por episodio (`custom_domain.broken`); un dominio en pausa no avisa (sus enlaces ya usan la plataforma). El certificado avisa a 14, 7 y 1 días (`custom_domain.cert_expiring`, una vez por hito) y, con el interruptor de la página activado, se escribe al tenant (como mucho cada 3 días por problema).
- **Pendiente de limpiar**: cuando un tenant cambia o quita su dominio ya activado, en pausa o con el DNS listo, llega un único aviso (`custom_domain.removed`, del §195) y queda en la página el Proxy Host de NPM que hay que borrar, con «Hecho».
- Un dominio **en pausa** (su plan no incluye la función) es un estado propio: filtro «En pausa», comprobaciones e historial, y nunca cuenta como activo ni como «con problemas» por la función.
- Las facturas con problemas, los conteos, la lista y «Hoy» usan un único criterio (`aeatProblemWhere`, del §195): envíos atascados, aceptadas con errores, sin tenants de baja ni con Veri\*Factu apagado o simulado, y el certificado solo cuenta con envío real y sin Holded.
- Tras desplegar: abrir «Comprobar todos» en Dominios propios y revisar la lista; decidir si se activa el aviso por correo a los tenants.

## 197. SEO Avanzado, PR 1: proyectos y Search Console (2026-11-26)

Migraciones (se aplican solas): `20270311100000_seo_advanced_base` (tablas `seo_projects`, `seo_project_domains`, `seo_gsc_metrics` y `seo_sync_runs`, con su política de filas: lo de la plataforma tiene `tenant_id` nulo y el rol de la app no lo ve) y `20270311110000_seo_migrate_search_console` (crea la función `seo_migrate_search_console()` y la ejecuta: cada tenant con Search Console conectado en «SEO local» recibe su proyecto, su dominio principal y una copia de lo descargado —totales por día, por dispositivo y búsqueda × página—; las tablas antiguas no se tocan y siguen alimentando «Posiciones en Google»). Redesplegar api, worker y web.

- **Cola nueva `seo`** (en el worker): las descargas de Search Console. El worker importa `SeoAdvancedModule`; al arrancar vuelve a poner en la cola lo que quedó a medias.
- **Cron `seo.gsc-daily`** (07:00 en España, worker): últimos 5 días de cada dominio conectado de la plataforma y de los tenants con SEO Avanzado (activos o en prueba). Un dominio sin la carga inicial hecha (los que vienen de «SEO local») hace la inicial (16 meses).
- **Extra nuevo «SEO Avanzado»** (`addon-seo-advanced`, 199 €/mes, función `seo_advanced`, incluye «SEO local»): lo siembra el bootstrap. Revisar el precio y la descripción en `/admin/addons`.
- Variables opcionales: `SEO_GSC_INITIAL_DAYS` (486, días de la carga inicial) y `RETENTION_SEO_GSC_DETAIL_DAYS` (760: los cruces búsqueda × página y búsqueda × país se borran a los 25 meses; el resto no caduca). Usa la cuenta de servicio de siempre (`GSC_SERVICE_ACCOUNT_JSON`).
- Tras desplegar: en el panel admin → SEO → Proyectos, crear el proyecto de `trasteros.pro`, añadir `sc-domain:trasteros.pro` (la cuenta de servicio debe estar como usuario de la propiedad), comprobar el acceso y esperar a que termine la carga inicial (barra de progreso; con 16 meses tarda unos minutos). Mirar el resumen de 28 días y compararlo con el panel de Search Console (clics e impresiones deben coincidir). En «Sistema y colas», la cola `seo` sin fallos. En «Proyectos de los tenants», GUÁRDALO con su proyecto migrado (sin el extra no se descarga: activarlo como cortesía desde su ficha si se quiere).

## 198. SEO Avanzado, PR 2: dominio secundario, Excel históricos y panel (2026-11-26)

Migración (se aplica sola): `20270312100000_seo_advanced_panel` (`seo_project_domains.verification` —`own` en todos los existentes—, tablas `seo_gsc_imports` y `seo_gsc_import_rows` con su política de filas, y `seo_gsc_metrics.source` —`api` en todo lo existente— + `import_id`). Redesplegar api, worker y web.

- **Dominio secundario de otra web**: un tenant puede añadir como secundaria una propiedad de Search Console que no sea «suya» en TrasterOS si nuestra cuenta de servicio tiene acceso a ella, no es de la plataforma y no la usa nadie más (ni otro tenant ni un proyecto de TrasterOS). El principal sigue siendo solo una web del negocio. Para GUÁRDALO: pedir que añadan la cuenta de servicio como usuario de `trasterosmislata.es` en Search Console y añadirlo desde Análisis → SEO Avanzado → Dominios.
- **Importar histórico**: en la ficha del proyecto (admin, solo los de la plataforma) y en Análisis → SEO Avanzado (tenant, `settings:manage`) → «Importar histórico». Acepta el Excel o el zip de CSV que exporta Search Console (Rendimiento → Exportar), en español o en inglés, hasta 20 MB. Primero enseña la vista previa (periodo, filas por pestaña, días que ya tiene la API y los que se añadirán, filtros) y después importa. El mismo fichero no entra dos veces.
- **Panel nuevo** en las dos fichas (sustituye al resumen de la PR 1): periodos de 7, 28 y 90 días, 6 y 12 meses y a mano; comparación con el periodo anterior y con el mismo del año pasado (si hay datos); gráficos de clics, impresiones, CTR y posición; por dispositivo, país y tipo de búsqueda; búsquedas y páginas con variación, buscador, orden, «Cargar más», CSV y su cruce. Panel admin → SEO → Proyectos: tabla «Todos los proyectos, últimos 28 días».
- El módulo se parte en dos: `SeoAdvancedModule` (núcleo, también en el worker) y `SeoAdvancedHttpModule` (rutas, panel e importación, solo en el API). El worker no cambia de dependencias.
- Tras desplegar: abrir el proyecto de `trasteros.pro` y comprobar que los clics e impresiones de 28 días coinciden con Search Console; exportar de Search Console un Excel de hace más de 16 meses, importarlo y ver que en «12 meses» o con «Personalizado» aparecen esos días marcados «Importado» y que la comparación con el año anterior se activa.

## 199. SEO Avanzado, PR 3: SISTRIX (2026-11-26)

Migración (se aplica sola): `20270313100000_seo_sistrix` — `seo_projects.use_platform_sistrix`; columnas nuevas en `seo_sync_runs` (`data_type`, `progress`, `items_*`, `paused_*`, `credits_used`); tablas `seo_provider_connections`, `seo_sync_settings`, `seo_competitors`, `seo_project_keywords`, `seo_keyword_metrics`, `seo_domain_metrics`, `seo_domain_keywords`, `seo_serp_results`, `seo_domain_opportunities`, `seo_backlink_targets`, `seo_ai_visibility`, `seo_api_requests` y `seo_api_cache` (con su política de filas; el `tenant_id` es el dueño de la conexión con que se pidió el dato, nulo = la plataforma) y las globales `seo_keywords` y `seo_oauth_states` (con `REVOKE` para el rol de la app). Redesplegar api, worker y web.

- **Dependencia nueva**: `@modelcontextprotocol/sdk` 1.32.2 (api y worker), el SDK oficial del MCP. Viene en la imagen; no hay que instalar nada.
- **Módulos**: las tandas, los clientes de SISTRIX y sus crons van en el núcleo `SeoAdvancedModule` (también en el worker); el OAuth, las integraciones y las rutas de datos, en `SeoAdvancedHttpModule` (solo el API).
- **Cola nueva `seo-sistrix`** (worker, concurrencia 1) y **crons** `seo.sistrix-schedule` (cada hora, minuto 15), `seo.sistrix-resume` (00:05 de Madrid) y `seo.sistrix-daily` (06:30). Salen en Sistema y colas.
- **Variables opcionales**: `RETENTION_SEO_API_REQUESTS_DAYS` (90, registro de peticiones a SISTRIX) y `SISTRIX_MODE=stub` (solo desarrollo: simula SISTRIX). La conexión y las claves no van en variables: se configuran en el panel y se guardan cifradas con `MASTER_ENCRYPTION_KEY`. `API_BASE_URL` y `WEB_BASE_URL` deben ser las de producción: la dirección de vuelta del OAuth es `${API_BASE_URL}/v1/admin/seo/sistrix/callback`.
- **Tras desplegar**: panel admin → SEO → Integraciones → «Conectar SISTRIX» con la cuenta de Jota (se abre SISTRIX, se autoriza y se vuelve al panel con «SISTRIX conectado»). Comprobar que salen las herramientas y que «Probar la conexión» da la visibilidad de trasteros.pro. La API clásica queda desactivada: solo si se quiere poder «Continuar por API» cuando el MCP agote la cuota, poner la clave, un presupuesto semanal pequeño y activarla. En la ficha del proyecto de trasteros.pro añadir competidores y palabras y «Sincronizar ahora» la visibilidad. Para GUÁRDALO: en su proyecto (Proyectos de los tenants) marcar «Usar la conexión de SISTRIX de la plataforma».

## 200. SEO Avanzado, PR 4: motor de oportunidades (2026-11-26)

Migración (se aplica sola): `20270314100000_seo_opportunities` — `seo_projects.opportunity_settings` (umbrales; los pesos siguen en `weights`) y `seo_projects.opportunities_calculated_at`; tabla `seo_opportunities` (proyecto, dominio, tipo, clave estable, puntuación y factores, métricas, estado, motivo al descartar, asignación, notas y fechas) con su política de filas (`tenant_id` del proyecto, nulo = la plataforma). Se borra al anonimizar un tenant. Redesplegar api, worker y web.

- **Sin variables nuevas ni dependencias.** El cálculo va en el núcleo `SeoAdvancedModule` (también en el worker); las rutas, en `SeoAdvancedHttpModule`.
- **Cola**: job nuevo `opportunities` en la cola `seo` (lo procesa el worker): un recálculo pendiente por proyecto (`seo-opp-<proyecto>`), a los 60 s de terminar una descarga de Search Console o una tanda de SISTRIX de oportunidades, palabras de dominios o métricas. No bloquea la descarga.
- **Tras desplegar**: en la ficha del proyecto de trasteros.pro (y en GUÁRDALO desde su panel) pulsar «Recalcular ahora» en Oportunidades para tener la primera lista sin esperar a la descarga de mañana. Revisar con Jota los pesos y umbrales por defecto (botón de ajustes de la tarjeta) con los datos reales.

## 201. SEO Avanzado, PR 5: diagnóstico (2026-11-26)

Migración (se aplica sola): `20270315100000_seo_diagnostics` — `seo_projects.diagnostic_settings` (umbrales de canibalización y reglas de indexación; vacío = los de por defecto) y `seo_projects.diagnostics_calculated_at`; tablas `seo_cannibalizations` y `seo_index_findings` (estado, notas y fechas, con su política de filas; `tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant); índice `seo_gsc_metrics (domain_id, grain, query, date)` para la evolución de cada palabra (en una tabla grande tarda unos segundos en crearse). Redesplegar api, worker y web.

- **Sin variables nuevas ni dependencias.** El cálculo va en el núcleo `SeoAdvancedModule` (también en el worker) y corre en el mismo job `opportunities` de la cola `seo`, después de las oportunidades; las rutas, en `SeoAdvancedHttpModule`.
- **Mapas del sitio**: se enseña lo que da la API de Search Console (URL enviadas, avisos y errores); no se descarga el contenido de cada mapa.
- **Tras desplegar**: en la ficha del proyecto de trasteros.pro (y en GUÁRDALO desde su panel) pulsar «Recalcular» en «Palabras seguidas y diagnóstico» para no esperar a la descarga de mañana. Revisar con Jota las reglas de indexación por defecto (Ajustes de la tarjeta) y añadir las de cada web (por ejemplo los centros de demostración). Dar de alta las palabras desde Search Console o importar el Excel de palabras objetivo, y poner la URL objetivo de las principales (o aceptar la propuesta).

## 202. SEO Avanzado, PR 6: actuaciones y tareas (2026-11-26)

Migración (se aplica sola): `20270316100000_seo_plan` — tablas `seo_changes` (actuaciones: día y hora del cambio, tipo, URLs como se apuntaron y normalizadas, palabras, enlaces a la oportunidad, canibalización, hallazgo y tarea, y quién la apuntó) y `seo_tasks` (tareas: tipo, estado, prioridad, responsable, fechas límite y de publicación, URL, palabras, orden en su columna, enlaces y los avisos ya dados), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma). Se borran al anonimizar un tenant. Redesplegar api, worker y web.

- **Sin variables nuevas ni dependencias.** El antes y después no se guarda: se calcula al abrir la lista o la ficha desde `seo_gsc_metrics`.
- **Cron nuevo** `seo.tasks-due` (08:00 de Madrid, en el worker): avisa de las tareas abiertas que vencen hoy o van atrasadas (una vez por tarea y día). Sale en Sistema y colas.
- **Avisos**: en el tenant, notificaciones del panel (`seo.task_assigned`, `seo.task_due`); en la plataforma, avisos del super admin con destinatario (también por push si lo tiene activado).
- **Tras desplegar**: en la ficha del proyecto de trasteros.pro (y en GUÁRDALO desde su panel), sección «Plan»: apuntar como actuaciones los cambios hechos en las últimas semanas (con su fecha, URL y palabras) para tener ya su comparación a 7 y 28 días, y pasar al tablero lo que haya pendiente de las oportunidades y la canibalización («Crear tarea» en su ficha).

## 203. SEO Avanzado, PR 7: importación de los Excel maestros (2026-11-26)

Migración (se aplica sola): `20270317100000_seo_master_import` — tablas `seo_master_imports` (cada maestro importado, con su Resumen, sus reglas, lo que hizo cada hoja y las filas con aviso), `seo_master_import_items` (lo que creó o rellenó, con los valores que puso, para deshacerlo al borrar) y `seo_keyword_groups` (grupos del catálogo con prioridad, URL objetivo y nota), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant); columna `master_import_id` en `seo_project_keywords`, `seo_competitors` y `seo_tasks` (origen; `SET NULL` al borrar la importación) y en `seo_keyword_metrics`, `seo_domain_keywords` y `seo_gsc_imports` (se borran con ella); `seo_tasks.external_ref` (P01… del plan). Redesplegar api y web (el worker no cambia).

- **Sin variables nuevas ni dependencias.** El lector de Excel de las importaciones (`apps/api/src/modules/imports`) ahora abre también los Excel del OpenXML SDK (prefijo `x:` y destinos absolutos), que exceljs no leía: los normaliza con jszip antes de abrirlos. Vale para todas las importaciones (inquilinos, trasteros, contratos, Search Console…).
- **Importar un maestro**: en la ficha del proyecto (admin, solo los de la plataforma y con el rol superadmin) y en Análisis → SEO Avanzado (tenant, `settings:manage`) → «Importar maestro». El dominio de la hoja Resumen tiene que ser uno del proyecto. Primero enseña qué hace cada hoja (nuevas, rellenadas, que ya estaban y omitidas con el motivo) y después importa. El mismo fichero no entra dos veces; una versión nueva no pisa lo cambiado a mano ni duplica las tareas del plan.
- **Tras desplegar**: importar `SEO_maestro_TRASTEROS_PRO.xlsx` en el proyecto de trasteros.pro (panel admin → SEO → Proyectos) y `SEO_maestro_GUARDALO.xlsx` desde el panel de GUÁRDALO (Análisis → SEO Avanzado, con su dominio `guardalobox.es` dado de alta). En local, con los ficheros reales: trasteros.pro 185 palabras nuevas y 2 rellenadas (39 «sin seguir»), 40 con métricas de SISTRIX, 86 posiciones de la competencia (3 repetidas, se guarda la mejor), 9 competidores, 17 grupos y 15 tareas; de Search Console no entra ningún día porque los 130 ya los tiene la API. GUÁRDALO: 118 palabras (42 «sin seguir»), 36 con métricas, 132 posiciones (12 repetidas), 7 competidores, 16 grupos, 12 tareas y 51 días de Search Console. Revisar luego las fechas límite de las tareas (cuentan desde el día de la importación) y la intención de las palabras «Mixta» (se quedan sin intención para que la deduzcan SISTRIX o las reglas).

## 204. SEO Avanzado, PR 8: conversiones, alertas e informes (2026-11-26)

Migración (se aplica sola): `20270318100000_seo_advanced_reports` — tablas `seo_conversions_daily` (conversiones de Google por día, tipo y página de entrada), `seo_alerts` (una viva por clave, índice parcial) y `seo_reports` (informes enviados; el cron, uno por proyecto y periodo), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant, también los PDF de `<tenant>/seo-reports/`); `seo_projects.alert_settings`, `report_settings`, `platform_conversions`, `conversions_calculated_at` y `alerts_checked_at`; página de entrada y origen donde faltaban: `leads.landing_path`, `waitlist_entries.utm_source/utm_medium/utm_campaign/landing_path`, `platform_contact_messages.kind/utm_*/landing_path` y `tenants.signup_utm_*/signup_landing_path`. Redesplegar api, worker y web.

- **Sin variables nuevas ni dependencias.** El PDF lo dibuja Puppeteer (ya en las imágenes de api y worker) y se guarda en el bucket privado `reports`.
- **Crons nuevos**: en el worker, `seo.conversions-daily` (05:15 de Madrid: recalcula los últimos 7 días de cada proyecto), `seo.report-weekly` (lunes 09:00) y `seo.report-monthly` (día 3, 09:00); en el API, `seo.alerts` (cada hora, minuto 20; solo mira los proyectos con datos nuevos o sin mirar desde hace 6 horas). Las alertas van en el API porque los avisos de la plataforma por Telegram o Slack salen del panel admin.
- **SEO local**: con SEO Avanzado y el informe mensual del proyecto activado (lo está por defecto), el informe mensual de «Posiciones en Google» no se envía (le llega el nuevo, que lo incluye); igual con su aviso de caída de clics si la alerta `clicks_drop` está activa. Si el tenant apaga el informe o la alerta en SEO Avanzado, vuelven los de SEO local.
- **Atribución**: la web manda ahora la página de entrada (`landingPath`) con la reserva, el contacto, la lista de espera, el formulario de trasteros.pro y el registro; lo anterior a este despliegue no la tiene y sale como «No se sabe».
- **Tras desplegar**: en la ficha del proyecto de trasteros.pro, en «Lo que trae Google», comprobar que dice que cuenta lo de la plataforma (si el dominio no es el de `WEB_BASE_URL`, marcarlo a mano) y pulsar «Recalcular»; en GUÁRDALO, lo mismo desde su panel. Revisar con Jota los umbrales de las alertas (Ajustes de la tarjeta) y a quién le llegan los informes (el mensual sale activado; el semanal, no), y probar «Enviármelo ahora» para ver el PDF real.

## 205. SEO Avanzado, PR 9: inspección de URL y PageSpeed (2026-11-26)

Migración (se aplica sola): `20270319100000_seo_url_inspection` — tablas `seo_url_inspections` (cada inspección de URL con lo que dijo Google, histórico; también las que esperan a la cuota) y `seo_pagespeed_runs` (cada medición de PageSpeed por URL y estrategia, histórico), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant); `seo_projects.technical_settings`, `technical_updated_at` y `pagespeed_scheduled_at`; índice `seo_index_findings (project_id, evidence)`. Redesplegar api, worker y web.

- **Variable nueva (opcional)**: `PAGESPEED_API_KEY` en api y worker (ya está en `x-app-env` de `docker-compose.portainer.yml`). Es gratuita: Google Cloud (el mismo proyecto de la cuenta de servicio vale) → APIs y servicios → Biblioteca → activar «PageSpeed Insights API» → Credenciales → Crear credenciales → Clave de API, y restringirla a esa API. Con clave, Google deja unas 25.000 mediciones al día; sin ella funciona, pero con una cuota muy baja y compartida y responde 429 a menudo (las mediciones fallan y se ve en la pantalla). `PAGESPEED_MODE=stub` simula en desarrollo.
- **Search Console**: la inspección usa la misma cuenta de servicio y el mismo ámbito de solo lectura (`webmasters.readonly`): la documentación de la URL Inspection API admite ese ámbito, así que **no hace falta dar permiso completo** a la cuenta en la propiedad; basta el usuario restringido que ya tiene. Comprobar que la API «Google Search Console API» sigue activada en el proyecto (es la misma). Cuota de Google: 2.000 inspecciones al día y 600 al minuto por propiedad; aquí se cuentan por día de la hora del Pacífico, con un tope propio por proyecto (200 en un tenant, 1.000 en la plataforma) editable en la pestaña «Técnico».
- **Crons nuevos** (en el worker, hora de España): `seo.inspection-batch` (06:30; solo los proyectos con el lote activado, apagado por defecto), `seo.inspection-queue` (cada hora, minuto 20: lo que esperaba a que se reiniciara la cuota) y `seo.pagespeed-weekly` (lunes 04:30: la portada, las URL objetivo de prioridad alta y las páginas con más clics, en móvil y ordenador). Jobs nuevos `url-inspections` y `pagespeed` en la cola `seo`.
- **Web**: la página de un proyecto SEO (panel admin y Análisis → SEO Avanzado) pasa a pestañas (Rendimiento · Palabras y diagnóstico · Oportunidades · Competencia · Técnico · Plan · Informes y alertas · Ajustes), con la pestaña en la URL (`?tab=`); los enlaces de avisos y correos con ancla (`#alertas`, `#informes`, `#plan`) abren su pestaña.
- **Qué comprobar tras desplegar**: en trasteros.pro (y en GUÁRDALO desde su panel), pestaña «Técnico» → «Inspeccionar URL» con la portada: debe salir «Indexación confirmada (fecha)» y «Hoy: 1 de 1.000 inspecciones». Si da 403, la cuenta de servicio no está en esa propiedad. Medir la portada en «Velocidad» y comprobar que a los 30 s aparecen las puntuaciones y, si la web tiene visitas, los datos de usuarios reales. Decidir con Jota si se activa el lote diario y su tamaño, y revisar el umbral de la alerta de velocidad (Ajustes de «Alertas»).

## 206. SEO Avanzado, PR 10: rastreador (2026-11-26)

Migración (se aplica sola): `20270320100000_seo_crawler` — tablas `seo_crawls` (cada rastreo; uno vivo por proyecto), `seo_crawl_pages` (cada URL de cada rastreo; se conservan los 10 últimos rastreos de cada proyecto) y `seo_crawl_issues` (incidencias con su ciclo de vida), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant); `seo_projects.crawl_settings`. Redesplegar api, worker y web. Sin variables nuevas.

- **Qué es**: un rastreador propio (peticiones HTTP, sin navegador sin cabeza) que recorre la web del proyecto como Google, respetando su robots.txt, y saca las incidencias técnicas en la pestaña «Técnico» → «Rastreo». Agente de usuario: `TrasterOS-SEO-Crawler/1.0 (+https://trasteros.pro/rastreador)`; la página `/rastreador` de la web explica qué es y cómo pararlo (`User-agent: trasteros-seo-crawler` / `Disallow: /`).
- **Seguridad**: solo pide páginas de los dominios del proyecto (con y sin `www`), comprueba la IP al conectar en cada redirección (nada privado, de loopback ni de metadatos), sigue como mucho 5 redirecciones, corta a los 3 MB y a los 15 s por petición, una petición a la vez con pausa (1 s por defecto) y un tope de páginas (500 en un tenant, 2.000 en la plataforma) y de tiempo por rastreo. Si en el servidor hay un cortafuegos de salida, debe dejar salir al worker por 80/443 hacia las webs de los proyectos.
- **Cola y crons nuevos** (en el worker): cola `seo-crawl` (concurrencia 2: dos proyectos a la vez como mucho; sale en Panel admin → Sistema y colas) y cron `seo.crawl-weekly` (cada hora, minuto 5, hora de España): el rastreo semanal de los proyectos que lo tienen activado en ese día y hora. **En la plataforma va encendido por defecto** (lunes a las 03:00); en los tenants, apagado (lo activan en Ajustes del rastreo). Al arrancar el worker, los rastreos que quedaron en cola o a medias vuelven a la cola y siguen donde iban.
- **Rutas excluidas**: en «Rastreo» → «Ajustes», una por línea: `/ruta` deja fuera esa ruta y lo que cuelga de ella, `?parámetro` las URL con ese parámetro y `*texto*` las que lo contienen. Útil para listados con paginación o filtros infinitos.
- **Qué comprobar tras desplegar**: en trasteros.pro, pestaña «Técnico» → «Rastrear ahora»; a los pocos minutos deben salir el resumen (páginas, robots.txt y mapas del sitio leídos) y las incidencias. Revisar que lo bloqueado por robots.txt (el panel, el área de clientes, la firma, el pago) sale como «Bloqueada por robots.txt» y no como pedida, y que «Huérfanas» y «Enlazado interno» tienen sentido. En los registros de Nginx Proxy Manager se ven las peticiones con el agente de usuario. Si el rastreo falla con «robots.txt no responde», comprobar que `https://trasteros.pro/robots.txt` responde 200. Decidir con Jota si se activa el semanal en GUÁRDALO.

## 207. SEO Avanzado, PR 11: asistente y borradores de contenido (2026-11-26)

Migración (se aplica sola): `20270321100000_seo_ai` — tablas `seo_ai_conversations`, `seo_ai_messages`, `seo_ai_actions` (acciones propuestas por el asistente) y `seo_content_briefs` (borradores de contenido), con su política de filas (`tenant_id` del proyecto, nulo = la plataforma; se borran al anonimizar un tenant), y la tabla global `platform_ai_usage_events` (consumo de IA de la plataforma, sin tenant; con su REVOKE). Redesplegar api y web (el worker no cambia de comportamiento, pero se redespliega con el resto). Sin variables nuevas: usa la IA ya configurada en Panel admin → Plataforma → Asistente IA.

- **Qué es**: pestaña «Asistente» en cada proyecto de SEO Avanzado (panel admin y tenant) con un chat que responde con las cifras del proyecto (Search Console, SISTRIX, rastreo, inspecciones, plan…) y su origen y fecha, y los «Borradores de contenido» (briefs) con 3 propuestas de título y descripción. «Preparar contenido» en la ficha de una palabra seguida, de una oportunidad y en cada grupo de palabras (vista por grupo).
- **Coste**: en los tenants va incluido en SEO Avanzado y gasta del límite mensual de consultas de IA del negocio (o su clave propia); se ve aparte en Panel admin → Uso por tenant («Asistente de SEO»). En el panel admin gasta con la clave de la plataforma, sin límite, y aparece como «Uso de la propia plataforma» en Plataforma → Asistente IA.
- **Seguridad**: solo lee; lo que propone (tareas, actuaciones, poner una oportunidad en curso, seguir una palabra) se hace al confirmarlo. El texto de fuera (competencia, páginas rastreadas, mensajes de Google) llega al modelo marcado como dato. Pasar un brief a borrador crea la entrada del blog **sin publicar**.
- **Qué comprobar tras desplegar**: en trasteros.pro, pestaña «Asistente» → «¿Qué páginas han caído este mes?»: debe consultar los datos y citar Search Console con fechas. Preparar un brief desde una palabra seguida y revisar que las propuestas traen su longitud; pasarlo a borrador y comprobar que la entrada del blog de la plataforma queda sin publicar. En GUÁRDALO, lo mismo con el blog del negocio (necesita Web Premium). Revisar el gasto en Plataforma → Asistente IA al cabo de unos días.

## 208. SEO Avanzado, PR 12: Google Analytics y visibilidad en IA (2026-11-26)

Migración (se aplica sola): `20270322100000_seo_ga4_ai_visibility` — `seo_projects.ga4_*` (la propiedad de GA4 del proyecto y su estado) y `ai_visibility_settings` (prompts que se siguen); tablas `seo_ga4_landing_daily` (tráfico orgánico de Google por página de entrada y día), `seo_ai_prompts` y `seo_ai_sources` (visibilidad en buscadores de IA), con su política de filas (se borran al anonimizar un tenant); `seo_ai_visibility.subject_type` (dominio o marca) con su índice único rehecho. Redesplegar api, worker y web. Sin variables nuevas.

- **Google Analytics (Data API)**: usa la misma cuenta de servicio que Search Console y Marketing (`GSC_SERVICE_ACCOUNT_JSON`). En el proyecto de Google Cloud de esa cuenta tiene que estar activada «Google Analytics Data API» (ya lo estaba para Marketing, §35). Para cada propiedad: Google Analytics → Administrar → Gestión del acceso a la propiedad → «+» → añadir el correo de la cuenta de servicio (sale en la pantalla, con un botón para copiarlo) con el rol **Lector**. El **ID numérico de la propiedad** está en Administrar → Detalles de la propiedad → «ID de la propiedad» (solo números; no es el «G-…» del ID de medición de la web, que es lo que va en `platform_website.seo` y en Marca y SEO del tenant).
- **Dónde se conecta**: en la ficha del proyecto → pestaña «Ajustes» → «Google Analytics» (en el panel admin, el rol superadmin y solo en los de la plataforma; en el tenant, quien puede configurar). En un negocio que ya tiene GA4 conectado en Marketing sale «Usar esa conexión»: no hay que poner nada más. La carga inicial (16 meses) va por la cola `seo` y tarda unos minutos.
- **Cron nuevo** (en el worker): `seo.ga4-daily` (07:20, hora del proceso: el cron no fija zona horaria): descarga los últimos días de los proyectos con GA4 conectado (los de los tenants, solo con SEO Avanzado). Job nuevo `ga4-sync` en la cola `seo`.
- **Visibilidad en IA**: va en la tanda «Visibilidad en IA» de SISTRIX (mensual por defecto, Integraciones → frecuencias) y solo por el MCP; sin cambios de configuración. Revisar en Panel admin → SEO → Integraciones que el MCP sigue conectado. Por proyecto, unas 25–45 consultas al mes (sin créditos por el MCP; cuenta en el tope diario de peticiones del fondo).
- **Qué comprobar tras desplegar**: en trasteros.pro, «Ajustes» → «Google Analytics» → conectar la propiedad de la plataforma; a los pocos minutos, en «Rendimiento», la tabla «Páginas: Google, Analytics y conversiones» debe tener sesiones (si da «no puede leer la propiedad», falta el permiso de Lector). En GUÁRDALO, «Usar esa conexión» si tiene GA4 en Marketing. En «Competencia» → «Visibilidad en IA», sincronizar y comprobar que salen tu dominio, tu marca (pon los términos de marca en el proyecto si faltan) y los competidores, y los prompts en los que sale la competencia y tú no; probar «Preparar contenido» en uno. Revisar con Jota el umbral de la alerta «Dejas de salir en los buscadores de IA» (Alertas → Ajustes).

## 209. Orden de despliegue y comprobaciones tras desplegar #1005–#1032 (2026-11-26)

Resumen único de los apartados §181–§208 (panel super admin y SEO Avanzado). Cada apartado conserva su detalle; este es el orden y la lista de comprobaciones. Migraciones nuevas: de `20270223100000_mrr_snapshots_without_vat` a `20270322100000_seo_ga4_ai_visibility` (29 migraciones; todas se aplican solas con el servicio `migrate`).

### Orden de arranque

1. **Redesplegar el stack entero** (api, worker y web). El servicio `migrate` aplica las migraciones antes que el api y el worker (`depends_on`); `bootstrap` siembra el extra «SEO Avanzado» (`addon-seo-advanced`, 199 €/mes, función `seo_advanced`, incluye «SEO local»).
2. **API y worker, siempre juntos y con la misma versión**: las colas nuevas (`seo`, `seo-sistrix`, `seo-crawl`) y casi todos los crons de SEO viven en el worker; si solo se actualiza el api, los trabajos se encolan y nadie los procesa. Hay dependencia nueva (`@modelcontextprotocol/sdk` 1.32.2, en api y worker): viene en la imagen, no hay que instalar nada.
3. La migración `20270311110000_seo_migrate_search_console` copia al arrancar lo descargado en «SEO local» (proyecto, dominio y métricas de cada tenant con Search Console); es repetible y no toca las tablas antiguas. `20270305110000_sales_recovery_backfill` pasa los perdidos de los comerciales a archivados. El índice `seo_gsc_metrics (domain_id, grain, query, date)` (`20270315100000`) puede tardar unos segundos en una tabla grande.

### Variables nuevas (todas opcionales)

Están en `apps/api/.env.example`. Definidas en el esquema (`env.schema.ts`):

| Variable                          | Por defecto | Qué hace                                                                                                                                                      |
| --------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAGESPEED_API_KEY`               | vacía       | Clave gratuita de PageSpeed Insights. Sin ella funciona con cuota baja y compartida (429 a menudo). Ya está en `x-app-env` de `docker-compose.portainer.yml`. |
| `SEO_GSC_INITIAL_DAYS`            | 486         | Días de la carga inicial de Search Console (mín. 7, máx. 486 = 16 meses).                                                                                     |
| `RETENTION_SEO_GSC_DETAIL_DAYS`   | 760         | Los cruces búsqueda × página y búsqueda × país se borran a los 25 meses; el resto no caduca.                                                                  |
| `RETENTION_SEO_API_REQUESTS_DAYS` | 90          | Registro de peticiones a SISTRIX (`seo_api_requests`).                                                                                                        |
| `SISTRIX_MODE` / `PAGESPEED_MODE` | sin valor   | `stub` simula SISTRIX o PageSpeed. **Solo desarrollo**: en producción no ponerlas.                                                                            |

`SEO_GSC_INITIAL_DAYS` y las dos `RETENTION_SEO_*` **no están nombradas en `docker-compose.portainer.yml`**: con sus valores por defecto no hace falta nada, pero para cambiarlas desde Portainer hay que añadirlas a `x-app-env` (las variables del stack solo llegan al contenedor si el compose las nombra). Siguen necesarias `GSC_SERVICE_ACCOUNT_JSON` (la cuenta de servicio de Search Console, GA4 y la inspección de URL), `API_BASE_URL` y `WEB_BASE_URL` de producción (la dirección de vuelta del OAuth de SISTRIX es `${API_BASE_URL}/v1/admin/seo/sistrix/callback`) y `AI_PROVIDER=anthropic` con su clave (el asistente de SEO usa la IA configurada). La conexión de SISTRIX y su clave de API no van en variables: se configuran en el panel y se guardan cifradas con `MASTER_ENCRYPTION_KEY`.

### Pasos manuales (una vez)

1. **Search Console**: añadir el `client_email` de la cuenta de servicio como usuario de cada propiedad (restringido basta, también para la inspección de URL, que usa el ámbito de solo lectura). Para GUÁRDALO y su dominio secundario (`trasterosmislata.es`), añadirlo en cada propiedad. Comprobar que «Google Search Console API» sigue activada.
2. **Google Analytics (GA4)**: en cada propiedad (Administrar → Gestión del acceso a la propiedad) añadir el mismo correo con el rol **Lector**. Se conecta con el **ID numérico de la propiedad** (no el `G-…`), en la ficha del proyecto → Ajustes → Google Analytics. Comprobar que «Google Analytics Data API» está activada en el proyecto de Google Cloud.
3. **PageSpeed**: Google Cloud → APIs y servicios → activar «PageSpeed Insights API» → Credenciales → clave de API restringida a esa API → `PAGESPEED_API_KEY` en Portainer (api y worker).
4. **SISTRIX**: panel admin → SEO → Integraciones → «Conectar SISTRIX» con la cuenta de Jota (OAuth: se abre SISTRIX, se autoriza y se vuelve al panel). Comprobar que salen las herramientas y «Probar la conexión». La API clásica queda desactivada; solo se pone la clave, un presupuesto semanal pequeño y se activa si se quiere poder «Continuar por API» cuando el MCP agote su cuota.
5. **Crear los proyectos**: panel admin → SEO → Proyectos → trasteros.pro con `sc-domain:trasteros.pro`, comprobar el acceso y esperar la carga inicial (16 meses; barra de progreso). Los tenants con Search Console en «SEO local» ya tienen su proyecto migrado, pero **no descargan sin el extra «SEO Avanzado»**: activarlo como cortesía desde la ficha del tenant (GUÁRDALO).
6. **Activar la conexión de SISTRIX de la plataforma en GUÁRDALO**: en su proyecto (SEO → Proyectos de los tenants) marcar «Usar la conexión de SISTRIX de la plataforma» (solo superadmin). Sin esto, un tenant solo tiene SISTRIX con su propia clave de API.
7. **Importar los dos maestros**: `SEO_maestro_TRASTEROS_PRO.xlsx` en el proyecto de trasteros.pro y `SEO_maestro_GUARDALO.xlsx` en el de GUÁRDALO (con `guardalobox.es` dado de alta como dominio). Revisar luego las fechas límite de las tareas (cuentan desde el día de la importación).
8. **Escribir a SISTRIX** para confirmar que se puede usar el MCP desde un sistema propio con tandas programadas y no solo desde un asistente de IA (su documentación dice que para volúmenes grandes y regulares la vía prevista es la API clásica; `docs/SEO_PLAN.md` §23.1 y §28), y, si algún día se quiere dar sus datos a tenants sin clave propia, pedir la autorización por escrito.
9. Revisar con Jota el precio de `addon-seo-advanced` en `/admin/addons`, los umbrales de las alertas, el lote de inspección de URL (apagado por defecto) y el rastreo semanal de GUÁRDALO (en tenants viene apagado; en la plataforma, encendido el lunes a las 03:00).

### Colas y crons nuevos

Colas BullMQ nuevas (salen en Panel admin → Sistema y colas): `seo` (concurrencia 2), `seo-sistrix` (concurrencia 1) y `seo-crawl` (concurrencia 2). En «Sistema y colas» también salen los crons (`GET /admin/crons`).

| Tarea                          | Cuándo                        | Dónde  | Para qué                                                                               |
| ------------------------------ | ----------------------------- | ------ | -------------------------------------------------------------------------------------- |
| `tenant-health.daily-snapshot` | 03:20 (España)                | worker | Foto diaria de la salud y aviso de caída (§184).                                       |
| `platform-leads.sequences`     | cada 15 min (España)          | worker | Pasos de las secuencias de correo de los leads (§186).                                 |
| `admin-tenants.scheduled`      | 00:30 (España)                | API    | Bajas y anonimizaciones programadas (§188).                                            |
| `sales.recovery`               | 08:10 (España)                | API    | Aviso de recuperar prospectos archivados (§191).                                       |
| `custom-domains.plan-sync`     | cada 10 min                   | API    | Pone en pausa o reactiva dominios según el plan (§195).                                |
| `custom-domains.full-check`    | 06:40                         | API    | Comprobación completa diaria de dominios propios (§196); sustituye a `active-check`.   |
| `seo.gsc-daily`                | 07:00 (España)                | worker | Descarga de Search Console de los últimos 5 días de cada dominio.                      |
| `seo.sistrix-schedule`         | cada hora, minuto 15 (España) | worker | Tandas de SISTRIX según las frecuencias de cada fondo.                                 |
| `seo.sistrix-resume`           | 00:05 (España)                | worker | Reanuda lo pausado por la cuota diaria de SISTRIX (error 7010).                        |
| `seo.sistrix-daily`            | 06:30 (España)                | worker | Tandas diarias de SISTRIX.                                                             |
| `seo.conversions-daily`        | 05:15 (España)                | worker | Recalcula las conversiones de Google de los últimos 7 días.                            |
| `seo.report-weekly`            | lunes 09:00 (España)          | worker | Informe semanal de SEO (apagado por defecto en cada proyecto).                         |
| `seo.report-monthly`           | día 3, 09:00 (España)         | worker | Informe mensual de SEO (activado por defecto).                                         |
| `seo.tasks-due`                | 08:00 (España)                | worker | Aviso de tareas SEO que vencen o van atrasadas.                                        |
| `seo.inspection-batch`         | 06:30 (España)                | worker | Lote diario de inspección de URL (solo proyectos que lo activan; apagado por defecto). |
| `seo.inspection-queue`         | cada hora, minuto 20 (España) | worker | Inspecciones que esperaban a que se reiniciara la cuota.                               |
| `seo.pagespeed-weekly`         | lunes 04:30 (España)          | worker | Mediciones de PageSpeed (móvil y ordenador).                                           |
| `seo.crawl-weekly`             | cada hora, minuto 5 (España)  | worker | Rastreo semanal de los proyectos que lo tienen activado en ese día y hora.             |
| `seo.ga4-daily`                | 07:20                         | worker | Descarga de GA4 de los proyectos conectados (solo con SEO Avanzado en los tenants).    |
| `seo.alerts`                   | cada hora, minuto 20          | API    | Alertas de SEO (en el API porque los avisos de la plataforma salen del panel admin).   |

«worker» = el cron se registra solo con `WORKERS_ENABLED_IN_API` activo, así que en producción (api con `false`) lo ejecuta el worker; «API» = lo ejecuta el api. Las horas «(España)» llevan `timeZone: 'Europe/Madrid'` en el código; `seo.ga4-daily`, `seo.alerts`, `custom-domains.plan-sync` y `custom-domains.full-check` **no fijan zona horaria**, así que corren a la del proceso (los compose no definen `TZ` para api y worker; en un contenedor sin `TZ` es UTC). El §208 dice «07:20, hora de España» para `seo.ga4-daily`: es la hora del proceso, no necesariamente la de Madrid (no he podido comprobar la zona horaria real de los contenedores).

### Comprobar tras desplegar

- **Sistema y colas**: las colas `seo`, `seo-sistrix` y `seo-crawl` sin fallos, y las tareas de la tabla anterior con su próxima ejecución (si alguna sale atrasada, el worker no está en la versión nueva).
- **Métricas y Finanzas**: el MRR ya es sin IVA y el primer mes no sale como una caída (§181). **Salud**: por defecto solo clientes que pagan (§183). **Tenants**: probar la vista previa antes de cualquier baja o anonimización (§187–§188).
- **Equipo comercial**: el reparto con vista previa, «Por hacer» y las carteras de dirección (§189–§192). **Leads**: las secuencias automáticas están activadas por defecto; la primera vez saldrán en «Hoy» todos los leads parados de antes (§186).
- **Dominios propios**: los que ya estaban activos y cuyo plan no incluye la función pasan a «En pausa» en los 10 primeros minutos; «Comprobar todos» y revisar la lista (§195–§196). **Problemas de facturación**: revisar las pestañas Envíos atascados y Certificados (§195–§196).
- **SEO** (trasteros.pro): los clics e impresiones de 28 días coinciden con Search Console; «Técnico» → «Inspeccionar URL» con la portada da «Indexación confirmada» y «Hoy: 1 de 1.000»; «Rastrear ahora» saca el resumen y las incidencias; «Asistente» responde con cifras y su origen; en «Ajustes» → Google Analytics la tabla «Páginas: Google, Analytics y conversiones» tiene sesiones; en «Competencia» → «Visibilidad en IA» salen tu dominio, tu marca y los competidores. Detalle de cada una en §197–§208.

## 210. SEO Avanzado: arreglos de la revisión (2026-11-26)

Migración (se aplica sola): `20270323100000_seo_review_fixes` — `seo_project_domains.synced_until` y `detail_since` (hasta qué día se ha descargado Search Console con éxito y desde cuándo hay detalle por búsqueda y página; se rellenan con lo que ya había), `seo_sync_runs.updated_at` (detecta las descargas atascadas), `seo_content_briefs.content_edited` y, del proyecto de la plataforma, **se borra lo descargado de Google Analytics y se vuelve a descargar solo** (antes sumaba las webs de los negocios `/s/<negocio>` a `/` y `/precios`). Sin variables nuevas.

- **Search Console**: un dominio secundario externo se rechaza si es el dominio propio verificado, el del correo o el sitio de «SEO local» de otro negocio, o de la plataforma; y la descarga diaria comprueba que el dominio sigue siendo del proyecto (si cambia de dueño, el anterior deja de descargarlo). La descarga guarda hasta qué día llegó por dominio: un dominio nuevo no se compara con huecos, la carga inicial retoma por donde iba, los errores de red y los 403 que no son de permisos se reintentan, y una tanda «Descargando» sin trabajo en la cola vuelve a encolarse.
- **SISTRIX**: las tandas rotan (cada una sigue por lo que lleva más tiempo sin consulta) y enseñan «N de M»; solo se dan por terminadas cuando cubren todo. Antes de pedir por la API se estima el coste y se niega si no cabe en lo autorizado (nunca se asume 0). Una respuesta 401 del MCP renueva el token, una forma de respuesta desconocida es un error visible y no un vacío, y «sin créditos» se distingue de «clave no válida».
- **Rastreador**: todo el parseo de lo que viene de fuera (robots.txt, mapas del sitio, HTML, rutas excluidas) es lineal y acotado; ya no hay expresiones regulares con retroceso. Un rastreo que se reinicia, se retoma o lo bloquea el servidor (401/403/429) lo dice y no resuelve incidencias de páginas que no respondieron.
- **PageSpeed**: cola propia `seo-pagespeed` (en Panel admin → Sistema y colas), tope de 40 mediciones manuales por proyecto y día y el semanal repartido en el tiempo.
- **Informes y alertas**: el informe semanal se calcula hasta el último día con datos (con aviso); el cron del semanal (jueves y viernes) y del mensual (días 5 y 6) reserva el periodo después de enviar y se puede reintentar cada hora; una alerta resuelta a mano no vuelve a avisar hasta pasados 7 días (salvo que suba la gravedad) y los avisos van agrupados por proyecto.
- **Oportunidades y tareas**: una oportunidad hecha vuelve si el problema reaparece tras 60 días de datos; la descartada, solo si su puntuación sube 20 puntos o más (el umbral «reaparece» de los ajustes). El factor de interacción de GA4 ya no resta puntos. La persona responsable o creadora de una tarea la mueve con permiso de lectura; crear, editar, reasignar y borrar siguen con «configuración».
- **Asistente y Google Analytics**: todo texto de fuera (URL, páginas de entrada, mensajes de Google) llega al modelo delimitado; la ruta de entrada del formulario público se sanea al guardarla. Quien solo tiene SEO Avanzado ve su contador de consultas, puede poner su clave de IA (Configuración → Asistente IA) y contratar «IA ampliada». Una propiedad de GA4 no puede ser la de un proyecto de otro negocio ni el ID de medición el de la plataforma.
- **Qué comprobar tras desplegar**: (1) Panel admin → SEO → proyecto de trasteros.pro → «Ajustes» → «Google Analytics»: a los pocos minutos debe volver a tener sesiones (la descarga se rehace sola). (2) En un negocio con SEO Avanzado, pestaña «Asistente»: sale «Este mes: X de Y consultas». (3) Sistema y colas: aparece la cola `seo-pagespeed`. (4) Un dominio externo que sea el dominio propio de otro negocio debe dar «ya lo usa otro proyecto» al añadirlo como secundario.

## 211. SEO Avanzado: mejoras (2026-11-26)

Migración `20270324100000_seo_improvements` (se aplica sola). Variables nuevas, opcionales: `SEO_ADVANCED_UPSELL_MIN_CLICKS` (100: clics mensuales de Google a partir de los que se propone el extra) y `SEO_AUTO_START` (`on`; `off` apaga el primer rastreo automático). Ya están en `.env.example`, `env.schema.ts` y `docker-compose.portainer.yml`.

- **Marca y zonas**: dos indicadores marca / no marca (con `brandTerms` del proyecto; sin términos invita a ponerlos), interruptor en búsquedas y páginas, y municipios por proyecto con filtro «por zona» y la oportunidad «búsqueda de tu zona sin página» (factor opcional, no cambia las puntuaciones existentes).
- **Competencia**: quién sube y baja, comparativa por grupo, evolución de un competidor en una palabra, títulos (se guardan desde ahora) y competidores por directorio (`/valencia/`).
- **Importar CSV de SISTRIX** (palabras de un dominio, resultados de una búsqueda, competidores) como `manual_import`, con vista previa y sin duplicar. La API clásica gana el aviso al 80 % del presupuesto y el botón «Probar la API con una consulta» (solo tras la autorización expresa; guarda la muestra y registra el gasto real).
- **Anotaciones propuestas** desde el registro de actividad (nunca se crean sin confirmar), palabras en lote, páginas que fallan en móvil, comparación con el año anterior e indexación (fuera del mapa del sitio, parejas de idioma).
- **Arranque automático**: al conectar el dominio principal de un tenant sale un primer rastreo, una medición de velocidad y un rastreo mensual.
- **Venta**: regla de oportunidad de `seo_advanced` y descripción del extra sin «Próximamente»; la exportación del tenant incluye proyecto, competidores e importaciones.
- **Qué comprobar tras desplegar**: (1) un tenant con SEO Avanzado ve «Marca / sin marca» en Rendimiento; (2) en Panel admin → SEO → Integraciones, «Probar la API» pide autorización y no gasta nada sin ella; (3) Oportunidades del admin propone el extra a quien supere los clics.

## 212. SEO web: noindex, robots y canónicas (fase 1, PR 1)

Primera PR de la fase 1 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`). Solo cabeceras, metadatos, `robots.txt` y códigos de respuesta: no cambia ninguna URL pública ni ningún flujo de reserva, cobro, firma o portal.

- **Noindex también en los dominios propios (B1, decisión D5)**: el middleware pone `X-Robots-Tag: noindex, nofollow` a las rutas de reserva (`/reservar…` y `/book/…`), portal, firma, pago, reseña, baja, widget, panel y los tokens de un solo uso, también cuando llegan por el dominio propio del tenant. Antes solo lo ponía en la plataforma. La lista vive en `packages/shared/src/web/noindex.ts` (`WEB_NOINDEX_PREFIXES`, `isNoindexPath`). Las páginas de reserva, acceso de clientes y legales además llevan `noindex` en la metaetiqueta.
- **`robots.txt` sin rutas transaccionales (B2)**: el de la plataforma (`app/robots.ts`) y el de cada dominio propio (`tenant-seo/[slug]/robots`) ya no bloquean reserva, portal, firma ni pago. Google tiene que poder leer el `noindex`. Solo se bloquea `/api/`. Un test en `@storageos/shared` comprueba que ninguna ruta con `noindex` aparece en `Disallow`.
- **Canónica sin barra final (B3)**: la canónica y los `hreflang` de una web de tenant sin dominio propio son `/s/<slug>` y `/s/<slug>/l/en` (antes `/s/<slug>/`, que redirige). Con dominio propio la raíz conserva su barra (`https://dominio/`). Helper `tenantPageUrl` y test.
- **`/Blog` da 404 (B15)**: Express no distingue mayúsculas y `/s/<slug>/Blog` caía en el listado del blog. Ahora un segmento que no coincide exacto da 404 limpio. Test e2e en `landing-blog`.
- **`/l/es/…` da 308 (B16, parte)**: la versión en español que vuelve a la ruta sin idioma es una redirección permanente (`permanentRedirect`), no 307. El resto de B16 (404 propia, `lastmod`, zonas renombradas…) queda para otras PR.
- **Metadatos en el `<head>` para Googlebot (M1)**: `htmlLimitedBots` en `next.config.mjs` incluye Googlebot y su inspector. Sin esto, Google leía título, descripción, robots y canónica dentro del `<body>`.
- **Marca del tenant en reserva, acceso de clientes y textos legales (B11)**: `apps/web/src/lib/seo/tenant-metadata.ts` declara título absoluto, descripción, Open Graph y twitter con el nombre del tenant. Antes Next heredaba los del layout raíz (TrasterOS). El 404 del tenant queda para la PR de la página 404 propia (C8), porque la página `not-found` de Next no recibe el tenant.

**Qué comprobar tras desplegar**

1. `https://<dominio propio>/reservar` y `/portal/login`: cabecera `x-robots-tag: noindex, nofollow` y `<meta name="robots">` con `noindex`; la reserva, el portal y la firma siguen funcionando.
2. `https://<dominio propio>/robots.txt`: sin `Disallow` de `/reservar`, `/book`, `/portal`, `/sign` ni `/pay`; con `Sitemap:`.
3. `https://trasteros.pro/s/<slug>/` redirige a `/s/<slug>` (308) y la canónica de `/s/<slug>` no lleva barra final.
4. `https://trasteros.pro/s/<slug>/Blog` da 404; `https://trasteros.pro/s/<slug>/l/es` da 308 a `/s/<slug>`.
5. `curl -A Googlebot` a `/s/<slug>`: el `<title>` y la descripción llegan dentro del `<head>`.

**Rollback**: son cabeceras, metadatos y `robots.txt`; no hay datos ni migraciones. Revertir los commits de la PR (`git revert`) devuelve el comportamiento anterior. Google tardará en volver a rastrear las rutas que dejan de bloquearse.

## 213. SEO web: indexación por tenant (fase 1, PR 2)

Segunda PR de la fase 1 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`, decisión D3). Añade el control de indexación de cada web: automático, sí o no, en la ficha del tenant del panel admin. No cambia ninguna URL, ni la reserva, el cobro, la firma, el portal ni los dominios propios.

- **Migración** `20270327100000_tenant_web_indexing`: añade `tenants.web_indexing` (`auto` | `on` | `off`, por defecto `auto`, con `CHECK`). Solo añade la columna; ningún tenant cambia de valor.
- **Regla única** (`packages/shared/src/web/indexing.ts`, `decideWebIndexing`). La usan el sitemap y los datos que llegan a la web (`noindex` de cada página del tenant), así que no hay dos reglas que puedan divergir.
  - `auto`: indexable si la web está publicada (cuenta verificada y algún local activo), el negocio está activo o en prueba y no es la cuenta de demostración.
  - Suspendidos: **15 días**, el mismo plazo que ya usa la web para dejar de servirse (`SUSPENSION_WEB_OFFLINE_DAYS`, contado desde `canceled_at`). Hasta entonces la página sigue como hoy: indexable, pero fuera del sitemap (el sitemap ya excluía a los suspendidos). A partir del día 15, fuera del índice y del sitemap.
  - Dados de baja: fuera del índice al instante.
  - `on`: fuerza indexable (si la web está publicada). Ignora demo, suspensión y baja. Es la excepción a propósito.
  - `off`: noindex y fuera del sitemap, siempre.
  - **Textos legales** (aviso legal, privacidad, cookies, condiciones): siempre `noindex, follow`, con cualquier modo (`legalDocRobots`). Decisión del dueño.
- **Por qué `auto` no cambia el sitemap de nadie**: el filtro del sitemap de antes era publicada + trial/active + no demo, y la regla nueva da lo mismo. Está demostrado con un test que recorre todas las combinaciones de estado, demo y publicación (`todayWebIndexing` = el comportamiento anterior). Lo que sí cambia en `auto`, en la metaetiqueta `robots` (no en el sitemap): los negocios **dados de baja**, los **suspendidos de 15 días o más** y las webs **sin publicar** (cuenta sin verificar o sin local activo). Son los que la regla quiere sacar del índice.
- **Panel de super admin**: en la ficha del tenant, tarjeta «Indexación en Google» con el estado calculado (indexable o no, en el sitemap o no, y por qué) y el selector Automático / Sí / No con la explicación de cada modo. Solo `superadmin` lo cambia (`PUT /admin/web-indexing/tenants/:id`, auditado en `audit_logs` y `super_admin_audit_logs`); soporte lo ve en solo lectura.
- **Lista previa**: en Tenants, el botón «Indexación en Google» abre la lista de todos los tenants (`GET /admin/web-indexing/preview`, solo lectura): lo que ve Google hoy frente a lo que vería con la regla y el modo guardado. Por defecto solo muestra los que cambian.

**Qué comprobar antes y después de desplegar**

1. Antes de dejar la regla activa, abrir Tenants → «Indexación en Google» y revisar la lista de los que cambian. Esperado: solo bajas, suspendidos de 15 días o más y webs sin publicar. Si sale un negocio activo con web publicada, parar y mirarlo.
2. `jota` (la cuenta de pruebas): si no tiene la etiqueta `demo`, la regla automática no la saca del índice. D3 dice que debe quedar en **«No»**: ponerlo a mano desde su ficha. No se cambia por código.
3. `https://trasteros.pro/s/<slug>` de un negocio activo: `<meta name="robots">` con `index` y el slug en `/sitemap.xml`.
4. `https://trasteros.pro/s/<slug>/aviso-legal` (y privacidad, cookies, condiciones): `noindex, follow` siempre.
5. Un negocio en «No»: fuera de `/sitemap.xml` y con `noindex` en su portada.

**Rollback**: no hay migración destructiva ni se borran datos. Poner el tenant en `on` o `auto` devuelve el comportamiento de la regla; revertir el commit deja la columna sin uso y todo vuelve a como estaba. Google tarda en reflejar los cambios de `noindex` y de sitemap.

## 214. Web del SaaS: higiene SEO (fase 1, PR 7)

Séptima PR de la fase 1 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`, sección 3.2). Solo afecta a la web de trasteros.pro (la plataforma). No toca los negocios (`/s/…`, `/book/…`, subdominios ni dominios propios), ni títulos o precios del SaaS, ni el blog, ni los textos legales, ni ninguna URL pública existente.

- **C3, menú en el HTML.** Los tres desplegables de escritorio (producto, soluciones, recursos) van montados y ocultos hasta que se abren, así que sus enlaces están en el HTML que lee Google. Se ven y se usan igual. El menú del móvil (panel lateral) sigue montándose al abrirlo.
- **C5, email fuera de la URL.** El alta y el inicio de sesión dejan el email y la empresa en `sessionStorage` (`lib/auth/pending-verification`) y la página «Revisa tu correo» los lee de ahí; antes iban en `?email=…&tenantSlug=…`. `/verify-email-sent`, `/forgot-password-sent` y `/forgot-tenant` pasan a `noindex` (`WEB_NOINDEX_PREFIXES`). `/register?email=…` sigue leyendo esos parámetros si alguien enlaza así (no lo escribe nuestro código).
- **C6, imagen para redes en interiores.** Precios, funcionalidades (y sus fichas), soluciones (y sus fichas), blog (y sus entradas sin portada), calculadora y legales declaran la imagen de `/opengraph-image` (la que se sube en el panel admin → Web de TrasterOS → SEO, o la genérica). Las legales ya no heredan la `og:url` de la portada: cada una declara la suya (`lib/seo/share.ts`).
- **C7, rechazar cookies.** El aviso de trasteros.pro ofrece siempre dos botones con el mismo peso: «Solo necesarias» y «Aceptar todas», tenga o no Google Analytics. El origen de la visita (utm, referer) solo se guarda en el navegador, y solo se envía con el formulario o el registro, tras «Aceptar todas». Sin decisión tampoco se guarda. Regla en `visitOriginAllowed` (`@storageos/shared`). Los negocios (`/s/…`) no cambian.
- **C8, 404 propia.** `app/not-found.tsx` muestra una página en español con la marca y un enlace a la portada. Las direcciones de los negocios (`/s/…`, `/book/…`, `/sign/…`, `/portal/…`, `/widget/…`… y los dominios propios) siguen con la página neutral de antes: el middleware pasa la ruta que pidió el navegador en `x-storageos-pathname` y `isTenantFacingPath` decide (`packages/shared/src/web/tenant-facing.ts`).

**Qué comprobar tras desplegar**

1. `https://trasteros.pro/precios` (y `/funcionalidades`, `/soluciones`, `/blog`, `/terminos`): `curl -s` y buscar `og:image` (apunta a `/opengraph-image`) y `og:url` propia (en `/terminos`, `https://trasteros.pro/terminos`, no la portada).
2. `curl -s https://trasteros.pro/` (sin ejecutar JavaScript): el HTML debe traer los enlaces de los desplegables de «Producto», «Soluciones» y «Recursos» (p. ej. `/funcionalidades/…` o `/#func-…`), no solo los cuatro enlaces de la cabecera. En Search Console, «Ver código fuente» de la portada.
3. `https://trasteros.pro/pagina-que-no-existe` → 404 en español con la marca y enlace «Ir a la portada».
4. `https://trasteros.pro/s/<slug>/no-existe` y `https://<dominio propio>/no-existe` → siguen con la página neutral en inglés (no es un error: es lo que se dejó).
5. Alta en trasteros.pro: tras «Crear cuenta», la URL de «Revisa tu correo» no lleva el email; la página muestra el email y permite reenviar.
6. Sin elegir, o con «Solo necesarias», no aparece `storageos.attribution._platform` en localStorage tras una visita con `?utm_source=test`; con «Aceptar todas», sí aparece tras la siguiente página.

**Rollback**: son cambios de cabeceras, metadatos, la página 404 y el consentimiento del navegador; no hay migraciones ni datos. Revertir los cinco commits de la PR devuelve el comportamiento anterior.

## 215. SEO web: subdominios de la plataforma (fase 1, PR 5)

Quinta PR de la fase 1 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`, decisión D4 y punto B5). Cada negocio tiene su dirección `<identificador>.trasteros.pro`, que **no se indexa**. Si el negocio tiene dominio propio verificado, esa dirección le redirige (308) a su dominio. Las direcciones antiguas `trasteros.pro/s/<identificador>` redirigen al mismo sitio.

- **Migración** `20270330100000_tenant_subdomain`: añade `tenants.subdomain_ready_at` (nulo = pendiente). Solo añade la columna; no cambia ningún dato. Se aplica con el despliegue, como el resto de migraciones (`migrate deploy`).
- **Resolución** (`packages/shared/src/web/subdomain.ts`): `tenantSubdomainOf` saca el identificador del host; `legacySiteTarget` y `subdomainRedirectTarget` dan el destino del 308 (misma ruta y query). La regla de «sirve la web» es la de `decideWebIndexing` (publicada y negocio activo o en prueba); un suspendido o un negocio dado de baja da 404 en el subdominio.
- **Identificadores reservados**: `api`, `www`, `app`, `mail`, `admin`, `web`, `static`, `cdn`, `files`, `smtp`, `ns`, `ftp`, `status`, `docs`, `help`, `support`, `staging`, `dev`, `test`, `demo`. Al darse de alta un negocio con uno de ellos, la API responde 400 (`slug_reserved`) y el formulario lo dice. Si el identificador sale del nombre (p. ej. «Admin»), se usa el siguiente libre (`admin-2`). No hay ninguna ruta de renombrado de identificadores en el código: si se añade una, debe llamar a `isReservedTenantSlug`.
- **Sitemap de la plataforma**: ya no lista ningún negocio. `trasteros.pro/s/<slug>` redirige, así que no puede ir en el sitemap. El sitemap de cada dominio propio no cambia.
- **Panel admin**: en Dominios propios (`/admin/custom-domains`), sección «Subdominios de la plataforma», con los pendientes; «Hoy» muestra el contador en «Subdominios por crear en el proxy». «Comprobar» pide el subdominio y dice si responde (solo lectura, cualquier rol). «Hecho» lo marca como creado y queda auditado (solo superadmin; soporte no puede).

### Crear el subdominio en el proxy (a mano, uno por negocio)

El DNS comodín `*.trasteros.pro` ya apunta al servidor, pero el certificado no es comodín: cada subdominio necesita su certificado. Pasos para cada negocio de la cola:

1. En el panel admin, Dominios propios, copiar el subdominio (p. ej. `garcia.trasteros.pro`).
2. En Nginx Proxy Manager: **Hosts → Proxy Hosts → Add Proxy Host**.
   - Domain Names: `garcia.trasteros.pro`.
   - Scheme `http`, Forward Hostname `web`, Forward Port `3000`. Block Common Exploits activado.
3. Pestaña **SSL**: SSL Certificate «Request a new SSL Certificate», con Let's Encrypt, Force SSL y HTTP/2. Email de contacto y aceptar las condiciones. Guardar.
4. Esperar a que el certificado se emita (desafío HTTP; si falla, revisar que el DNS de ese subdominio resuelve al servidor).
5. Volver al panel admin → **Comprobar**: debe decir `Responde 200` (o `Responde 404` si el negocio no publica su web o está suspendido, que es lo esperado en esos casos).
6. **Hecho**. El subdominio sale de la cola y de «Hoy».

**Límite de Let's Encrypt**: 50 certificados por dominio registrado y semana (`trasteros.pro`) y 5 por el mismo conjunto de nombres. Con muchos negocios nuevos en una semana, emitir por lotes y revisar el aviso del proxy: el resto se puede seguir a la semana siguiente sin que nada se rompa (el subdominio sigue sin responder hasta entonces).

### Qué comprobar tras desplegar

1. Antes de crear ningún proxy host, abrir `/admin/custom-domains` y revisar la lista: debe salir **todo negocio existente** (todos están pendientes hasta que se cree su subdominio). Es lo esperado.
2. Comprobar en la base de datos que ningún negocio usa un identificador reservado (en producción, no en local):
   `select slug from tenants where slug in ('api','www','app','mail','admin','web','static','cdn','files','smtp','ns','ftp','status','docs','help','support','staging','dev','test','demo');`
   Si sale alguno, no se cambia de forma automática: se decide con el dueño. Hasta entonces, su subdominio queda reservado y el de la plataforma gana.
3. Un negocio con su subdominio creado: `https://<slug>.trasteros.pro/` responde la web con `<meta name="robots" content="noindex, nofollow">` y cabecera `X-Robots-Tag: noindex, nofollow`.
4. `https://trasteros.pro/s/<slug>/aviso-legal` redirige 308 a `https://<slug>.trasteros.pro/aviso-legal` (o a su dominio propio si lo tiene).
5. Un negocio con dominio propio verificado: `https://<slug>.trasteros.pro/reservar?x=1` redirige 308 a `https://<su dominio>/reservar?x=1`.
6. `/sitemap.xml` de la plataforma no lista ningún negocio.

### Rollback

- Código: revertir los commits de la PR. El DNS comodín sigue apuntando al servidor, así que los subdominios creados dejarían de ser la web del negocio (el middleware anterior no los reconoce); revertir la PR devuelve el comportamiento anterior.
- Proxy: borrar los Proxy Hosts de los subdominios creados si se quiere quitar la dirección por completo.
- Base de datos: la columna `subdomain_ready_at` queda sin uso; no hace falta migración inversa.
- Google tardará en reflejar los cambios de `noindex` y de sitemap.

## 216. Web del SaaS: blog y calculadora (fase 3, PR 12)

Duodécima PR de la fase 3 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`, puntos F4 y M10): el blog de trasteros.pro y la calculadora de rentabilidad. Solo afecta a la web de TrasterOS; no toca los negocios, la portada ni las páginas legales.

- **Migraciones**:
  - `20270402100000_platform_blog_author`: añade `platform_blog_posts.author_name` (texto, opcional). Si está vacío no se enseña ningún autor.
  - `20270402110000_platform_blog_slug_redirects`: tabla global `platform_blog_slug_redirects` (`old_slug` único, `target_id` con borrado en cascada) con `REVOKE` para `storageos_app`, como el resto de tablas globales. Sin datos.
- **Direcciones antiguas**: al cambiar la dirección de una entrada, la antigua queda registrada y responde 308 a la nueva (`GET /v1/platform-blog/<antigua>/redirect` devuelve la actual; la web hace el 308 con `permanentRedirect`). Reglas:
  - Si la entrada destino está despublicada, la antigua da 404 (no redirige a una página que tampoco se ve). Al volver a publicarla, vuelve a redirigir.
  - Una entrada nueva que toma una dirección antigua deja de redirigir a otra.
  - Borrar la entrada borra sus redirecciones.
- **Autor y fechas**: la entrada enseña «Por <autor>» (si lo hay), «Publicada el …» y «Actualizada el …» solo si la última modificación cae en otro día (hora de Madrid). El campo autor está en el panel admin → Blog de TrasterOS.
- **Sitemap**: solo entradas publicadas, con `lastmod` = última modificación (antes, la fecha de publicación).
- **Calculadora** (`/calculadora-rentabilidad-trasteros`): ejemplo resuelto con cifras inventadas, marcadas como tales en la página (40 trasteros a 80 € sin IVA y 1.400 € de gastos al mes; tres escenarios de ocupación y el punto de equilibrio). Las cuentas salen de código, no están escritas a mano. Enlace a la guía «Cómo montar un negocio de trasteros» **solo si está publicada**; si no, enlaza al blog.

### Qué comprobar tras desplegar

1. Migraciones aplicadas (`migrate deploy`, como el resto).
2. En el panel admin → Blog de TrasterOS, editar una entrada publicada, cambiar la dirección y guardar. Abrir la dirección antigua en `https://trasteros.pro/blog/<antigua>`: debe responder 308 a la nueva.
3. `https://trasteros.pro/sitemap.xml`: las entradas publicadas con su `lastmod`; ninguna borrador.
4. Una entrada con autor: «Por …» en la cabecera y `author` en el JSON-LD.
5. `https://trasteros.pro/calculadora-rentabilidad-trasteros`: ejemplo con la tabla y el texto «cifras inventadas». Sin la guía publicada, el enlace va al blog.
6. Las cuatro guías siguen en borrador: no aparecen en el blog ni en el sitemap hasta su revisión editorial.

### Pendiente (no entra en esta PR)

- **Categorías**: el panel no tiene campo para ellas; se decide después.
- **Vista previa del borrador en su dirección pública**: el editor ya tiene la vista previa del Markdown; una URL privada para ver un borrador como lo vería el lector queda para después.
- **Programación de publicaciones**: no se hace.

### Rollback

- Código: revertir la PR. Las direcciones antiguas dejarían de redirigir (404 como antes).
- Base de datos: no hace falta quitar nada para revertir el código. Si se quiere borrar del todo, una migración nueva con `DROP TABLE platform_blog_slug_redirects` y `ALTER TABLE platform_blog_posts DROP COLUMN author_name` (nunca editar las migraciones ya aplicadas).

## 217. Web del SaaS: textos comerciales (fase 2, PR 8)

Corrige lo que la web de trasteros.pro prometía y el producto no cumple (informe de SEO, anexo C), según la decisión D10: lo que depende de un plan o de un complemento se marca con asterisco (\*) y la misma página explica que son complementos de pago aparte. Solo cambian textos y presentación; no hay migraciones ni cambios de API.

**Cambios por punto**

1. **«Y mucho más, incluido»** → «Y mucho más» (portada). Lo que depende de plan o extra lleva `*`: varios locales, asistente IA, WhatsApp, expedientes de impago, fianzas. Nota al pie (`landing.extras.footnote`) y bloque de complementos en `/precios`.
2. **Multi-local**: se quita «desde el primer día». La pregunta de locales de `/precios` sale del catálogo de planes (`localsLimitSentence`): Basic 1 local, Starter 3, Pro y Administrador sin límite. La frase de la portada (FAQ) va escrita con esos mismos valores del seed.
3. **Cobros**: SEPA y conciliación Norma 43 marcados con `*` (son de Pro y Administrador o complementos de 9 € y 6 €).
4. **Web y SEO local**: plantillas, blog, landings y dominio propio con `*`; zonas = complemento de SEO local; asistente = IA. Se añaden preguntas que explican qué incluye cada plan.
5. **Control de accesos**: «desde el plan Starter o como complemento de pago aparte» (FAQ y página).
6. **Importación**: una sola promesa, la importación desde CSV o Excel con asistente. Fuera «te migramos», «te ayudamos a migrar» y «con tus datos importados». Se retira también «migración desde tu programa» como título de la funcionalidad (ahora «Importa tus datos desde tu programa actual»).
7. **Conteo de trasteros**: «justo antes de cada cobro» (antes «unos días antes»).
8. **«Cancela cuando quieras»**: sin cambios. Pendiente de confirmar (ver abajo).
9. **Dahua y Akuvox**: «Controladoras Dahua probadas; otros terminales según modelo, por HTTP o MQTT». El reconocimiento facial queda como complemento de pago y en validación con terminales.
10. **Veri\*Factu**: «activable por negocio» en la portada, la página de facturación, las preguntas y los planes. Pendiente de la asesoría.
11. **Extras con precio**: `/precios` lista los complementos con su precio mensual. Los datos salen de `commercialExtras()` (shared), que lee el catálogo de código (`DEFAULT_SAAS_ADDONS`), no el de la base de datos: el panel admin puede cambiar precios y la web no los verá. **Falta un endpoint público de complementos** para leer el catálogo vivo; hasta entonces el dato puede desviarse.

**Extra (C9)**: la gestión de impagos entra en el menú «Producto» (grupo Dinero) y en la portada, con la página `/funcionalidades/gestion-de-impagos`.

**Tests**: vitest `packages/shared/src/web/commercial.test.ts` (6): lista de complementos sin los internos de plataforma, precios del catálogo, complementos solo de Basic, frase de límites de locales y unión de textos. Typecheck y lint de `apps/web` y `packages/shared` sin avisos, y `next build` de `apps/web` correcto. Sin e2e nuevo: la página `/precios` consume la API en servidor y no hay prueba de navegador en esta tanda.

**Pendiente, no tocado**

- **Asesoría** (fiscal y legal): fechas de Veri\*Factu («desde cuándo es obligatorio», FAQ de la funcionalidad), envío como representante, 303 y 347, retención de IRPF, exención de vivienda, «cumple el RGPD», «sin permanencia» con pago anual, y las páginas legales (C1).
- **«Cancela cuando quieras» (8)**: confirmar con el dueño si la baja en autoservicio existe fuera de Stripe. Hasta entonces el texto queda igual.
- **Títulos y H1 de la portada (propuestas del dueño)**: el H1 «Software de gestión de trasteros y self-storage» ya está en el código (`landing.heroTitle`). El `<title>` de la portada en código (`TITLE` de `page.tsx`) es «Software de gestión de trasteros y self-storage | TrasterOS»; la propuesta «Software de gestión y alquiler de trasteros | TrasterOS» no está en código. No se cambia en esta PR.
- **Precio de los complementos**: si el panel admin cambia un precio, la web no lo refleja hasta que exista el endpoint público (ver 11).
- **Blog, comparativas y páginas de negocio**: fuera del alcance de esta PR.

## 218. SEO web: landing de ciudad con un solo local (fase 1, PR 4)

Cuarta PR de la fase 1 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`, decisión D1 y punto B7). Un negocio con un solo local puede tener su página de ciudad propia (`/trasteros-en-<ciudad>`) como página con reserva, en vez de que esa dirección redirija a la portada. Es una opción **por negocio** y viene **apagada**: no cambia ninguna URL de nadie hasta que el super admin la enciende.

- **Migración** `20270401100000_city_page_single_facility`: añade `tenants.city_page_for_single_facility` (booleano, por defecto `false`). Solo añade la columna; ningún negocio cambia de valor.
- **Regla** (`packages/shared/src/web/area-pages.ts`, `resolveAreaPages`, opción `cityPageForSingleFacility`). Con la opción apagada, igual que antes: `/trasteros-en-<ciudad>` redirige a la portada (308) y `/<local>` da 200 con canónica a la portada. Con la opción encendida, y solo con un local en toda la empresa:
  - `/trasteros-en-<ciudad>` es la página con reserva, con canónica a sí misma, indexable según la regla de indexación de la PR 2 (`decideWebIndexing` vía `robots` de cada página).
  - `/<local>` (la ficha del local) hace 308 a esa página.
  - La portada conserva su canónica propia.
  - El sitemap lleva la página de la ciudad y no la ficha redirigida. Los enlaces del pie apuntan a la ciudad.
  - Con dos o más locales no cambia nada.
- **Dónde se lee el ajuste**: la landing (`PublicLandingDto.cityPageForSingleFacility`, que usa la web para las páginas de ciudad), la ficha del local (`getFacilityBySlug`, que decide la redirección), el sitemap y el panel de páginas de zona (Configuración → SEO local). La web ya no decide nada por su cuenta: la redirección de la ficha se basa en `areaPage` que calcula la API.
- **Cómo se activa (solo super admin)**: Tenants → ficha del negocio → pestaña General → «Indexación en Google» → casilla «Página de ciudad propia con un solo local». Soporte la ve pero no la cambia. Se audita en `audit_logs` y `super_admin_audit_logs` (`admin.tenant.city_page_single_facility_changed`). Endpoint: `PUT /admin/web-indexing/tenants/:id/city-page {enabled, reason?}`.
- **Contenido de la página de ciudad con un solo local** (solo cuando el ajuste está encendido): la ficha del local con sus datos reales (dirección, teléfono, horario, mapa, fotos, vídeo y tamaños con precio), más una guía con tres bloques: «Seguridad y accesos» (solo si el local tiene las dotaciones 24 h o videovigilancia), «Qué cabe en cada tamaño» (el atajo más grande de la calculadora que cabe en los m² reales de cada trastero) y «Cómo reservar» (cuatro pasos fijos). Cada bloque lleva su botón de reserva. La pregunta de horario sale con los horarios del local. Sin datos, el bloque no sale. Los textos están en `publicWeb.city.guide` (es/en).
- **Activación prevista**: solo GUÁRDALO (Mislata). Para los demás negocios se queda en «No».

**Qué comprobar tras desplegar (con la casilla encendida en GUÁRDALO)**

1. `https://guardalobox.es/trasteros-en-mislata`: 200, con reserva, `<link rel="canonical">` a sí misma y `<meta name="robots" content="index, follow">`.
2. `https://guardalobox.es/mislata`: 308 a `https://guardalobox.es/trasteros-en-mislata`.
3. `https://guardalobox.es/`: sigue con su canónica a sí misma y su contenido de portada.
4. `https://guardalobox.es/sitemap.xml`: lleva `/trasteros-en-mislata` y no `/mislata`.
5. Un negocio sin la casilla (p. ej. `jota`): `/trasteros-en-<ciudad>` sigue 308 a la portada, como antes.
6. Con la casilla encendida, la cuenta de pruebas `jota` no se ve afectada (la indexación sigue en «No»).

**Rollback**: desmarcar la casilla en la ficha del negocio. Vuelve la redirección a la portada, la canónica de la ciudad deja de ser la propia y la ficha deja de redirigir. No hay migración inversa ni se borran datos (la columna queda en `false`). Google tarda en reflejar el cambio; las 308 que ya estén en navegadores y en Google se quedan guardadas (es la razón por la que el cambio se hace con cuidado).

**No cubierto por los tests automáticos**: la redirección 308 y la canónica de las páginas de la web (Next.js) se comprueban a mano tras el despliegue, con los pasos de arriba. Los tests e2e cubren la API (qué página es cada una y qué sale en el sitemap) y las unitarias, la regla compartida.

## 219. Nota de estrellas en los datos estructurados (fase 2, B8)

Punto B8 de `docs/SEO_WEBS_PLAN.md`: la nota de estrellas (`aggregateRating`) de la web de cada negocio sale de todas sus valoraciones enviadas con estrellas, no de una selección.

- **Regla** (decisión del dueño): la media de TODAS las valoraciones `submitted` con `rating` (1 a 5). Las valoraciones sin estrellas no entran. Solo se publica con al menos 5 valoraciones con estrellas (`MIN_AGGREGATE_RATING_COUNT`); con menos, no sale nada. La media se redondea a 1 decimal.
- **Dónde está la cuenta**: `aggregateRatingFrom` en `packages/shared/src/web/aggregate-rating.ts` (función pura, con tests). `LandingService.loadAggregateRating` la alimenta con los `rating` del tenant.
- **Dónde sale**: `PublicLandingDto.aggregateRating` (portada, `Organization.aggregateRating`) y `PublicFacilityLandingDto.aggregateRating` (ficha de local, `SelfStorage.aggregateRating`). Lleva `bestRating: 5` y `worstRating: 1`. Sin datos, no se emite nada.
- **Opiniones visibles**: no cambian. Siguen siendo las NPS 9 y 10 con comentario que el equipo publica (`publishedOnWeb`), con el mismo bloque `review` de antes.
- **Formulario**: la valoración se puede enviar sin estrellas (`rating` opcional en `SubmitReviewSchema` y en la página `/review/[token]`), y esas no cuentan en la media.
- **Sin Web Premium también se emite**: la nota es un dato real de las valoraciones del negocio y no depende del plan; no requiere ninguna funcionalidad.

**Qué comprobar tras desplegar** (con un negocio que tenga 5 o más valoraciones con estrellas):

1. `https://<web>/` → en el JSON-LD de la portada, `Organization.aggregateRating` con `ratingValue` (1 decimal) y `ratingCount`.
2. `https://<web>/<local>` → `SelfStorage.aggregateRating` con los mismos valores.
3. Un negocio con 4 valoraciones con estrellas no lleva `aggregateRating`.

**Rollback**: no hay migración ni datos nuevos. Quitar el bloque de `landing-shared.tsx` y `facility-shared.tsx` devuelve el JSON-LD anterior; la API puede seguir enviando el campo sin efecto.

**No cubierto por los tests automáticos**: el JSON-LD real en el HTML (lo comprueban los e2e solo a nivel de API: `GET /public/landing/...` devuelve `aggregateRating`). Se valida a mano con la comprobación de los pasos de arriba y la herramienta de resultados enriquecidos de Google.

## 220. Webs de negocios: ficha y zonas (fase 2, PR 9)

Novena PR del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, fase 2). Cambia la presentación de la ficha de local, de las zonas y la cabecera de las plantillas. **Sin migraciones ni variables nuevas.** No toca la web de TrasterOS ni el banner.

- **Tamaños con m² y reserva (M3)**: la lista de tipos de trastero de la ficha y de las páginas de zona va ordenada de menor a mayor, con sus metros cuadrados y, para cada tamaño disponible, un enlace «Reservar este tamaño» a la reserva de ese local y tipo. Los agotados siguen con «Avísame». Los m² son los que ya trae la landing (`areaM2`, media de los trasteros disponibles); si un tipo no tiene medidas, no se escribe ninguna (`packages/shared/src/web/unit-type-sizes.ts`).
- **Zonas sin local (D11)**: una zona cercana sin local dice «No tenemos centro en X. El más cercano es Y» y tiene una pregunta propia con esa respuesta. En los datos estructurados, la zona cercana **no** se declara como área servida por sí sola; solo cuentan la ciudad con local y las zonas que el negocio declara («también damos servicio a»).
- **Portada y ficha del mismo local (B8)**: el `SelfStorage` de la portada tiene el mismo `@id` que la ficha del local (antes había dos), y ahora lleva `url`, horario, coordenadas, mapa, teléfono, correo y una oferta por tamaño con su precio (IVA incluido). Todo sale de los datos del local; no se inventa nada.
- **Logo y menú de cabecera como enlaces (B10)**: en las plantillas Cabe, Trstrom, Una página móvil y Una página, el logo y los elementos del menú son enlaces con `href` (a la portada o a su sección). En la misma página bajan con scroll suave; desde otra página (una ficha, el blog) llevan a la portada.

**Qué comprobar tras desplegar** (en un negocio con dos o más tipos de trastero y uno de ellos agotado):

1. La ficha `…/<local>` lista los tamaños de menor a mayor, cada uno con su m² y «Reservar este tamaño»; el agotado sigue con «Avísame».
2. Una página de zona cercana (`trasteros-en-<zona>` sin local) dice «No tenemos centro en …» y no afirma presencia.
3. Ver el código fuente de la portada: el `SelfStorage` tiene `url`, `openingHoursSpecification`, `geo` (si hay coordenadas) y `makesOffer`, y su `@id` es el de la ficha del local.
4. En la cabecera, el logo y los enlaces del menú son enlaces (se ven en el «Copiar enlace»); en la portada el clic baja a la sección sin recargar.

**Rollback**: revertir el commit. No hay datos que deshacer.

**Pendiente (no entra en esta PR)**: `aggregateRating` con las reseñas que el negocio escoge (B8, decisión del dueño); los ejemplos de capacidad finos de Cabe (1, 1,5 y 2,1 m² con el mismo texto, M3); los botones del pie y de contenido de las plantillas (B10, solo se cambió la cabecera); la página de Valencia (D11, la decide el dueño con datos ciertos).

## 221. Baja solicitada con pago manual

El tenant que paga el plan a mano (transferencia o efectivo) puede pedir la baja desde **Configuración → Suscripción**. No se da de baja al instante: sigue activo hasta el fin del periodo ya pagado. Si paga antes de esa fecha, la petición se anula sola; si la retira, sigue como antes. Los tenants de Stripe (cancelan en el portal de Stripe), de SEPA o Redsys, los exentos y los de prueba no pueden usarla. Los extras no cambian.

Cambios:

- **Migración** `20270402100000_saas_cancel_request`: dos columnas nulas en `tenant_subscriptions` (`cancel_requested_at`, `cancel_request_reason`). No cambia ningún estado al migrar.
- **API** (`billing-saas`): `POST /settings/saas-billing/cancel-request` (body opcional `{reason}`) y `DELETE /settings/saas-billing/cancel-request`, con `billing:configure`. Errores: 400 `not_manual_billing`, `no_paid_plan`, `trial_not_paying`, `subscription_not_active`, `exempt_account`; 409 `cancel_request_exists`; 404 `no_cancel_request` al retirar. Reglas puras en `packages/shared/src/admin/saas-cancel-request.ts`.
- **Cron** `saas-cancel-request.daily` (00:15, hora de Madrid, API, con `claimDailyCronRun`): aplica las peticiones cuyo periodo ya venció sin pago. La suscripción pasa a `cancelled`, el tenant a `cancelled` (con `canceled_at`, motivo `other`) y se para el cobro de sus extras a mano (mismo camino que una baja del super admin). Avisa a los propietarios por correo. Idempotente.
- **Pago manual**: `recordManualPayment` que extiende el periodo anula la petición y deja rastro en `audit_logs` (`saas_billing.cancel_request_voided`). Un cobro puntual de un extra no la anula.
- **Avisos**: al pedir la baja, notificación al super admin (`saas_cancel.requested`, también push). Al aplicarla, correo al tenant.
- **Panel admin**: la ficha del tenant muestra la petición pendiente (solo lectura).
- **Web**: tarjeta «Darme de baja» (con motivo opcional y confirmación) o «Baja solicitada» con «Retirar la petición». Solo para pago manual.

### Qué comprobar tras desplegar

1. Con un tenant de pago manual, pedir la baja: sigue con acceso y su fecha de fin no cambia; en `/admin/tenants/<id>?tab=payments` aparece la petición; el super admin recibe la notificación (y push si lo tiene activado).
2. Pedir otra vez → aviso de que ya está pedida. Retirarla → vuelve a «Darme de baja».
3. Un tenant de Stripe no ve la tarjeta de baja (su API responde 400 `not_manual_billing`).
4. Tras una prueba con fecha vencida (`current_period_end` en el pasado en la base de datos de pruebas), el cron aplica la baja y el tenant queda `cancelled`.

### Rollback

- Código: revertir la PR. La petición pendiente deja de tener efecto; las bajas ya aplicadas se mantienen como bajas.
- Base de datos: las columnas quedan sin uso; no hace falta migración inversa (`ALTER TABLE tenant_subscriptions DROP COLUMN cancel_requested_at, DROP COLUMN cancel_request_reason;` si se quiere limpiar).
- Si el cron ya dio de baja a algún tenant por error, hay que devolverlo a mano desde su ficha en el panel admin: el cron solo actúa sobre peticiones pendientes, así que no vuelve a tocarlo.

## 222. Blog del negocio: autor, categorías y fecha (fase 3, PR 11)

Undécima PR del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, fase 3). Cambia cómo se ve el blog del negocio y lo que sabe Google de cada entrada. No cambia ninguna dirección ni ningún dato existente.

- **Un solo H1 por página (B12)**: un `#` dentro del texto de una entrada se pinta como H2. El título de la entrada sigue siendo el único H1. Se hace en el marcado (`demoteBlogH1` en shared), así que el texto no cambia; los bloques de código no se tocan.
- **Autor (F3)**: campo opcional por entrada (hasta 80 caracteres). Si está vacío, no se muestra nada ni va en los datos estructurados.
- **Categorías (F3)**: hasta 3 etiquetas cortas (40 caracteres cada una). Se muestran en el listado y en la entrada. Al guardar se quitan las vacías y las repetidas (sin distinguir mayúsculas).
- **Fecha visible (F3)**: la fecha de publicación sale en el listado y en la entrada, en la zona horaria del negocio (antes dependía de la del servidor).
- **Datos estructurados**: `BlogPosting` lleva `author` (solo si hay autor), `articleSection` (con las categorías), `datePublished` y `dateModified`.
- **Panel**: en Configuración → Web → Blog, el diálogo de la entrada tiene los campos Autor y Categorías. Con más de 3 categorías avisa y no deja guardar; el servidor también lo rechaza (400).

**Migración**: `20270403100000_tenant_blog_meta` solo añade dos columnas a `blog_posts` (`author_name` nulo y `categories` vacío por defecto). No toca los datos. Se aplica con el resto de migraciones al arrancar el API (`migrate deploy`).

**Qué comprobar tras desplegar** (en un negocio con Web Premium y al menos una entrada):

1. Una entrada con un `#` en el texto se ve con el título en tamaño de subtítulo, y la página tiene un solo `h1` (el del título de la entrada).
2. En el diálogo de una entrada, poner «Precios, Consejos, Guías, Otra» avisa de que son 4 y el botón Guardar no se activa.
3. Una entrada con autor muestra «Por <autor>» debajo de la fecha, y el código fuente trae `"author":{"@type":"Person"…}`. Una sin autor no muestra nada y no trae el campo `author`.
4. El listado muestra las categorías como etiquetas y la fecha de publicación en la hora del negocio.

**Rollback**: revertir el commit. Las columnas nuevas se quedan vacías y no afectan a nada; no hay que borrarlas.

**Pendiente (no entra en esta PR)**: el blog de TrasterOS (F4) y las páginas de categoría (no se han pedido). La fecha de «actualizado» no se enseña en la página; solo va en los datos estructurados (`dateModified`).

## 223. Web del SaaS: eventos de GA4 (fase 4, PR 16)

Decimosexta PR del plan de SEO (`docs/SEO_WEBS_PLAN.md`, fase 4, F7 en su parte de la web de TrasterOS). Solo afecta a trasteros.pro; las webs de los negocios no cambian. Sin migración ni variables nuevas.

**Eventos** (solo si el visitante pulsa «Aceptar todas» en el aviso de cookies y hay un ID de GA4 configurado; si no, no se manda nada):

| Evento           | Cuándo                                                                                 | Parámetros                                                                |
| ---------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `generate_lead`  | Formulario enviado con éxito: contacto de la portada, demo o informe de la calculadora | `form` (`contact`, `demo`, `calculator`); en la demo, `place` (la página) |
| `sign_up`        | Cuenta creada (antes de verificar el correo)                                           | `method: email`, `plan` (el plan elegido)                                 |
| `email_verified` | Correo de la cuenta verificado                                                         | ninguno                                                                   |

Ningún evento lleva email, nombre, empresa, teléfono ni enlaces: los parámetros pasan por `platformEventParams` (shared), que solo admite identificadores cortos, y la página se manda como `page_location` sin enlaces secretos (`/verify-email/<token>` → `/verify-email/enlace`) ni datos personales. La carga de GA4 también cambia por `x` los valores de `?email=`, `?name=`, `?company=`, `?phone=`… y cualquier valor con `@` (el enlace de una propuesta comercial a `/register` los trae). **La contratación del plan no se mide con GA4**: sigue con el sistema propio de la plataforma.

**Qué configurar**:

1. Panel admin → Web de TrasterOS → SEO de la web → «Google Analytics 4»: el ID de medición (`G-…`).
2. Antes de activarlo, actualizar la Política de Cookies y la de Privacidad (Comunicación → Páginas legales): el texto por defecto dice que no hay cookies de analítica. Lo revisa la asesoría; esta PR no lo cambia.
3. En GA4 → Administrar → Eventos clave: marcar `generate_lead` y `sign_up` (y, si interesa, `email_verified`). Los eventos aparecen en la lista cuando llega el primero (hasta 24 h).

**Cómo probarlo** (vista de depuración, sin datos reales):

1. Instalar la extensión «Google Analytics Debugger» o abrir trasteros.pro con `?gtm_debug=x`, y abrir GA4 → Administrar → DebugView.
2. En una ventana privada, aceptar todas las cookies, enviar el formulario de contacto, registrarse con un email de prueba y abrir el enlace de verificación.
3. En DebugView deben salir `generate_lead` (`form: contact`), `sign_up` (`method: email`, `plan`) y `email_verified`, y en ninguno el email ni el nombre. La `page_location` del evento de verificación debe terminar en `/verify-email/enlace`.
4. Repetir eligiendo «Solo necesarias»: no debe cargarse `googletagmanager.com` (pestaña Red) ni salir ningún evento.

**A vigilar**: GA4 cuenta las navegaciones dentro de la web («Cambios de página basados en el historial» de la medición mejorada) y puede usar como página de origen la dirección anterior tal cual. Comprobar en DebugView que el `page_view` de `/dashboard` tras verificar no lleva el token en `page_referrer`; si lo lleva, desactivar esa opción en GA4 → Flujos de datos → Medición mejorada.

**Rollback**: revertir el commit; no hay datos que deshacer.

## 224. Webs de negocios: /precios y /contacto propios (fase 1, PR 3)

Tercera PR de la fase 1 del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, D2, B6 y lo que quedaba de B8). **Sin migraciones ni variables nuevas.** No toca la web de TrasterOS.

- **`/precios` y `/contacto` con contenido propio (D2, B6)**: hasta ahora eran la portada bajando sola a una sección (casi la misma página que `/`). Ahora son páginas propias, con la cabecera y el pie de la plantilla del negocio (código común: valen para todas las plantillas):
  - `/precios`: H1 «Precios de trasteros en <ciudad>», un texto hecho con sus datos (tamaños, m², precios, precio por m², cuántos tamaños quedan libres), cada local con sus tamaños de menor a mayor (m², precio al mes con el **IVA real del tipo**, «Exento de IVA» en viviendas, libres / «¡Quedan N!» / agotado, fianza si el tamaño la tiene) y «Reservar este tamaño» o «Avísame cuando haya», la promoción activa si la hay y las preguntas de precio que se pueden responder con datos (cuánto cuesta, IVA, fianza y su devolución, baja, agotados). Una pregunta sin su dato no sale: sin fianza en ningún tamaño no se habla de fianza; con viviendas no se dan las condiciones del contrato de trastero (`packages/shared/src/web/prices-page.ts`).
  - `/contacto`: H1 «Contacta con <negocio>», cada local con dirección, teléfono, email, horario, mapa y cómo llegar, el botón de WhatsApp si el negocio lo tiene y el formulario si tiene la sección de contacto activa.
  - Siguen existiendo solo en el dominio propio y en el subdominio del negocio (en `trasteros.pro/s/<slug>/precios` dan 404, como antes), con su canónica a sí mismas y en el sitemap del dominio. Los textos SEO propios (`webSeo.pricesTitle`, etc.) siguen mandando.
  - Antes llevaban siempre `index`; ahora la misma decisión de indexación que la portada (D3/D4: subdominio, negocio sin indexar o de baja → `noindex`).
  - Datos estructurados: el local es el **mismo nodo** que en la portada y su ficha (mismo `@id`) y aquí se le añade su `OfferCatalog` (en `/precios`) o su `contactPoint` (en `/contacto`), con `WebPage`/`ContactPage`, miga de pan y `FAQPage` con las preguntas que se ven.
- **La landing manda dos datos más**: la fianza de cada tamaño (`unitTypes[].depositAmount`, la que pide la reserva online) y las condiciones del contrato de trastero que ya publican sus condiciones generales (`rentalConditions`: baja a final de mes y días para devolver la fianza).
- **B8 (lo que faltaba)**: el `SelfStorage` de la portada añade `currenciesAccepted` y las características del local (`amenityFeature`), igual que su ficha. La foto (`image`) ya iba desde la PR 9.

**Aviso a quien tenga anuncios**: las direcciones no cambian (`/precios` y `/contacto` siguen funcionando), pero ya no enseñan la portada entera: enseñan la tabla de precios o los datos de contacto. Si un anuncio contaba con ver toda la portada, conviene revisarlo.

**Qué comprobar tras desplegar** (en GUÁRDALO, `guardalobox.es`):

1. `https://guardalobox.es/precios`: H1 con la ciudad, el texto con precios y m², la lista de tamaños con su precio con IVA, la fianza donde la haya, «Reservar este tamaño» (lleva a la reserva con ese local y tamaño) y las preguntas de precio. Ya no baja sola a mitad de la portada.
2. `https://guardalobox.es/contacto`: los datos de cada local con el mapa y el horario, y el formulario si la sección está activa.
3. Código fuente de las dos: `<link rel="canonical">` a sí mismas, el `SelfStorage` con el mismo `@id` que la portada y `hasOfferCatalog` o `contactPoint`.
4. `https://guardalobox.es/sitemap.xml` sigue listando `/precios` y `/contacto`; `https://guardalobox.es/l/en/precios` en inglés.
5. En Search Console, pedir la indexación de `/precios` y `/contacto`.

**Rollback**: revertir el commit. No hay datos que deshacer.

**Pendiente (no entra en esta PR)**: la página de Valencia (D11), el inglés del blog (PR 6), el H1 editable por el negocio y el preaviso de baja en días (es por contrato, no un dato del negocio).

## 225. Webs de negocios: H1 editable, variables de dato real y página de Valencia (PR 10)

Décima PR del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, F5, F6 y D11). No toca la web de TrasterOS, `/precios` ni `/contacto` (salvo que sus títulos propios ya admiten variables) ni el inglés.

- **H1 propio en las páginas de zona y de ciudad (F5)**: campo «Título principal (H1)» en Configuración → Web pública → Páginas de zona (hasta 90 caracteres). Vacío = el de siempre («Trasteros en X» / «Trasteros cerca de X»). Con un solo local en la ciudad (la página muestra la ficha del local) también vale. Solo en español: en inglés se usa el generado, como el resto de textos propios.
- **Título y descripción para Google de la ficha de cada local (F5)**: tarjeta «Textos para Google de la ficha» en la ficha del local → Ajustes (70 y 200 caracteres). Vacíos = los generados con localidad, tamaños y precio. Se usan con Web Premium, como los de la portada. Si la ciudad del local solo tiene ese local y la página de la ciudad no tiene título propio, la página de la ciudad usa los de la ficha.
- **Variables de dato real (F6)**: en los títulos y descripciones de la portada (Configuración → Web → SEO), el titular y el «quiénes somos», los de la ficha de cada local y en los textos de las páginas de zona (H1, texto, nota del local más cercano, preguntas, título y descripción) se pueden escribir `{precio_desde}` (precio más bajo con IVA de los tamaños disponibles, «48,40 €»), `{horario}` (horario resumido del local: «lun.–vie. 09:00–20:00; sáb. 10:00–14:00»), `{ciudad}` y `{local}`. La web las sustituye al servir la página (cada 60 s, con la caché de la portada), así que el precio no se queda viejo. En la base de datos se guarda el texto con las variables. Funciones puras en `packages/shared/src/web/seo-variables.ts` (`fillSeoVariables`) y `seo-texts.ts`.
  - Sin dato (todo agotado, local sin horario, varios locales para `{local}`): la variable se quita con lo que la acompaña («desde {precio_desde}/mes con el IVA incluido» entero, «en {ciudad}»; si esa palabra abre una frase de un texto con varias, la frase entera); si no va detrás de una de esas palabras, se quita el paréntesis, la frase o el trozo entre separadores (·, |, —, coma) que la contiene, con su etiqueta («Horario: {horario}»). Nunca quedan llaves. **Límites**: una frase única sin separadores y sin palabra de enlace delante («Abrimos {horario}») se queda sin la variable («Abrimos»), y «el de {local}» sin local deja «el»; conviene escribir «Horario: {horario}» o poner la variable tras «desde/en/de» y no tras un artículo.
  - En una página de zona con varios locales, `{local}` y `{horario}` no tienen un dato único y se quitan; con uno solo (la ciudad con un local o la zona cercana con su centro más cercano), son los de ese local.
  - Una pregunta de la zona que queda sin pregunta o sin respuesta al quitar variables no se muestra.
- **Zona cercana (D11)**: el botón «Reservar» de una página de zona con un solo local lleva a la reserva de ese centro (antes, a la reserva general).

**Migración**: `20270404100000_tenant_h1_variables` añade tres columnas nulas: `web_area_pages.h1`, `facilities.seo_title` y `facilities.seo_description`. No toca datos. Se aplica con el resto al arrancar el API (`migrate deploy`).

**Cómo crear la página de Valencia (D11)** (GUÁRDALO, con «SEO local» y Web Premium):

1. Configuración → Web pública → Páginas de zona → «Nueva zona cercana».
2. Pueblo o zona: «Valencia» (dirección `/trasteros-en-valencia`). Locales que se muestran: solo Mislata.
3. Rellenar «Local más cercano», «Título principal (H1)», «Título para Google», «Descripción para Google» y el «Texto de la página» con el borrador del informe de la PR (sin decir que hay trasteros en Valencia capital). El texto necesita **120 palabras o más** para ir a Google; el panel lo avisa.
4. No poner «Valencia» en «Zonas cercanas a las que das servicio»: así no se declara como área servida en los datos estructurados.
5. Guardar con «Publicar esta página» marcada.

**Qué comprobar tras desplegar**:

1. `https://guardalobox.es/trasteros-en-valencia`: H1 propio, el texto con el precio de hoy (no la variable), la pregunta «¿Tenéis trasteros en Valencia?» con la respuesta «No tenemos centro en Valencia. El más cercano es …», y «Reservar» lleva a `/reservar/mislata`. Código fuente: `index`, canónica a sí misma, y el `SelfStorage` de Mislata sin `areaServed` «Valencia».
2. `https://guardalobox.es/sitemap.xml` lista `/trasteros-en-valencia` (si tiene 120 palabras o más).
3. En la ficha de Mislata → Ajustes, poner un título con `{precio_desde}`: el `<title>` de la página de la ciudad (o de la ficha) enseña el precio real. Marcar todos los tamaños como no disponibles en una prueba: el título pierde «desde …» sin dejar llaves.
4. En una página de zona, escribir un H1 y vaciarlo: vuelve el generado.

**Rollback**: revertir el commit. Las columnas quedan sin uso y no afectan; si se quiere limpiar: `ALTER TABLE web_area_pages DROP COLUMN h1; ALTER TABLE facilities DROP COLUMN seo_title, DROP COLUMN seo_description;`. Un texto que ya lleve variables se vería con las llaves tras el rollback: quitarlas antes en el panel.

## 226. Webs de negocios: inglés (fase 1, PR 6)

Sexta PR de la fase 1 del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, D6 y B9). **Sin migraciones ni variables nuevas, sin cambios en el API.** No toca la web de TrasterOS. Se aplica lo recomendado en D6; la alternativa (idiomas por negocio) no.

- **Lo no traducido no se ofrece en inglés**: las entradas del blog, el listado del blog (títulos y resúmenes escritos en español) y las páginas de zona o de ciudad con texto propio del negocio (introducción, nota del centro más cercano o preguntas propias). Su dirección `/l/en/...` sigue funcionando para quien navega en inglés, pero su canónica es la española y ni la española ni la inglesa llevan `hreflang`. El sitemap del dominio solo anuncia la versión inglesa de lo traducido (las zonas con texto propio salen sin ella; si no se pueden cargar los datos de la portada, ninguna zona la lleva). Regla común en `packages/shared/src/web/tenant-languages.ts`.
- **Lo traducido mantiene `hreflang` es/en**: la portada, `/precios`, `/contacto`, la ficha de cada local (todo con textos generados) y las páginas de ciudad sin texto propio. La reserva no cambia.
- **Portada en inglés (`/l/en`)**: título generado en inglés con las localidades, el precio «desde» y el nombre, de 60 caracteres como mucho («Storage units in Mislata from €25/month · GUÁRDALO»). Antes salía el titular de la portada o el título SEO que el negocio escribe en español.
- **Idioma del documento**: `lang="en-GB"` en todas las páginas inglesas, también con las plantillas con marco propio (Cabe, Trstrom, OnePageMovil, Onepage, Escaparate, Corporativa), donde faltaba en el blog, las fichas y las zonas, y se mantiene al navegar sin recargar. El HTML que manda el servidor sigue diciendo `es-ES` y lo corrige un script al empezar a pintar: ponerlo en el servidor obligaría al layout raíz a leer la petición y volvería dinámicas todas las páginas estáticas de la plataforma. Como señal del servidor, `/l/en…` responde con la cabecera `Content-Language: en-GB`.
- El `BlogPosting` de las entradas declara `inLanguage: es-ES` (antes `en-GB` en `/l/en/blog/…`).

**Qué comprobar tras desplegar** (en GUÁRDALO, `guardalobox.es`):

1. Código fuente de `https://guardalobox.es/l/en/blog/<una entrada>`: `<link rel="canonical">` a `https://guardalobox.es/blog/<la entrada>` y ningún `<link rel="alternate" hreflang>`. La entrada española, igual (canónica a sí misma, sin `hreflang`).
2. `https://guardalobox.es/l/en`: título en inglés de 60 caracteres como mucho, canónica a sí misma y `hreflang` es/en/x-default. En las herramientas del navegador, `document.documentElement.lang` es `en-GB` y la respuesta lleva `Content-Language: en-GB`.
3. `https://guardalobox.es/l/en/precios` y la ficha de un local en inglés: canónica a sí mismas y `hreflang` es/en.
4. Una página de zona con texto propio en inglés (`/l/en/trasteros-en-<zona>`): canónica a la española y sin `hreflang`.
5. `https://guardalobox.es/sitemap.xml`: el blog sin versión inglesa; la portada, precios, contacto y locales con ella.
6. En Search Console, las `/l/en/blog/…` irán pasando a «Página alternativa con etiqueta canónica adecuada». Es lo esperado.

**Rollback**: revertir el commit. No hay datos que deshacer; Google tardará unas semanas en volver a tratar las versiones inglesas como propias.

**Pendiente (no entra en esta PR)**: que el negocio escriba sus textos en inglés (idiomas por negocio, la alternativa de D6) y pasar `<html lang>` al servidor si un día el layout raíz se parte por zonas.

## 227. Webs de negocios: eventos de GA4 (fase 4, PR 15)

Primera PR de la fase 4 del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`, B14 y la parte de los negocios de F7). **Sin migraciones ni variables nuevas.** No toca la web de TrasterOS (eso fue la PR 16, §223). Todo sigue saliendo **solo si el negocio tiene GA4 y el visitante pulsó «Aceptar todas»**, y sin datos personales: los textos pasan por `safeEventLabel` (fuera emails y números de seis cifras o más, como un teléfono o un documento) y la página va sin enlaces secretos.

- **Llamar y WhatsApp desde un solo sitio**: `AttributionRecorder` (montado en todas las páginas de la web y en la reserva) mira el enlace pulsado y manda `phone_click` o `whatsapp_click` con `contact_method` (`phone` / `whatsapp`). Antes solo algunas plantillas mandaban `whatsapp_click` y nadie mandaba la llamada. El nombre y los parámetros salen de `tenantContactEvent` (shared); se quitan las llamadas sueltas de las plantillas para no contar dos veces.
- **Pago completado en la vuelta de Redsys y Bizum**: `/pay/redsys/ok` carga el GA4 del negocio (con su aviso de cookies si aún no eligió) y manda `payment_completed` con `payment_method` (`card`, `bizum` o `redsys` si el TPV ofreció las suyas) y `payment_provider: redsys`. Ni importe, ni factura, ni número de operación. Una recarga o volver atrás no lo repiten. El pago con tarjeta por Stripe en la firma manda el mismo evento con `payment_provider: stripe`, y `payment_redirect` (salida al TPV) usa los mismos parámetros.
- **La vuelta de Redsys es en la web del negocio**: `DS_MERCHANT_URLOK`/`URLKO` usan su dominio propio verificado si lo tiene (antes, siempre `trasteros.pro`), donde está el permiso de cookies del visitante, y llevan `&m=card|bizum`. La marca pública (`GET /public/landing/brand/:slug`) añade `googleAnalyticsId` y `customDomain`.
- **Tamaño con nombre**: `size_selected` (`unit_size`, `place: booking`) al elegir local y tamaño en la reserva, y `unit_size` en los clics de «Reservar este tamaño» y «Avísame» de todas las plantillas, `/precios`, el blog y la calculadora (`calculator_recommendation_shown` pasa de `unitType` a `unit_size`).
- **Disponibilidad vista**: `availability_viewed` (`facility_count`, `size_count`, `sizes_available`) una vez cuando la reserva enseña los tamaños y precios.
- **`?hold=` y `?preview=` no llegan a GA4**: se cambian por `enlace` como `?token=` (`SECRET_QUERY_SOURCE`), en la carga de GA4 y en cada evento. Con `?hold=` se reserva el trastero guardado de la lista de espera.
- Los eventos solo van al GA4 del negocio: si `gtag` es el de la web de TrasterOS (al llegar navegando desde ella) o el visitante retiró el permiso en esa visita, no se mandan.

**Qué comprobar tras desplegar** (en GUÁRDALO, `guardalobox.es`, con la vista de depuración de GA4: Administrar → DebugView, abriendo la web con la extensión Google Analytics Debugger o con `?_dbg=1` según la configuración de la propiedad):

1. Aceptar todas las cookies. Pulsar el teléfono y el botón de WhatsApp (cabecera, portada y barra del móvil): llegan `phone_click` y `whatsapp_click` con `contact_method`, **uno** por clic, sin el número.
2. «Reservar este tamaño» en la portada o en `/precios`: `cta_reservar_click` con `unit_size`. En la reserva: `availability_viewed` al cargar y `size_selected` con el tamaño al elegirlo.
3. Abrir `https://guardalobox.es/reservar?hold=prueba`: en DebugView, `page_location` lleva `hold=enlace`.
4. Un pago de prueba con Bizum o tarjeta por Redsys: vuelve a `https://guardalobox.es/pay/redsys/ok?t=…&m=…` y llega `payment_completed` con `payment_method`. Recargar la página no lo repite.
5. Con «Solo necesarias» no llega nada a GA4.
6. En GA4, marcar como conversión (evento clave) `phone_click`, `whatsapp_click` y `payment_completed`, y crear las dimensiones personalizadas `unit_size`, `contact_method` y `payment_method` (ámbito evento) para verlas en los informes.

**Rollback**: revertir el commit. No hay datos que deshacer. Los pagos que estén en el TPV al desplegar vuelven a la dirección con la que salieron.

**Pendiente (no entra en esta PR)**: medir el pago desde el área de clientes (no carga el GA4 del negocio) y los clics de email y «cómo llegar» en GA4 (la medición propia ya los cuenta). **Actualizado en §238**: el primer pago de una contratación hecho desde el área de clientes por Redsys sí se mide; `payment_completed` no cuenta las cuotas ni los cobros del equipo.

## 228. Webs de negocios: peso de las páginas (fase 4, PR 13)

M5 del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`). **Sin migraciones, sin variables nuevas y nada que tocar en Portainer**: basta con redesplegar la imagen de la web (y las del API y el worker, que se construyen con la misma librería compartida). No cambia nada visible: mismos textos, SEO, eventos de GA4, enlaces de reserva, dominio propio y versión `/l/en`.

- **Sin los textos de la plataforma en las webs de los negocios**: el layout raíz ya no mete en el HTML el catálogo de textos del panel y de trasteros.pro (`messages/es.json`, unos 50 KB). Lo ponen las secciones que lo usan (`GlobalIntlProvider`: panel, panel admin, widget y las páginas públicas de TrasterOS). Las webs de los negocios (`/s/…` y la reserva, en su dominio propio, subdominio o la plataforma) solo llevan su catálogo.
- **De su catálogo, solo lo que usa la página** (`publicWebClientMessages`): ya iba solo el idioma de la página; ahora además se quitan los textos de las otras plantillas con marco propio, los de la reserva y la firma, los de `/precios` y `/contacto` fuera de esas páginas y los de las landings de promoción fuera de ellas. Lo que se traduce en el servidor sigue usando el catálogo entero.
- **Solo el código de la plantilla del negocio**: las seis plantillas con marco propio (Cabe, Trstrom, Una página móvil, Una página, Escaparate y Corporativa) se cargan con `next/dynamic` desde un componente cliente (`FramedTemplate`): cada una va en su fichero y el navegador solo descarga el de la plantilla elegida (5-10 KB comprimidos). Se siguen pintando en el servidor.
- **La librería compartida, solo lo que se usa**: `@storageos/shared` se compila además en ESM (`dist/esm`, condición `webpack` de `exports`, `sideEffects: false`), así el empaquetador de la web deja fuera los módulos que no usa. El API y el worker siguen cargando la versión CommonJS de siempre (`require`). Afecta a toda la web, también al panel: `/dashboard` pasa de 611 a 366 kB de JS inicial, `/login` de 434 a 192 kB.

Medido con `next build` y la web servida contra un API simulado (las nueve plantillas), antes → después:

|                                                         | Antes                  | Después                                |
| ------------------------------------------------------- | ---------------------- | -------------------------------------- |
| JS inicial de `/s/[slug]` (tabla de `next build`)       | 453 kB                 | 199 kB                                 |
| JS inicial de la ficha `/s/[slug]/[facility]`           | 466 kB                 | 216 kB                                 |
| JS que descarga la portada (sin comprimir / comprimido) | 1.812 / 531 KB         | 940 / 293 KB + 5-10 KB de su plantilla |
| HTML de la portada (Estándar)                           | 180 KB (42 comprimido) | 108 KB (20)                            |
| HTML de la portada (Cabe, Trstrom)                      | 197 KB (46)            | 129 KB (26)                            |
| HTML de la ficha de un local                            | 137-141 KB (37-38)     | 65-72 KB (15-18)                       |

**Qué comprobar tras desplegar** (en `guardalobox.es` y en otra web con otra plantilla):

1. La portada, `/mislata`, `/precios`, `/contacto`, el blog, una landing de promoción y `/l/en` se ven igual que antes, sin textos raros del tipo `publicWeb.algo` y sin errores en la consola del navegador.
2. En las herramientas del navegador (pestaña Red, filtrar JS), la portada descarga alrededor de 300 KB comprimidos de JS y solo un fichero de plantilla.
3. El panel del negocio (Resumen, Configuración), el panel admin, el widget y la portada de trasteros.pro con sus textos de siempre.
4. Reservar desde la web y firmar: igual que antes.

**Rollback**: revertir el commit y redesplegar la web, el API y el worker. No hay datos que deshacer.

**Pendiente (no entra en esta PR)**: optimizar con `next/image` los logos subidos (hoy van sin optimizar porque pueden estar en cualquier dominio; con un logo subido al almacenamiento de la plataforma se podría, pero hay que revisar a ojo en las nueve plantillas que la compresión no emborrone los logos con texto). Y el marco de la plataforma (`PublicChrome` con su cabecera, pie y aviso de cookies) sigue descargándose en las webs de los negocios aunque no se pinta.

## 229. Web del SaaS: blog con categorías, vista previa y programación; `lastmod` y empresa en los datos estructurados; límites de los planes del catálogo (F4, M9 y M11)

Restos del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`) que tocan solo la web de TrasterOS (trasteros.pro). No toca las webs de los negocios.

- **Migración** `20270405100000_platform_blog_schedule_categories`: añade a `platform_blog_posts` las columnas `categories` (lista de texto, vacía por defecto) y `publish_at` (nula), y un índice parcial de las programadas. La tabla sigue siendo global con su `REVOKE`; no cambia ningún dato. Se aplica sola al arrancar el API (`migrate deploy`).
- **Blog de TrasterOS (F4)**, panel admin → Plataforma → Blog de TrasterOS:
  - **Categorías**: hasta 3 por entrada, separadas por comas. Salen en el listado, en la entrada (con enlace al filtro) y en los datos estructurados (`articleSection`). El blog tiene un filtro por categoría (`/blog?categoria=<categoría>`) que **no se indexa** y lleva la canónica a `/blog`: con pocas entradas, una página por categoría sería contenido repetido. Si más adelante hay muchas entradas, se puede decidir hacer páginas de categoría indexables.
  - **Programar**: Borrador / Publicar ahora / Programar (día y hora de España). La programada sigue en borrador y la publica la tarea `blog.publish-scheduled` (la misma del blog de los negocios, **en el worker**, cada 5 minutos) con la fecha programada como fecha de publicación (si ya se había publicado antes, conserva la primera). La web tarda hasta un minuto más en enseñarla (caché).
  - **Vista previa en la web**: botón del ojo en las entradas no publicadas (lista y diálogo). Abre `https://trasteros.pro/blog/<dirección>?preview=…`, un enlace firmado que vale **30 minutos**, con aviso arriba, `noindex, nofollow`, sin datos estructurados ni medición de origen. Enseña la versión guardada. El enlace lo genera el API con `WEB_BASE_URL`.
- **`lastmod` real en el sitemap de trasteros.pro (M11)**: cada página lleva la fecha en que cambió lo que enseña; nunca la hora de la petición:
  - páginas cuyo texto vive en el código (funcionalidades, soluciones, calculadora): la fecha de su texto (**corregido en §238**: antes era la del despliegue, `STORAGEOS_BUILD_TIME`, que ya no existe);
  - portada: lo más reciente entre el despliegue, el último guardado de Web de TrasterOS y los planes; `/precios`: el despliegue, Web de TrasterOS y la última modificación de los planes;
  - blog: la entrada más reciente modificada; cada entrada, su última modificación (como antes);
  - legales: la fecha de guardado en Páginas legales (si sigue el texto de serie, la del despliegue); declaración responsable: la fecha de firma.
  - Los sitemaps de las webs de los negocios no cambian en esta PR (la parte B de M11 sigue pendiente).
- **`Organization` (M11)**: añade `legalName` y la dirección (calle, código postal, localidad y país) de **Facturación SaaS** (los datos del emisor, los mismos del aviso legal). Sin nombre legal no se ponen; sin dirección en Facturación SaaS se usa la del pie, como antes. Las redes siguen saliendo del pie de la web.
- **Planes (M9)**:
  - La línea de límites de cada tarjeta («Hasta 50 trasteros · 1 local · 1 usuario») sale del catálogo (panel admin → Planes: máximo de trasteros, locales y usuarios). Si el API no responde, se usa el texto de serie.
  - Descripción de `/precios` para Google: 144 caracteres (antes 183).
  - Cuándo se cuentan los trasteros de más del plan Basic, dicho como lo hace el sistema: con la remesa SEPA y Redsys, justo antes de cobrar; con Stripe y el pago a mano, la tarea de cada mañana (6:15, hora de España). Se corrige en la pregunta de `/precios` y en el panel admin → Planes (decía «unos días antes»).

### Qué comprobar tras desplegar

1. Migración aplicada y el worker desplegado con el API (la publicación programada corre en el worker).
2. Panel admin → Blog de TrasterOS: crear una entrada con dos categorías y programarla para dentro de 10 minutos. Sale como «Programada» con la fecha. Pasados unos minutos, sale publicada en `https://trasteros.pro/blog` con sus categorías.
3. En un borrador, el botón del ojo abre la vista previa con el aviso amarillo; el código fuente lleva `noindex, nofollow`. Pasados 30 minutos, el enlace da 404.
4. `https://trasteros.pro/blog?categoria=<categoría>` filtra y lleva `noindex, follow` y la canónica a `/blog`.
5. `https://trasteros.pro/sitemap.xml`: todas las páginas con `lastmod`; las de funcionalidades con la fecha del despliegue y la declaración responsable con la de su firma.
6. Código fuente de la portada: el `Organization` lleva `legalName` y `address` si Facturación SaaS tiene el nombre legal y la dirección.
7. Cambiar el máximo de usuarios de un plan en el panel admin → Planes: la tarjeta de la portada y de `/precios` lo refleja en un minuto.

### Rollback

- Código: revertir la PR. Las entradas programadas dejarían de publicarse solas (quedan en borrador) y las categorías no se enseñarían.
- Base de datos: no hace falta tocar nada para revertir el código. Para quitarlo del todo, una migración nueva con `DROP INDEX platform_blog_posts_publish_at_idx` y `ALTER TABLE platform_blog_posts DROP COLUMN categories, DROP COLUMN publish_at` (nunca editar la migración ya aplicada).

### Pendiente (no entra en esta PR)

- Páginas de categoría indexables (decisión del dueño cuando haya más entradas).
- `lastmod` real en los sitemaps de las webs de los negocios (parte B de M11).

## 230. Webs de negocios: imagen para redes, 404 con su marca y restos del plan SEO

Restos del plan de SEO de las webs de los negocios (`docs/SEO_WEBS_PLAN.md`: F9, B10, M3, M4 y lo que quedaba de M5). **Una migración** (`20270406100000_tenant_web_og_image`: columna `tenants.web_og_image_key`, se aplica sola al arrancar el API). **Sin variables nuevas ni nada que tocar en Portainer**: hay que redesplegar el API, el worker y la web. No toca la web de TrasterOS.

- **Imagen para redes elegida por el negocio (F9)**: tarjeta «Imagen para redes» en Configuración → Marca y SEO (todos los planes, como el favicon). JPG o PNG, máx. 5 MB, recomendado 1200 × 630 (se recorta por los bordes); se comprime en el navegador. Rutas `POST /settings/tenant/branding/og-image-upload-url` y `PUT /settings/tenant/branding/og-image` (`settings:manage`; clave de su carpeta `<tenant>/og-image/`, bytes reales comprobados, la anterior se borra, queda en el registro de actividad). La portada la sirve en `opengraph-image` (1200 × 630); las demás páginas sin imagen propia (ficha del local, ciudad y zona, `/precios`, `/contacto`, `/l/en`, blog, entradas sin portada y landings sin foto) la declaran también. Sin imagen subida todo queda como antes (la generada con su nombre, color y logo en la portada).
- **404 con la marca del negocio (F9)**: una dirección que no existe en su web (dominio propio, subdominio o `/s/<slug>/…`) enseña la cabecera y el pie de su plantilla, «Esta página no existe» y enlaces a su portada y a la reserva, en el idioma de la dirección (`/l/en/…` en inglés), con código **404**, `noindex` y título «Página no encontrada · <negocio>». Sin Google Analytics en esa página. Si no se sabe de qué negocio es o la web es externa, la 404 neutral de siempre; la de trasteros.pro no cambia.
- **Enlaces HTML de verdad en el pie y en los botones (B10)**: el logo del pie y su menú (Cabe, Trstrom, Una página móvil), «Ver trasteros» de cada centro, el aviso de la promoción y «Ver trasteros disponibles» de los usos son ahora `<a href>` a la sección de la portada (en la portada siguen bajando con scroll; desde el blog llevan a la portada). En el resto de plantillas, el nombre del negocio del pie («© 2026 <negocio>») enlaza a la portada. Mismo aspecto.
- **Tamaños de todos los centros en el HTML (M4)**: con varios locales, Cabe y Trstrom pintan los tamaños de todos (los de los centros no elegidos, ocultos hasta pulsar su pestaña). La interacción no cambia.
- **Ejemplos de capacidad más finos en Cabe (M3)**: siete tramos por m² (menos de 1,25; 1,75; 3; hasta 5; 7; 10; y más) en vez de tres; 1, 1,5 y 2,1 m² ya no comparten texto.
- **Logos subidos optimizados (M5)**: los logos subidos al almacenamiento de la plataforma se sirven con `next/image` (AVIF/WebP, a su tamaño, calidad 90); los pegados (otro dominio) siguen tal cual. Se comprobó a ojo en las nueve plantillas con un logo con texto (cabecera y pie, pantalla de alta densidad): sin diferencias visibles frente al original. Necesita `MINIO_PUBLIC_URL` al construir la web (ya está en `images.yml`); sin ella, como antes.
- **Sin el marco de trasteros.pro en las webs de los negocios (M5)**: su layout ya no monta `PublicChrome` (cabecera, pie y aviso de cookies de la plataforma, que ahí nunca se pintaban), así que su código no se descarga: unos 112 KB menos de JS sin comprimir (38 KB comprimidos) en cada página. El JS inicial que cuenta `next build` no cambia (199 kB la portada, 216 kB la ficha), porque el layout lo sigue importando para las páginas de la plataforma.

**Qué comprobar tras desplegar** (en `guardalobox.es` y en otra web con otra plantilla):

1. `https://guardalobox.es/no-existe` y `https://guardalobox.es/l/en/no-existe`: la cabecera y el pie de la web, «Esta página no existe» (o en inglés), enlaces a la portada y a la reserva; en las herramientas del navegador, código 404.
2. Subir una imagen en Configuración → Marca y SEO → «Imagen para redes» y pasar la portada y `/mislata` por el depurador de Facebook (Sharing Debugger) o de LinkedIn (Post Inspector): sale la imagen subida (las redes guardan la anterior unos días; el depurador la vuelve a leer).
3. Código fuente de la portada: el pie lleva `<a href="…">` al logo y a las secciones; con varios locales (Cabe o Trstrom), los tamaños de todos los centros están en el HTML.
4. Pestaña Red del navegador en la portada: el logo llega desde `/_next/image` (si está subido) y no se descarga el código de la cabecera de trasteros.pro.

**Rollback**: revertir el commit y redesplegar. La columna nueva puede quedarse (nadie la lee sin el código).

**Pendiente**: que el menú del pie lleve a `/precios` y `/contacto` (las páginas propias) en vez de a las secciones de la portada en el dominio propio; cambia a dónde llega quien pulsa, así que lo decide el dueño.

## 231. Fechas del negocio en hora de Madrid en cuatro sitios del API

Cuatro cálculos del API usaban el día o el mes en UTC donde el resto del sistema usa la zona del negocio (`tenant.timezone`, o Madrid para la plataforma). Entre las 00:00 de Madrid y las 00:00 UTC (22:00-24:00 UTC) daban un día o un mes distinto:

- **Informe «Resumen del mes»**: pedía un mes de historial de menos y faltaba «Ocupación al cerrar». Ahora cuenta los meses desde el mes en curso del negocio (`occupancyMonthsBack`).
- **Reserva antes de la apertura**: el vencimiento de la primera mensualidad (3 días la online, 15 la del panel) se contaba desde hoy en UTC y la factura se fecha con el día del negocio. Ahora los dos usan el día del negocio.
- **Aviso de renovación de los canales de marketing**: contaba los 7 días en UTC y «Hoy» en la zona del negocio; ahora el aviso usa la zona de cada negocio (`renewalDaysLeft`), también para pasar a la fecha siguiente las renovaciones vencidas.
- **Menores**: la exportación CSV de facturas de suscripción sin año toma el año de Madrid (el de la numeración) y el informe mensual de SEO local toma el mes anterior en la zona del negocio (`seoReportMonth`), también en el envío del día 3.

**No hay que tocar nada**: sin migración ni variables. Se despliegan el API y el worker como siempre.

## 232. Webs: `lastmod` real en los sitemaps de los negocios y «En qué plan está» en trasteros.pro

M11 (parte de las webs de los negocios) y M8 del plan de SEO de las webs (`docs/SEO_WEBS_PLAN.md`). **Una migración (se aplica sola), sin variables nuevas y nada que tocar en Portainer**: redesplegar api, worker y web.

- **Migración `20270409100000_tenant_web_content_updated_at`**: `tenants.web_content_updated_at`, la fecha del último cambio de lo que enseña la web de cada negocio. Se rellena con `updated_at` (lo único que se sabía); a partir de ahí la marcan los ajustes de la web, la marca (color, logo, dominio), el nombre y el contacto, el favicon, las fotos de la portada, borrar una pregunta frecuente o una página de zona y, en el panel admin, la página de ciudad con un solo local.
- **`lastmod` de `https://<dominio>/sitemap.xml`** (`GET /public/landing/sitemap` → `lastmods` de cada negocio): portada y `/precios`, la web más sus locales (también los borrados o apagados), sus trasteros (precio y disponibilidad) y sus tamaños; `/contacto`, la web y los datos de los locales; la ficha de cada local, la suya, la de sus trasteros y la de los tamaños; las ciudades y zonas, su texto propio y sus locales; las landings, la suya; el blog, cada entrada. Antes todas llevaban `tenants.updated_at`, que cambia con cualquier tarea (informes, avisos…). No se usa la fecha del despliegue (lo hace el sitemap de trasteros.pro): cambiaría todas las webs de todos los negocios cada vez que se publica código. Los textos legales no van en el sitemap (siempre `noindex`) y `/s/<slug>` tampoco (D4), así que no llevan fecha.
- **trasteros.pro, páginas de funcionalidades y soluciones**: bloque «En qué plan está» antes de las preguntas, sacado del catálogo público de planes (sus funciones, panel admin → Planes) y de los complementos (`featureAvailability` en shared): qué planes lo incluyen y en cuáles es complemento y por cuánto. Si el API no responde, no sale (mejor nada que un plan equivocado). Capturas de las que ya había en 11 de las 12 páginas, con texto alternativo propio de cada una (la de viviendas no tiene ninguna que encaje). Enlaces internos dentro del texto con la marca `[texto](/ruta)` (solo rutas internas) y, en `/funcionalidades`, a la portada y a `/precios`.

**Qué comprobar tras desplegar**:

1. `https://guardalobox.es/sitemap.xml`: cada URL con su `lastmod` y sin que cambie al recargar. Cambiar algo de la web en el panel (Configuración → Web) y, tras una hora (caché del sitemap), la portada, los locales y el contacto llevan la fecha nueva; cambiar el precio de un trastero de un local cambia su ficha, la portada y `/precios`, no el contacto.
2. En trasteros.pro, `/funcionalidades/control-de-accesos` y `/soluciones/operadores-self-storage`: el bloque «En qué plan está» dice lo mismo que la tabla de `/precios`; cambiar las funciones de un plan en el panel admin lo cambia también aquí (al minuto).
3. Las capturas nuevas (cobros, accesos, contratos, impagos, web, administradores) se ven bien en escritorio y móvil, y los enlaces del texto llevan a su página.

**Rollback**: revertir los commits y redesplegar. La columna nueva puede quedarse (nadie más la usa).

Subir o quitar la imagen para redes de un negocio (#1056) también marca `web_content_updated_at`. **Pendiente**: una captura para viviendas (no hay ninguna que encaje).

## 233. Fechas del negocio en hora de Madrid: los tres casos pendientes

Lo que quedó apuntado en el apartado 231:

- **Nombre del informe descargado** (desde el panel y desde el enlace del correo): la fecha del nombre (`informe-AAAA-MM-DD.xlsx`) es el día en que se pidió en la zona del negocio, no en UTC (`reportFileName`).
- **Plazo de apertura vencido de una reserva antes de la apertura**: el aviso al inquilino y al equipo sale al acabar el día límite en la hora del local (`preOpeningDeadlinePassed`, una sola función); la consulta del cron toma los plazos de hasta hoy en UTC y los ordena del más antiguo al más nuevo.
- **Renovaciones de los canales de marketing**: «Hoy» y el aviso diario usan la misma constante de 7 días (`MARKETING_RENEWAL_SOON_DAYS`, en `common/marketing/renewal-soon.ts`).

**No hay que tocar nada**: sin migración ni variables. Se despliegan el API y el worker como siempre.

## 234. Área de clientes: plazo para pagar un trastero adicional, aviso push de fin de contrato y prueba del recorrido

- **Plazo para firmar y pagar un trastero adicional** contratado desde el área de clientes: lo elige cada negocio en **Reservas → Ajustes** («Horas para pagar un trastero contratado desde el área de clientes», 24-168 h, 72 por defecto). El contrato guarda las horas con que se creó (`contracts.payment_hold_hours`) y su texto las dice («Si no se recibe en las 24 horas siguientes…»); la caducidad (`expireUnpaidBookings`) ya usaba la fecha límite. El resumen antes de contratar lo enseña al inquilino. La reserva online de la web no cambia: sigue con sus 72 h (`BOOKING_HOLD_HOURS`).
- **Aviso push «Tu contrato vence pronto»** al inquilino: ahora en su idioma (español o inglés, según su área de clientes) y abriendo directamente sus contratos (`/portal/consume?tab=contratos`). Sigue saliendo una sola vez por contrato y solo si el contrato está activo y sin renovación automática.
- **Prueba en navegador** del recorrido real del área de clientes (`apps/web/e2e/14-portal-journey.spec.ts`): enlace del equipo, Inicio, Contratos, Facturas, Accesos, recarga con la sesión guardada y cierre de sesión, sin errores de página.

### Despliegue

- **Migración** `20270412100000_portal_unit_payment_hours` (se aplica sola): `tenants.portal_unit_payment_hours` (entero, 72 por defecto, entre 24 y 168) y `contracts.payment_hold_hours` (entero, nulo = el de la reserva online). Sin variables nuevas.
- Se despliegan api, worker y web juntos (el aviso push lo manda el worker al pasar el cron `contracts.ending-soon`).

### Rollback

- Código: revertir la PR. Los trasteros adicionales volverían a guardarse 72 h y el push volvería a salir solo en español.
- Base de datos: no hace falta tocarla para revertir el código. Para quitarlo del todo, una migración nueva con `ALTER TABLE tenants DROP COLUMN portal_unit_payment_hours` y `ALTER TABLE contracts DROP COLUMN payment_hold_hours` (nunca editar la migración ya aplicada).

## 235. Plan Administrador v2: liquidación en PDF y Excel y factura de honorarios

Desde la ficha de un propietario → «Liquidación»:

- **PDF y Excel**: la vista previa de un periodo y cada liquidación guardada se descargan en PDF (Puppeteer, como el cierre de caja; se genera al pedirlo, no se guarda) y en Excel (hojas «Liquidación», «Cobros» y «Gastos»), con la marca del negocio (nombre, razón social, NIF y domicilio fiscal, color y logo subido).
- **Correo de la liquidación**: además del resumen, lleva «Descargar la liquidación en PDF», un enlace firmado sin sesión (`/v1/public/owner-statements/<id>.<firma>/pdf`, no caduca, como el de las facturas). El envío de correos no admite adjuntos.
- **Factura de honorarios**: botón «Emitir factura de honorarios» en una liquidación guardada. La emite **el negocio** (no el propietario) a un cliente de tipo empresa con los datos fiscales del propietario, que se crea o actualiza solo y **no cuenta como inquilino** (fuera de la lista de Inquilinos, del buscador, de las cifras, de las campañas y de los correos automáticos al inquilino). Base = honorarios de la liquidación, IVA del 21 %, sin local. Sigue el modo de emisión del negocio (en la app con Veri\*Factu o en Holded). Queda **cobrada** («Descontada de la liquidación», forma de pago «otro»): el importe ya se restó de lo transferido. El propietario recibe un correo con el enlace de la factura. Una por liquidación; si se anula o rectifica entera, se puede emitir otra. Con la factura viva, volver a guardar esa liquidación con otros honorarios da 409 (hay que anular o rectificar la factura antes).

**Migración** `20270410100000_owner_statement_fee_invoice` (se aplica sola): `customers.owner_id` y `owner_statements.fee_invoice_id`, las dos con índice único parcial. Sin variables nuevas (usa `API_BASE_URL` y `MASTER_ENCRYPTION_KEY`, ya presentes). Se despliegan el API, el worker y la web.

**Comprobar tras desplegar**: en un negocio con propietarios, descargar el PDF y el Excel de una liquidación; enviarla y abrir el enlace del correo sin sesión; emitir la factura de honorarios y ver que aparece en Facturas (cobrada, a nombre del propietario) y que el propietario no aparece en Inquilinos.

**Para la asesoría**: (1) que la factura de honorarios se dé por cobrada por compensación con la liquidación (forma de pago «otro»); (2) si algún propietario es persona física que actúa como empresario y debe retener IRPF sobre los honorarios (hoy la factura no lleva retención); (3) el tipo de IVA (21 %) de los honorarios de administración.

## 236. Verificación en dos pasos obligatoria para más roles

Hasta ahora el negocio solo podía exigir la verificación en dos pasos a propietarios y gestores (un interruptor). Ahora, en **Configuración → Seguridad**, el propietario elige:

- **A nadie**, **a propietarios y gestores** (lo de antes) o **a todo el equipo**.
- Y además, **roles a medida concretos** (por ejemplo, «Cobros»): quien tenga uno de ellos también tendrá que activarla. Con «A todo el equipo» no hace falta elegir roles.

Funciona igual que antes: quien esté incluido y no la tenga la activa al entrar (enrolment forzoso) o, si ya estaba dentro, al renovarse la sesión; mientras la regla se lo exija no puede quitársela. «Propietarios y gestores» incluye a quien tenga el rol de propietario o gestor y también a quien tenga un rol a medida cuyo rol base sea propietario o gestor (por ejemplo, un «Encargado» con base gestor), sin tener que marcarlo; los roles a medida marcados se suman a cualquiera de las opciones. No hay plazo de gracia (tampoco lo había). En **Usuarios**, la columna «Dos pasos» y el aviso de arriba marcan a quien la regla nueva se la exige y aún no la tiene. Solo el **propietario** puede cambiarla (un rol a medida con `settings:manage` recibe 403 `owner_only`) y queda en el registro de actividad.

**Migración** `20270421100000_two_factor_policy` (se aplica sola al arrancar el API): añade `tenants.two_factor_scope` (`none`|`managers`|`all`, por defecto `none`) y `tenants.two_factor_required_role_ids` (`UUID[]`). **Conserva lo que había**: los negocios con el interruptor activo pasan a «propietarios y gestores». La columna antigua `require_two_factor_for_managers` se queda como espejo (verdadera cuando la regla cubre a propietarios y gestores) para poder volver a una imagen anterior sin perder la regla; el API ya no la lee.

**Compatibilidad del API**: `GET/PATCH /settings/tenant/security` siguen aceptando y devolviendo `requireTwoFactorForManagers` (ver `docs/API.md`).

**No hay que tocar nada más**: sin variables nuevas. Se despliegan el API y la web.

### Rollback

- Código: revertir la PR. La imagen anterior lee la columna antigua, que sigue al día: los negocios con «propietarios y gestores» o «todo el equipo» quedarían con la regla de propietarios y gestores; lo de los roles a medida dejaría de aplicarse.
- Base de datos: no hace falta tocar nada. Para quitarlo del todo, una migración nueva con `ALTER TABLE tenants DROP CONSTRAINT tenants_two_factor_scope_check, DROP COLUMN two_factor_scope, DROP COLUMN two_factor_required_role_ids` (nunca editar la migración ya aplicada).

## 237. Franjas horarias de acceso hasta las 24:00

Las franjas de acceso por credencial son [inicio, fin) y el fin no admitía `24:00`: una franja de «todo el día» (`00:00`–`23:59`) dejaba sin acceso el último minuto. Ahora el fin admite `24:00` (solo como fin) y en Accesos → Credenciales cada franja tiene la casilla «Hasta el final del día (24:00)».

- **Migración** `20270406120000_access_window_end_of_day` (solo datos): las franjas guardadas con fin `23:59` pasan a `24:00`. Se aplica sola al desplegar.
- El toque de queda del local no cambia: admite cruzar medianoche y `00:00` como fin ya significa «hasta medianoche».

**No hay que tocar nada**: se despliegan el API y la web como siempre.

## 238. Webs: arreglos de la segunda revisión del SEO

Arreglos de todos los fallos (graves, medios y menores) de la segunda revisión en profundidad del SEO de las webs (`docs/SEO_WEBS_PLAN.md`, «Estado de la implementación»), en las webs de los negocios, en trasteros.pro, en la medición y en SEO Avanzado. **Una migración** (se aplica sola al arrancar el API), **sin variables nuevas** y nada que tocar en Portainer: hay que redesplegar **api, worker y web a la vez** (la vuelta de los pagos y el CORS de los subdominios cambian a los dos lados).

- **Migración `20270422100000_platform_website_content_updated_at`**: `platform_website.content_updated_at`, la fecha del último cambio **visible** de la web de TrasterOS (textos, pie, logo, oferta, SEO). Se rellena con `updated_at`. Guardar ajustes que no se ven (el email de destino del formulario, por ejemplo) ya no la mueve.
- `STORAGEOS_BUILD_TIME` deja de existir: si alguien la pasa como variable de build, se ignora.
- **Migración `20270425150000_seo_report_attempts`** (SEO Avanzado): `seo_reports.attempts`, intentos de envío de cada informe (los fallidos se reintentan como mucho 4 veces, pasada una hora, sin repetir destinatarios).

### Subdominios, dominios propios y el middleware

- **`trasteros.pro/s/<slug>` solo redirige al subdominio cuando está listo** (panel admin → Subdominios → «Hecho», que pone `subdomain_ready_at`; hasta 60 s de caché del middleware). Mientras no, `/s/<slug>` sigue sirviendo la web como antes. Al dominio propio verificado redirige siempre. `GET /public/landing/resolve-subdomain` añade `ready`; un API anterior sin el campo se trata como «sin configurar». El calendario de §215 se puede seguir sin romper nada.
- **CORS de los subdominios**: el API admite los orígenes `https://<slug>.<host de WEB_BASE_URL>` de negocios que existen (misma caché de 5 min que los dominios propios). `WEB_BASE_URL` del API debe ser el de producción (`https://trasteros.pro`). Sin esto, la reserva, el área de clientes y los pagos desde el subdominio fallaban.
- **API caído**: el middleware ya no confunde una caída del API (red, 5xx, 429 o 3 s sin respuesta) con «este dominio no es de nadie». Usa la última resolución buena (hasta 1 h) y, sin ella, responde **503 con `Retry-After: 120`**; el fallo no se guarda. Antes, a los 60 s de caerse el API, un dominio propio servía la web de TrasterOS con `index, follow`.
- **Hosts que no son de nadie**: 404 neutro (texto, `noindex`), no la web de TrasterOS. `www.trasteros.pro` → 308 a `trasteros.pro`. Un dominio en pausa: 404 neutro.
- **Dominio propio**: solo sirve la web de su negocio. Las rutas de TrasterOS (`/funcionalidades/…`, `/soluciones/…`, `/tenant-site/…`, `/tenant-seo/…`) dan el 404 del negocio. `/share_image` (imagen para redes) la sirve la plataforma también con web externa. El proxy de la web externa exige la cabecera del negocio, responde 502 si su web da 5xx y respeta sus redirecciones.
- En el subdominio, los enlaces, canónicas, `hreflang`, `@id` y el menú usan su host (antes, `/s/<slug>/…`, que redirigía).
- **Un solo salto** desde las direcciones antiguas: `trasteros.pro/s/<slug>/` (con barra final) y `trasteros.pro/s/<slug>/<local>` o `<slug>.trasteros.pro/<local>` cuando la página de su ciudad sustituye a la ficha (D1) van directos a la página final (antes, dos saltos). La barra final la quita ahora el middleware (`skipTrailingSlashRedirect` en `next.config.mjs`, 308 a la misma dirección sin barra y con el protocolo de `X-Forwarded-Proto`, como hacía Next); `resolve-subdomain` añade `replacedFacilities` (local → `trasteros-en-<ciudad>`).
- **Textos legales generados** (aviso legal, condiciones de contratación): «esta web» es la dirección pública real: dominio propio verificado, subdominio listo o, si no, `trasteros.pro/s/<slug>`. Antes, sin dominio propio, siempre `/s/<slug>`. Al cambiar, las condiciones de contratación de esos negocios pasan a una versión nueva (lo normal al cambiar el texto: cada aceptación guarda la suya).

### Indexación, metadatos y sitemaps

- La regla de indexación del negocio (`tenantRobots`) se aplica también a sus landings de promoción; las indexables llevan `max-image-preview:large`. Un negocio suspendido 15 días o más no se indexa aunque tenga «Sí, indexar». Si el API no responde, la página da 5xx en vez de indexar a ciegas.
- **Metadatos en el `<head>` para todos los rastreadores** (`htmlLimitedBots`: Googlebot, GoogleOther, GPTBot, ClaudeBot, Ahrefs, SISTRIX, Screaming Frog…): antes, para los que no eran Googlebot, iban al final del `<body>`.
- **404 de verdad**: una landing de promoción que nunca existió, `/book/<inexistente>` y las direcciones que no existen dan 404 (antes, 307 a la portada: Google lo trata como un 404 encubierto y no deja de pedirlas). Una landing que existió y ya no se sirve (apagada, caducada, sin Web Premium) sigue llevando a la portada. El API distingue `promo_not_found` de `promo_not_available`.
- **Sitemaps de los negocios**: una `<url>` propia para cada versión inglesa, caché de 60 s (antes, una hora para aparecer o desaparecer al cambiar la indexación), `GET /public/landing/sitemap?slug=` pide un solo negocio.
- **robots.txt de trasteros.pro**: ya no lleva `Disallow: /` con la indexación apagada. Ahora todas las páginas de TrasterOS llevan `noindex, nofollow` en ese caso (antes solo la portada) y Google tiene que poder leerlo.
- `Content-Language: en-GB` ya no sale en las páginas en español del blog inglés.

### `lastmod` de trasteros.pro (corrige lo que decía §229)

El sitemap de trasteros.pro **ya no usa la fecha del despliegue** (con varios despliegues por semana, Google deja de fiarse del `lastmod` de un sitio que no refleja cambios reales). Cada página lleva la fecha en que cambió lo que enseña:

- **Funcionalidades y soluciones**: `updatedOn` de cada página en `apps/web/src/lib/marketing/pages.ts`; los índices toman la más reciente de sus páginas.
- **Portada, `/precios`, calculadora y blog**: `PLATFORM_PAGES_UPDATED_ON` (mismo fichero), junto con `content_updated_at` del panel, la fecha de los planes y, en la portada, las tres últimas entradas.
- **Legales**: la fecha de guardado en Páginas legales o, si sigue el texto de serie, `DEFAULT_LEGAL_DOCUMENTS[slug].updatedOn` (`packages/shared/src/legal`; una prueba falla si cambia un texto de serie y no su fecha).
- **Regla para quien cambie textos en el código**: cambiar a mano el `updatedOn` de esa página (o la fecha de `PLATFORM_PAGES_UPDATED_ON`) en el mismo commit. Si no se cambia, la página conserva la fecha anterior.
- El `bootstrap` del API ya no reescribe los planes si no cambian (cada escritura movía la fecha de `/precios`).
- El sitemap se calcula en cada petición (datos del API en caché 60 s); con el API caído y la caché fría da 5xx (Next sirve el último bueno).

### Webs de los negocios: contenido y datos estructurados

- **Un `@id` y una `url` por local** en portada, `/precios`, `/contacto`, ficha, ciudad y zonas (con D1, la página de su ciudad). Los enlaces internos van directos a la página pública del local, sin redirecciones.
- **Nota de estrellas fuera del JSON-LD** mientras no se enseñe en la página (decisión del dueño; otra PR la hará visible). Cinco plantillas ya no pintan 5 estrellas sin valoraciones. Una página no declara opiniones que no pinta y Escaparate no declara preguntas que no pinta.
- **Preapertura** sin horario (ni en el JSON-LD ni en la pregunta ni en `{horario}`).
- **`/precios` y `/contacto` enlazados** desde el pie de las nueve plantillas con dominio propio, y desde el blog (`web:precios`, `web:contacto`).
- **Imagen para redes en todas las páginas**: `https://<web>/share_image` (1200 × 630; la subida recortada o la generada), también en `/l/en`, ficha, ciudad, zona, secciones, blog y landings sin foto. Antes era `/s/<slug>/opengraph-image-…`, con un salto. **Las redes ya cacheadas volverán a pedirla.** La tarjeta de X de las páginas de ciudad y zona ya es la del negocio.
- **Metadatos del negocio**: `application-name`, `author`, `creator` y `publisher` del negocio (antes TrasterOS) y, sin favicon, el icono de su app. Las 404 sin «· TrasterOS».
- Títulos con tope (65) y descripciones de 160; títulos distintos para locales de la misma ciudad (`Valencia Centro`, `Valencia Puerto`); `og:locale` correcto en el blog; listado del blog con `Blog` y `BreadcrumbList` y H1 «Blog de <negocio>»; H1 en la reserva; precio 0 y agotados fuera de las ofertas; «IVA incl.» solo si lo lleva; WhatsApp con prefijo 34.
- **Variables de dato real**: `{Ciudad}` y `{ ciudad }` valen; sin dato se quita la frase entera; aviso en el panel si se escribe una variable que no existe.
- En `/l/en` el titular propio (en español) no se usa: cada plantilla pinta su H1 en inglés.
- El blog del negocio se pide sin caché: despublicar o cambiar la dirección de una entrada se nota al momento.

### trasteros.pro

- **Imagen para redes**: `https://trasteros.pro/opengraph-image` responde (antes 404 en toda la web) y la piden todas las páginas interiores.
- **Blog**: una entrada despublicada da 404 al momento y una renombrada redirige (antes seguía con 200 hasta el siguiente despliegue). Vista previa reprogramada con su fecha; categorías con signos (`+`, `#`, `&`).
- **Textos que dicen lo que hace el producto** (decisión del dueño): emisión de facturas, dominio propio y chat con IA (incluidos en Pro y Administrador, en los demás como complemento), límite de locales de cada plan sacado del catálogo, asteriscos donde algo es complemento. «Te respondemos en menos de 24 horas» se mantiene.
- **Catálogo público de complementos**: `GET /v1/subscription-plans/addons` (activos, sin los internos, con el precio de hoy y si lleva IVA). Lo usan `/precios` y «En qué plan está». `AggregateOffer` con IVA declarado; sin planes no se declara oferta.
- `Organization` y `WebSite` en el grafo de todas las páginas (autor y editor de las entradas).
- **Peso**: las páginas públicas de trasteros.pro ya no cargan el JavaScript del panel (proveedor de textos propio del grupo público; Next juntaba en un mismo fichero el código de los proveedores del panel y de la web pública). Medido en local: `/precios` pasa de 40 ficheros y 403 KB comprimidos de JavaScript a 27 y 266 KB; la portada, de 407 a 271 KB.

### Medición y pagos

- **La vuelta de Redsys y GoCardless va a la web desde la que se paga** (dominio propio verificado, subdominio o la plataforma; el API la comprueba, nunca un origen ajeno). Desde el panel, Redsys vuelve a la ficha de la factura (`/invoices/<id>?redsys=ok|ko`), sin GA4. **El TPV no necesita cambios.**
- La vuelta ya no lleva los `Ds_*` de Redsys en la dirección (se quitan antes de pintar y la limpieza de GA4 los tapa), lleva `c=booking|invoice`, `r` (aleatorio, para no contar dos veces) y `l=en` si el inquilino usa inglés. Título, favicon e idioma del negocio, y `noindex`.
- **`payment_completed` solo cuenta el primer pago de una contratación** (reserva online, trastero nuevo desde el área de clientes o contrato enviado a firmar), no las cuotas ni los cobros del equipo. Lo decide el API (`c=booking`). La página de vuelta no se atribuye a `sis.redsys.es` (`ignore_referrer`). Corrige la nota de §227: el primer pago desde el área de clientes por Redsys sí se mide; las cuotas no.
- **GA4 se para** al retirar el permiso (borra `_ga`) o al entrar al panel desde trasteros.pro, y las páginas con un enlace secreto (firma, reserva con `?hold=`…) se cambian con carga completa (selector de idioma, enlaces del marco), así que el enlace ya no llega a GA4. `/baja-novedades/<token>` y `label=` se limpian.
- **El equipo no cuenta**: cookie `storageos_notrack` en `.trasteros.pro` (la leen los subdominios), `?no_track=1` en los enlaces del panel a la web y GA4 apagado en el navegador del equipo y en las vistas previas.
- Los eventos que esperan al permiso (`payment_completed`, `availability_viewed`) salen si el visitante acepta después en la misma página; la campaña de trasteros.pro se guarda al aceptar.
- `safeEventLabel` ya no descarta etiquetas como «4.00 - 5.00 m²»: solo quita 8 cifras o más seguidas o algo con forma de DNI/NIE.

### SEO Avanzado y SEO local

- **Sin dominio propio**, el proyecto nace sin dominio principal (no se propone `/s/<negocio>/`, que no sale en Google) y se avisa «Tu web no sale en Google sin dominio propio» en SEO Avanzado, Posiciones en Google, páginas de zona y la revisión de SEO de Analítica. Al verificar el dominio propio pasa a principal solo y lo antiguo queda como «redirige».
- **«Probar la API» de SISTRIX** pide marcar «Autorizo gastar hasta N créditos» cada vez y los descuenta del presupuesto semanal; ya no necesita «Continuar por API».
- Los tenants que usan la conexión de SISTRIX de la plataforma no pueden importar CSV de SISTRIX (400 `seo_csv_platform_pool`). El CSV acepta UTF-16, UTF-8 y Windows-1252.
- Informes: los fallidos se reintentan (máx. 4); «Enviármelo ahora», máx. 3 por hora.
- Anotaciones propuestas, quién sube y baja, marca, competidores por ruta, zonas, tandas rotatorias, alerta de visibilidad en IA, cobertura, rastreador bloqueado (401/403/429 = «sin respuesta»), canibalización con pocas impresiones e «IA ampliada» para quien solo tiene SEO Avanzado: los 21 medios del informe de la revisión. Cambiar el título o la descripción SEO de un local no propone anotación.
- **Google Analytics (Marketing y SEO Avanzado)**: guardar en Configuración un ID de medición de GA4 que ya usa otro negocio **ahora se acepta** (antes 400 `ga4_measurement_id_taken`); el bloqueo pasa a la conexión de la propiedad (`ga4_measurement_id_shared`: escribir a soporte).
- **Avisos nuevos** en las notificaciones del negocio: `seo.auto_start` (lo que el arranque automático ha encendido) y `seo.domain_released` (un dominio deja de ser «propio» del proyecto porque ya no es suyo).
- Los 59 menores del informe (CSV de SISTRIX, lotes, zonas, pantallas que decían «sin datos» mientras cargaban, tandas de SISTRIX que se atascaban, alertas, rastreos que se reintentan, asistente y briefs, subdominios de negocios tratados como de fuera de la plataforma, reglas propias de indexación al día…) y la clave de SISTRIX fuera de los registros (`api_key` en la limpieza de los logs).

### Qué comprobar tras desplegar

1. `https://trasteros.pro/opengraph-image` y, en el código fuente de `/precios` y de una entrada del blog, `og:image` con esa dirección. Pasar una página por el depurador de Facebook o el Post Inspector de LinkedIn.
2. `https://trasteros.pro/sitemap.xml`: todas las URL con `lastmod`, ninguna con la fecha del despliegue; repetir la petición pasados unos minutos: mismas fechas. En Search Console, volver a enviar el sitemap.
3. Con la indexación de trasteros.pro apagada (si se vuelve a apagar): `robots.txt` sin `Disallow: /` y cualquier página con `<meta name="robots" content="noindex, nofollow">`.
4. GUÁRDALO (`guardalobox.es`): código fuente de la portada y de `/mislata` (o la página de su ciudad): un solo `@id` para el local, `og:image` en `https://guardalobox.es/share_image` (que responde con una imagen), sin `aggregateRating`, y el pie con «Precios» y «Contacto». `https://guardalobox.es/promo/no-existe` y `https://guardalobox.es/no-existe` dan 404.
5. Un subdominio sin «Hecho» en panel admin → Subdominios: `https://trasteros.pro/s/<slug>` sirve la web (no redirige). `https://trasteros.pro/s/guardalo/` y `https://trasteros.pro/s/guardalo/mislata` van en un solo 308 a `https://guardalobox.es/` y `https://guardalobox.es/trasteros-en-mislata`; `https://trasteros.pro/precios/` hace un 308 a `https://trasteros.pro/precios` (con `https`, no `http`: si saliera `http`, revisar que NPM manda `X-Forwarded-Proto`). Al marcarlo «Hecho» (y con el certificado comodín), redirige y la reserva desde el subdominio funciona (sin errores de CORS en la consola).
6. Pago de prueba con Bizum o tarjeta desde `guardalobox.es`: vuelve a `https://guardalobox.es/pay/redsys/ok?…&c=booking&r=…` sin `Ds_*`; en DebugView, un `payment_completed`; recargar no lo repite. Una cuota pagada desde el área de clientes vuelve sin `payment_completed`.
7. Con «Solo necesarias» o tras retirar el permiso, no llega nada a GA4; desde el panel, «Ver mi web» no cuenta como visita.
8. `/precios` de trasteros.pro: en las herramientas del navegador (Red), no se descarga `app/(app)/layout-*.js`.
9. SEO Avanzado de un negocio sin dominio propio: el aviso y ningún dominio principal `/s/<negocio>/`. En el panel admin → SEO → Integraciones, «Probar la API» pide autorizar los créditos.
10. Marketing → Google Analytics de un negocio: guardar un ID de medición repetido se acepta y la conexión de la propiedad avisa con `ga4_measurement_id_shared`.

### Rollback

Revertir la PR y redesplegar api, worker y web. La columna `platform_website.content_updated_at` puede quedarse (nadie la lee sin el código). Las imágenes para redes vuelven a la dirección anterior.

### Pendiente (no entra en esta PR)

- **404 con el HTML vacío**: cuando una página dinámica llama a `notFound()` (una entrada del blog, un local o una funcionalidad que no existen), Next 15 responde con su «error shell» (`<html id="__next_error__">`, sin `lang` ni `<h1>`; se pinta con JavaScript). El código es 404 y lleva `noindex` y el título correcto, que es lo que usa Google. Probado sin éxito con una frontera `not-found.tsx` dentro del layout público (empeoraba el título). Las direcciones que no casan con ninguna ruta sí salen completas.
- La nota de estrellas visible en la web (y entonces, de vuelta en el JSON-LD) y la «función única de direcciones» (PR aparte).
- La ficha del local se sigue pidiendo con caché de 60 s: borrar un local o cambiar su dirección puede servir la copia anterior un rato (la entrada del blog ya va sin caché).
- El certificado comodín de los subdominios (infraestructura) y `email_verified`/pago sin prueba de pago en GA4 (necesitan medición en el servidor).

## 239. Subdominios comodín (`*.trasteros.pro`)

Hasta ahora cada subdominio `<identificador>.trasteros.pro` necesitaba su Proxy Host y su certificado en Nginx Proxy Manager (§215), uno por negocio, con el límite de Let's Encrypt de 50 certificados por semana. Con un **certificado comodín** (`*.trasteros.pro`, desafío DNS) y **un solo Proxy Host comodín**, todos los subdominios responden a la vez, también los de los negocios que se den de alta mañana.

La infraestructura se hace **a mano** (el código no tiene acceso a la API del proxy ni a la del DNS). El código solo añade un ajuste global en el panel admin, «Subdominios comodín», que dice a la aplicación que ya puede contar con todos los subdominios.

### Qué hace el código

- **Migración** `20270426110000_platform_subdomain_wildcard`: tabla global `platform_subdomain_settings` (un registro, desactivado; REVOKE a la app) con el ajuste y la última prueba. Se aplica sola con el despliegue. Sin variables de entorno nuevas.
- **Panel admin → Dominios propios → «Subdominios de la plataforma» → «Subdominios comodín»**: estado, **Probar** y **Activar/Desactivar** (las dos acciones, solo superadmin; soporte lo ve). Cambiarlo queda en el registro del super admin (`admin.platform.subdomain_wildcard_changed`).
- **Activo**: todo subdominio de un negocio existente cuenta como listo, esté o no marcado «Hecho». En concreto: `resolve-subdomain` responde `ready: true`, así que `trasteros.pro/s/<identificador>…` redirige (308) al subdominio; la vuelta del TPV y de GoCardless, los textos legales («esta web») y cualquier dirección pública del negocio usan el subdominio; la cola «Subdominios pendientes» y el apartado de «Hoy» quedan vacíos. El CORS ya admitía cualquier subdominio de un negocio existente.
- **Desactivado** (por defecto): todo sigue como en §215 (solo cuentan los marcados «Hecho»). La marca «Hecho» de cada negocio no se borra al activar ni al desactivar.
- **Probar**: pide `https://check-<aleatorio>.trasteros.pro/` (un subdominio que no es de nadie), sin seguir redirecciones y con 8 s de límite. Sale bien si responde nuestra web con un certificado válido: su 404 neutral con la cabecera `X-Robots-Tag: noindex`. Un fallo de certificado, un tiempo de espera, una redirección, un 5xx o una página que no es la nuestra (la de bienvenida del proxy, por ejemplo) salen como fallo con el motivo. El resultado queda guardado y se ve en el panel.
- El cambio llega a la aplicación en unos segundos: el API guarda el ajuste 30 s y el middleware del web, cada resolución 60 s.

### Pasos (en este orden)

1. **DNS comodín.** En el proveedor de DNS de `trasteros.pro`, un registro `A` (y `AAAA` si el servidor tiene IPv6) para `*` → la IP del servidor, en el mismo modo que el de `trasteros.pro` (en Cloudflare, «Solo DNS», nube gris, salvo que todo el dominio vaya con el proxy de Cloudflare). §215 dice que ya existe: comprobarlo con `dig +short prueba-123.trasteros.pro` (debe dar la IP del servidor). Los nombres que ya tienen su propio registro (`api`, `www`, `files`…) no cambian: un registro concreto gana al comodín.
2. **Credenciales de la API del DNS** para el desafío DNS de Let's Encrypt.
   - **Cloudflare**: My Profile → API Tokens → Create Token → plantilla «Edit zone DNS», limitado a la zona `trasteros.pro` (permiso Zone → DNS → Edit). Copiar el token (solo se ve una vez).
   - **Otros proveedores**: Nginx Proxy Manager trae los complementos de certbot de muchos (OVH, Hetzner, IONOS, DigitalOcean, Route 53, Gandi, Namecheap…); al elegir el proveedor en el paso 3, el propio formulario muestra el formato de las credenciales que pide. Darle solo permiso sobre los registros DNS de esta zona. Si el proveedor no está en la lista, lo más sencillo es pasar el DNS de `trasteros.pro` a Cloudflare (gratis); emitir el certificado fuera y subirlo como «Custom» funciona, pero entonces no se renueva solo.
3. **Certificado comodín en Nginx Proxy Manager.** SSL Certificates → Add SSL Certificate → Let's Encrypt.
   - Domain Names: `*.trasteros.pro` (se puede añadir también `trasteros.pro`, aunque ya tenga el suyo).
   - Email de contacto, activar **Use a DNS Challenge**, elegir el proveedor (Cloudflare) y pegar las credenciales (`dns_cloudflare_api_token = <token>`). Propagation Seconds: dejar el valor por defecto o subirlo a 60 si el primer intento falla porque el registro aún no se ve.
   - Aceptar las condiciones y guardar. Debe salir el certificado con caducidad a 90 días; NPM lo renueva solo con esas mismas credenciales (no borrarlas del proveedor).
4. **Proxy Host comodín.** Hosts → Proxy Hosts → Add Proxy Host.
   - Domain Names: `*.trasteros.pro`.
   - Scheme `http`, Forward Hostname `web`, Forward Port `3000`, Block Common Exploits activado (igual que los de §215).
   - Pestaña SSL: elegir el certificado comodín del paso 3, Force SSL y HTTP/2.
   - Guardar. Los Proxy Hosts con nombre exacto (`trasteros.pro`, `api.trasteros.pro`, `files.trasteros.pro`, Grafana, los subdominios de negocios creados a mano) siguen ganando al comodín: no hay que tocarlos. Los de negocios creados a mano según §215 pueden quedarse o borrarse más adelante (si se borran, el comodín los cubre).
5. **Desplegar el código** (api y web; la migración se aplica sola).
6. **Probar.** Panel admin → Dominios propios → «Subdominios comodín» → **Probar**. Tiene que decir «Responde la web con certificado válido (404…)». Desde fuera, lo mismo: `curl -sI https://prueba-$RANDOM.trasteros.pro/` → `HTTP/2 404` con `x-robots-tag: noindex, nofollow`, sin error de certificado. Si falla, el motivo dice qué revisar (DNS, certificado o Proxy Host).
7. **Activar.** En la misma tarjeta, **Activar** (pide confirmación; si no hay una prueba correcta en la última hora, la advertencia es más seria). A partir de aquí, la lista de pendientes queda vacía.

### Qué comprobar tras activar

1. Un negocio sin dominio propio y sin «Hecho»: `https://<identificador>.trasteros.pro/` sirve su web con `X-Robots-Tag: noindex, nofollow`, y `https://trasteros.pro/s/<identificador>/precios` hace un 308 a `https://<identificador>.trasteros.pro/precios`.
2. Un negocio nuevo, dado de alta después de activar: lo mismo, sin hacer nada en el proxy.
3. Un negocio con dominio propio verificado: su subdominio hace un 308 a su dominio (como antes).
4. Desde el subdominio, empezar una reserva y mandar el formulario de contacto: sin errores de CORS en la consola. Un pago de prueba vuelve al subdominio.
5. Aviso legal de un negocio sin dominio propio: «esta web» es `https://<identificador>.trasteros.pro`.
6. Panel admin → «Hoy»: sin «Subdominios por crear en el proxy».

### Volver atrás

- **Desactivar** en la misma tarjeta devuelve el comportamiento de §215 en menos de un minuto. **No desactivar después de quitar el Proxy Host comodín** (ni quitarlo con el ajuste activo): los navegadores guardan los 308 de `trasteros.pro/s/<identificador>` al subdominio, y quien ya pasó por ellos seguiría yendo al subdominio. Por eso, si hay que retirar la infraestructura, primero se desactiva, y el Proxy Host y el certificado comodín se dejan funcionando un tiempo (no molestan).
- Código: revertir la PR. La tabla `platform_subdomain_settings` queda sin uso; no hace falta migración inversa.

### Límites

- El certificado comodín cubre un solo nivel: `garcia.trasteros.pro` sí, `a.garcia.trasteros.pro` no (la aplicación tampoco sirve varios niveles).
- Let's Encrypt: un solo certificado para todos los subdominios, así que desaparece el límite semanal de §215.

## 240. Funcionalidades de la segunda revisión del SEO (2026-12-02)

Una sola PR con cinco funcionalidades sobre los arreglos de §238, más la prueba de SEO en la CI. La §239 (subdominios comodín) es parte de esta misma PR.

### Qué trae

1. **Prueba de SEO en la CI** (`apps/web/e2e/15-seo.spec.ts`, en el job «Smoke E2E»): ver abajo.
2. **Subdominios comodín**: ajuste global del panel admin (§239).
3. **Función única de direcciones** de la web del negocio (`tenantWebAddress` en `packages/shared/src/web/tenant-web-address.ts`): enlaces del marco y de las nueve plantillas, reserva, canónicas, `hreflang`, JSON-LD, `og:url`, migas, sitemap del dominio, legales, correos y vuelta de los pagos salen de ella, con la prioridad dominio propio > subdominio listo (también con el comodín) > `/s/<slug>`. Los datos públicos (`PublicLandingDto`, ficha, blog, legales, marca, disponibilidad de la reserva) llevan `subdomainReady`. Ningún enlace interno ni dato para Google apunta a una dirección que redirige.
4. **Nota de valoraciones visible** en la portada y la ficha de las nueve plantillas: media y número de valoraciones con estrellas y permiso de publicación (mínimo 5), y «Ver las reseñas en Google» si el negocio tiene el enlace. Sigue el interruptor de la sección de opiniones (Configuración → Web): si el negocio con Web Premium la oculta, no sale la nota ni el `aggregateRating`; sin Web Premium (no hay interruptor) se ve. Cabe y Trstrom ya no pintan cinco estrellas fijas.
5. **Pago medido en el servidor (GA4 Measurement Protocol)**: el primer pago de una contratación hecha desde la web con «Aceptar todas» llega a GA4 como `payment_completed` desde el servidor, por cualquier vía (tarjeta, Bizum, Redsys, Stripe, GoCardless, transferencia o efectivo registrado), una sola vez; y en trasteros.pro, `sign_up` y `email_verified`.
6. **SEO Avanzado conectado con las webs**: lo intencionado del rastreo va aparte, comprobación tras cada despliegue, actuaciones propuestas desde los cambios de la web y carga inicial del plan de SEO de las webs.

### Migraciones (se aplican solas)

- `20270426100000_seo_deploy_checks`: `seo_crawl_issues.intended`, `seo_deploy_versions` (global, REVOKE) y `seo_deploy_checks` (RLS).
- `20270426110000_platform_subdomain_wildcard`: `platform_subdomain_settings` (global, REVOKE; desactivado).
- `20270426130000_ga4_measurement_protocol`: `tenants.ga4_api_secret_encrypted`, `tenants.signup_ga4_client_id/signup_ga4_session_id`, `contracts.ga4_client_id/ga4_session_id`, `platform_website.ga4_api_secret_encrypted` y `ga4_measurement_events` (global, REVOKE).

### Variables

- `GA4_MP_MODE` (opcional, `stub|live`): en producción no se pone (llama a Google). Con `NODE_ENV=test` o `stub`, no sale nada a la red.
- `APP_VERSION`: la pone la imagen del worker al compilarse (`images.yml` pasa `${{ github.sha }}` como argumento de build y el `Dockerfile` del worker la deja en `ENV`). **No se pone en Portainer.** Sin ella (desarrollo) no hay comprobación tras el despliegue.

### Pasos

1. Fusionar la PR: `images.yml` compila api, worker (con `APP_VERSION`) y web. Redesplegar los tres juntos (el listener del pago está en el API y en el worker; los reintentos y la comprobación tras el despliegue, en el worker).
2. **Subdominios comodín**: nada cambia hasta seguir §239 (infraestructura → Probar → Activar).
3. **GA4 de trasteros.pro**: en GA4 → Administrador → Flujos de datos → la web → **Secretos de la API de Measurement Protocol → Crear**; pegar el valor en panel admin → Web de TrasterOS → SEO → «Clave de la API de Measurement Protocol». Marcar `sign_up` como evento clave (y `email_verified` si se quiere seguir). Con la clave puesta, el navegador deja de mandar esos dos eventos (no se cuentan dos veces). La activación manual del correo desde el panel admin no cuenta como `email_verified`.
4. **GA4 de cada negocio con Web Premium**: lo mismo en su propiedad, y la clave en Configuración → Marca y SEO → «Pago medido desde el servidor» (cifrada, no se vuelve a ver). Marcar `payment_completed` como evento clave (ya lo era si se medía desde el navegador). Con la clave, la vuelta de Redsys y el pago de la firma dejan de mandar `payment_completed` desde el navegador.
   - `transaction_id` es una huella (HMAC) de la contratación, no su id; estable, así que GA4 la deduplica.
   - Un primer pago de 0 € (cupón) cuenta, con `payment_method: none`. Las devoluciones no se restan. El trastero adicional contratado desde el área de clientes no se mide desde el servidor (el área de clientes no carga GA4).
   - La política de cookies del negocio lo explica sola cuando la clave está activa (identificador de GA4 guardado 90 días, sin datos personales ni importes). La de trasteros.pro está en `/admin/legal`: añadir al apartado de Google Analytics «Si aceptas las cookies de analítica, guardamos el identificador que Google Analytics asigna a tu navegador para comunicarle desde nuestro servidor, cuando se confirma, el alta y la verificación del correo. No se envían tu nombre, email, teléfono ni importes. Ese identificador se borra a los 90 días.»
5. **SEO Avanzado**: en el proyecto de trasteros.pro (panel admin) y en el de GUÁRDALO (`guardalo`), pulsar «Apuntar las N del plan de SEO de las webs» para medir el antes y el después de las PR #1037–#1067 (se ofrecen como propuestas; la fecha es la de la fusión, el despliegue manual puede ser posterior).

### Prueba de SEO en la CI

`apps/web/e2e/15-seo.spec.ts` corre con los demás smoke tests (el último) contra el build de producción del job, sin abrir el navegador: peticiones HTTP al servidor web con la cabecera `Host` de cada web, como Googlebot. El job pasa ahora `NEXT_PUBLIC_SITE_URL=http://localhost:3000` (como en producción: la plataforma conoce su origen y lo distingue de los dominios propios).

Crea un negocio con Web Premium, dos locales, una entrada del blog y dominio propio verificado (activado con `force`), y comprueba en él y en trasteros.pro:

- páginas clave (portada, `/precios`, `/contacto`, inglés, entrada del blog, fichas; en trasteros.pro portada, `/precios`, `/funcionalidades`, `/blog`): 200 sin redirección, un `<title>` y una descripción, indexable, un solo `<h1>`, JSON-LD válido sin `@id` repetidos (uno por local), canónica absoluta que responde 200, se apunta a sí misma y es indexable, `og:url` igual a la canónica, `hreflang` con retorno y `og:image` que responde con una imagen;
- `robots.txt` con su `Sitemap:` y `sitemap.xml` válido, sin rutas privadas, con `lastmod` válido, no futuro y estable entre dos peticiones, y cada URL (en trasteros.pro, las suyas y cinco de negocios) 200 e indexable;
- rastreo corto (dos niveles) sin enlaces internos rotos ni que redirijan;
- 404 de verdad con `noindex`;
- `/s/<negocio>` con dominio propio, un solo 308 a su dominio;
- una entrada del blog de la plataforma despublicada da 404 al momento y sale del sitemap.

Tarda unos segundos (2,5 s en local con el build de producción; las 6 pruebas y la preparación de datos). Si falla, el mensaje dice qué URL y qué regla.

### Qué comprobar tras desplegar

1. Una web de negocio sin dominio propio con el comodín apagado: los enlaces y la canónica son `/s/<slug>/…`; con «Hecho» o el comodín activo, el subdominio. Con dominio propio, todo en `https://<dominio>`. En ninguna, enlaces internos que redirijan (mirar el pie y la reserva).
2. GUÁRDALO: con 5 valoraciones o más con estrellas y la sección de opiniones encendida, la nota en la portada y en `/mislata` (o su ciudad) y `aggregateRating` en el código fuente; apagando la sección, desaparecen las dos.
3. Una reserva de prueba desde una web con la clave puesta y «Aceptar todas», pagada por transferencia registrada en el panel: en GA4 → Informes → Tiempo real, un `payment_completed` atribuido a la visita a los pocos minutos (DebugView no muestra los eventos del servidor). En la base, `ga4_measurement_events` sin filas `failed` (un fallo se reintenta 5 veces, de 5 a 80 minutos).
4. Panel admin → SEO → proyecto de trasteros.pro → Rastreo: a los 2 minutos del despliegue, una comprobación con la versión nueva; sin alerta `deploy_check` si nada empeoró. La vista «A propósito» lista lo intencionado (reserva, legales, otro idioma con canónica española…).

### Rollback

Revertir la PR y redesplegar api, worker y web. Las tablas nuevas pueden quedarse (nadie las lee sin el código); las claves de Measurement Protocol guardadas no se usan.

## 241. Editor del blog de los negocios: formato, imágenes, vídeo, preguntas, índice y recuadros

Mejoras del editor de las entradas del blog de cada negocio (Configuración → Web pública → Blog) y de cómo se ven en su web. **Dos migraciones** (se aplican solas al arrancar el API), **sin variables nuevas** y nada que tocar en Portainer. Hay que redesplegar **api y web juntos** (la web lee `showToc`, `readingMinutes`, `blogSettings` y `coupons`; con un API anterior, el índice sale siempre, el listado no enseña los minutos, no sale la llamada a la acción final ni los cupones).

- **Migración `20270428100000_blog_settings`**: `tenants.blog_settings` (JSONB, null = los de por defecto): la llamada a la acción del final de todas las entradas y la barra fija del móvil. Con el valor por defecto, **la llamada a la acción final sale ya en todos los negocios con blog** («¿Necesitas un trastero?» → reserva) y **la barra fija del móvil viene apagada** (cambia el aspecto de la web; cada negocio la activa). Las dos se cambian en Configuración → Web pública → Blog.
- **Migración `20270427100000_blog_show_toc`**: `blog_posts.show_toc` (BOOLEAN, por defecto `true`). Las entradas que ya existen enseñan el índice si tienen 3 subtítulos de nivel 2 o más.
- **CSP**: `frame-src` admite `https://www.youtube-nocookie.com` (los vídeos de las entradas se insertan sin cookies hasta que se reproducen; Vimeo con `dnt=1`).
- **Bloques nuevos en el texto** (en líneas propias; mal escritos se quedan como texto):
  - `[[video: <enlace de YouTube o Vimeo>]]`;
  - `[[preguntas]]` … `[[/preguntas]]`: cada pregunta en su línea empezando por `? ` y la respuesta debajo (hasta 20). Salen como desplegables y en un `FAQPage` en los datos estructurados de la entrada, con exactamente las preguntas que se ven;
  - `[[destacado: consejo|aviso|oferta]]` … `[[/destacado]]`: recuadro verde, ámbar o del color de la marca.
- **Índice «En este artículo»** al principio de las entradas con 3 subtítulos `##` o más (plegado en el móvil). Los subtítulos ganan un `id` estable (el texto sin acentos y con guiones). Se quita por entrada con la casilla «Mostrar índice».
- **Minutos de lectura** junto a la fecha, en la entrada y en el listado del blog (solo cuenta el texto, no la sintaxis de los bloques ni los widgets).
- **Editor**: barra de formato (negrita, cursiva, subtítulos, listas, cita; ⌘B y ⌘I), arrastrar o pegar imágenes (se suben y piden la descripción), y copia de lo escrito en el navegador que se ofrece recuperar al volver a abrir la entrada; salir de la página con cambios sin guardar avisa.
- El borrador con IA propone recuadros destacados, preguntas frecuentes y una tarjeta de llamada a la acción.
- **Llamadas a la acción** (menú «Llamada a la acción» del editor), en líneas propias:
  - `[[tarjeta: Título | Frase | Botón | destino | precio]]`: destino `web:…` o https; precio `no`, `todos` o el slug de un local («desde X €/mes» con IVA, el trastero disponible más barato);
  - `[[reservar: Botón | <id del tamaño> | <local|todos>]]`: reserva con local y tamaño elegidos; agotado, «Avísame cuando haya» (lista de espera);
  - `[[cupon: CODIGO]]`: con «Copiar» y «Reservar con este cupón»; solo sale si el cupón está activo, en fecha y con usos (la entrada pública trae `coupons` con código y resumen);
  - `[[contactar]]` / `[[contactar: <local>]]`: WhatsApp (si el negocio tiene el botón de WhatsApp) y llamar (teléfono del local);
  - `[[formulario]]` / `[[formulario: Título]]`: nombre y teléfono o email → `POST /public/landing/:slug/blog/:postSlug/lead` (5 por minuto), contacto con origen `blog`, campaña `blog-<entrada>` y aviso al equipo como los de la web.
- **Medición**: cada clic en una llamada a la acción manda `blog_cta_click` a GA4 (`post_slug`, `cta_type`, `destination`; solo con consentimiento) y un evento propio `cta_click` (no cuenta como visita ni como clic de contacto). Si la visita no traía origen, la entrada pasa a serlo (`blog` / `cta` / `blog-<entrada>`); un origen anterior (Google, un anuncio…) no se pisa. Si conviene, marcar `blog_cta_click` como evento clave en GA4.
- **Lo que trae cada entrada** en el listado del blog (30 o 90 días): visitas, clics en botones, contactos y reservas (por la campaña `blog-<entrada>` o porque entraron a la web por ella).

**Comprobar tras desplegar**: una entrada con un vídeo de YouTube se ve (si sale en blanco, la CSP del proxy no deja pasar `youtube-nocookie.com`) y la prueba de resultados enriquecidos de Google lee el `FAQPage` de una entrada con preguntas.

## 242. Blog de trasteros.pro con el editor y las llamadas a la acción del blog de los negocios

El blog de la web de TrasterOS (panel admin → Blog de TrasterOS) gana lo que el §241 dio al de los negocios, con el mismo código: barra de formato, imágenes en el texto (botón, arrastrar o pegar, con descripción obligatoria y pie), vídeo de YouTube o Vimeo sin cookies, preguntas frecuentes (con `FAQPage`), índice «En este artículo», recuadro destacado (consejo, aviso u oferta en el azul de TrasterOS), minutos de lectura sin la sintaxis de los bloques y copia del borrador en el navegador. **Una migración** (se aplica sola), **sin variables nuevas**. Redesplegar **api y web juntos**.

- **Migración `20270429100000_platform_blog_editor`**: `platform_blog_posts.show_toc` (por defecto `true`: las entradas con 3 subtítulos `##` o más enseñan el índice), `platform_website.blog_settings` (null = los de por defecto) y la tabla global `platform_blog_cta_clicks` (con `REVOKE`).
- **Por defecto, al final de cada entrada sale la tarjeta «Prueba TrasterOS 30 días gratis» → `/register`** (sustituye al recuadro fijo que había) y **la barra fija del móvil queda apagada** (antes las entradas llevaban siempre la de «Probar gratis / Pedir demo»). Se cambian en Blog de TrasterOS → «Llamada a la acción de las entradas» (solo superadmin).
- **Bloques del SaaS** (menús «Llamada a la acción» y «Widget» del editor), en líneas propias:
  - `[[tarjeta: Título | Frase | Botón | destino | precio]]`: destino una ruta de trasteros.pro (`/register`, `/precios`, `/#demo`, `/#contacto`, `/calculadora-rentabilidad-trasteros`, `/funcionalidades/…`, `/soluciones/…`, `/blog/…`) o https; precio `no`, `todos` (el plan más barato) o el slug de un plan («Desde X € al mes», con o sin IVA como en `/precios`);
  - `[[alta: Botón | plan]]`: al registro con el plan elegido (`/register?plan=basic|starter|pro|administrador`; `todos`, sin plan);
  - `[[cupon: CODIGO]]`: solo sale si el cupón de la plataforma está activo, en fecha y con usos; «Copiar» y «Probar gratis» (el registro no admite cupones: se aplica al contratar en Configuración → Suscripción);
  - `[[formulario]]` / `[[formulario: Título]]`: nombre, email, teléfono, empresa y trasteros, privacidad y ofertas → Leads con origen «Blog de TrasterOS» y campaña `blog-<entrada>` (mismo envío y límite que el contacto; el aviso va al email del formulario de contacto si lo hay);
  - `[[planes]]` (las tarjetas de `/precios`, sin la lista de funciones) y `[[calculadora]]` (la de rentabilidad).
- **Medición**: cada clic manda `blog_cta_click` al GA4 de trasteros.pro (`post_slug`, `cta_type`, `destination`; solo con «Aceptar todas») y suma uno al recuento propio de la entrada (sin datos personales; no se cuenta con «Solo necesarias» ni en el navegador del equipo). Si la visita no traía origen, la entrada pasa a serlo (`blog` / `cta` / `blog-<entrada>`), así el alta o el formulario que salgan de aquí se le atribuyen; un origen anterior no se pisa. **Si se quiere, marcar `blog_cta_click` como evento clave en GA4.**
- **Lo que trae cada entrada** en el listado (30 o 90 días): clics, formularios y altas (por la campaña `blog-<entrada>` o porque la primera página que vieron fue la entrada). Las visitas no salen: trasteros.pro no tiene medición propia de páginas (están en GA4).
- El blog de los negocios no cambia: la sintaxis es la misma, pero cada blog solo lee sus bloques (en trasteros.pro no hay `reservar`, `contactar`, `tamanos` ni `locales`; en un negocio, `[[alta]]` y `[[planes]]` se quedan como texto).

**Comprobar tras desplegar**: una entrada de trasteros.pro con un vídeo, una tarjeta con precio «desde» y `[[planes]]` se ve bien en el móvil; la tarjeta del final sale en las entradas existentes; y la prueba de resultados enriquecidos lee el `FAQPage` de una entrada con preguntas.

## 243. Cobros del panel admin: arreglos de Cobros pendientes, Calendario, Facturas emitidas y Recordatorios de impago

Revisión de las cuatro pantallas de **Cobros** del panel del super admin (lo que el SaaS cobra a los tenants). **Cuatro migraciones** (se aplican solas), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (la suspensión de extras y la reparación de facturas corren en tareas programadas).

### Migraciones

- **`20270430100000_subscription_billing_cycle`**: el ciclo de la suscripción se **guarda** (`tenant_subscriptions.billing_cycle`, `monthly|yearly`) en vez de deducirse de la duración del periodo (a los seis pagos mensuales a mano el tenant pasaba a «anual»: deuda, próximo cargo y MRR multiplicados; con Basic, a 0 €). Relleno: Stripe por la duración del periodo que fija Stripe (sin los días de crédito); pago a mano por el último pago que alargó el periodo (más de 200 días y su importe más cerca del precio anual que de doce cuotas, con el IVA de la plataforma); el resto, mensual (SEPA y Redsys siempre mensual). Fuera de Stripe, `current_period_start` pasa a ser el inicio del último pago. Además: `cancelled_debt_amount/periods/since` (la deuda de una baja por impago) y el cupón aplicado en `platform_redsys_orders` y `platform_sepa_remittance_items`.
- **`20270430110000_platform_invoices_review`**: `tenant_subscription_payments.invoicing_error/invoicing_failed_at` (cobro sin factura y por qué), `platform_invoices.credit_pending_amount/credit_pending_reason/credit_error/credit_failed_at` (abono pendiente) y `last_sent_at` (enfriamiento de «Reenviar»).
- **`20270430120000_addon_payment_description`**: solo datos. Los pagos de un extra cobrado aparte pasan de «Add-on: X» a «Extra: X» (el código reconoce los dos; las facturas emitidas no se tocan).
- **`20270430130000_dunning_escalation`**: deja **un solo** registro de configuración del escalado (había varios por una carrera al crearlo: cada lectura cogía uno, activado en uno y apagado en otro) con un índice único; `platform_dunning_settings.enabled_at` (relleno con la fecha del último cambio si estaba activado); y separa un día los umbrales guardados iguales (pasos estrictamente crecientes).

### Qué cambia

- **Una sola definición de la deuda y del ciclo** (`computeSubscriptionDue`, `subscription-due.loader.ts`): Cobros pendientes, estado de cuenta, «Hoy», «En riesgo», lista de Tenants, Calendario, previsión de Finanzas, correo del escalado, Redsys y remesa SEPA dan la misma cifra. Cupón vigente también en la remesa SEPA y en Redsys.
- **Extras**: los contratados en la prueba no se cobran ni cuentan como deuda hasta que el tenant pague el plan (empiezan con su primer pago); la suspensión automática avisa al tenant y al super admin y se salta pruebas, solo lectura y bajas. Cada cobro de un extra lleva **su mes** (no el periodo del plan) y «Cobrar» manda la fecha que veía la pantalla: un doble clic ya no cobra el mes siguiente (409 `addon_already_charged`).
- **Bajas con deuda**: un moroso que se da de baja (pedida, programada o desde el panel) queda como baja por impago con la deuda anotada; sale en «Bajas con deuda» de Cobros pendientes y en su ficha, y el escalado ya no le escribe.
- **Pago a mano**: elige el ciclo, «Pasar a pago a mano y dar por pagada la cuota» para un cliente de Stripe con la cuota impagada, rechaza fechas futuras (400 `paid_at_in_future`), avisa de un doble pago y dice que el importe es **con IVA** (con la base y el IVA de lo escrito).
- **Facturas emitidas**: el PDF se sube con el cliente de ficheros común (antes fallaba la subida y **ninguna factura de numeración propia tenía PDF**); el concepto legal no es la nota del pago; una factura sustituida cuenta en su fecha y la sustitutiva solo la diferencia (Finanzas, IVA trimestral, informe mensual y exportación con la misma regla); los cobros sin factura y los abonos que fallan quedan «Para revisar» con su motivo y se reintentan; «Corregir datos» en las del negocio propio; un cobro devuelto antes de facturarse se emite con su abono; la cuota cobrada a mano, por SEPA o con la tarjeta sale desglosada (plan, trasteros de más y extras) cuando cuadra al céntimo.
- **Calendario y previsión**: una sola proyección con estados (previsto, cobrándose, vencido, aviso de baja, pasado), cuotas repetidas hasta el horizonte, cupón, sin bajas, adeudos en remesa en su fecha de cargo, pruebas que ya domiciliaron; «Vencido» = total de Cobros pendientes y «Cobrado 7 días» de «Hoy» = «Cobrado» del calendario (lo cobrado en el periodo menos lo devuelto en él).
- **Recordatorios de impago**: calendario común (`platform-dunning-schedule.ts`): **un paso por día** y separación mínima entre pasos, contando desde que se activó el escalado, desde la devolución del adeudo SEPA o desde una reactivación; en **hora de Madrid** (tarea a las 08:00 con `timeZone`); «Ejecutar ahora» hace lo mismo que la tarea. **SEPA (decisión del dueño)**: con el mandato firmado y la remesa del periodo sin presentar o presentada sin confirmar no es impago (ni se reclama ni se suspende, tampoco por solo lectura ni fin de prueba); solo cuenta cuando el adeudo se devuelve o no hay mandato. Redsys con reintentos por delante tampoco se reclama. El aviso de suspensión solo a los **suspendidos por impago**. «Enviar recordatorio» con enfriamiento de 24 h (409 `reminder_recently_sent`), solo a tenants que operan y que deben de verdad; un recordatorio que no llega a nadie no avanza el escalado y avisa al super admin. El correo dice cómo pagar de verdad (tarjeta solo si el TPV está activo; IBAN del acreedor SEPA para transferencia).
- **Contracargo perdido en Stripe**: la cuota queda en impago hasta un cobro posterior (el siguiente aviso de Stripe ya no la devuelve a activa).
- **Cupón de importe fijo con precios «+IVA» en Stripe**: el cupón de Stripe se crea con el importe sin IVA para que el descuento final sea el mismo que a mano. Los cupones de Stripe ya creados no cambian; si se cambia «Precios con IVA incluido / +IVA», volver a guardar los cupones de importe fijo para que se rehagan en Stripe.

### Tareas programadas

- **`platform-invoices.repair`** (minuto 25 de cada hora, en el API, reservada por hora en `cron_runs`): genera 20 PDF que falten por pasada, reintenta los cobros sin factura y los abonos pendientes. También el botón **«Generar los PDF que faltan»** (50 por pulsación) en Facturas emitidas → Para revisar.
- **Escalado de impago** a las 08:00 de Madrid (antes en UTC).
- **Cobro automático de Redsys**: sigue a las 06:00 en la **hora local del proceso** (`@Cron('0 6 * * *')` sin `timeZone`); el calendario y Cobros pendientes pintan el siguiente intento con esa misma hora (`AUTO_CHARGE_CRON_HOUR`). Si algún día se le pone `timeZone`, cambiar también `nextAutoChargeRun`.

### Comprobar tras desplegar

1. **Suscripciones marcadas anuales que no son de Stripe** (el relleno sale del último pago): revisar en Tenants las de `billing_cycle = 'yearly'` con pago a mano y corregir las dudosas con el selector «Ciclo de la cuota» del diálogo de pago.
2. **PDF**: tras la primera pasada de la tarea (o con el botón), «Para revisar» ya no dice «N facturas sin PDF». Abrir el PDF de una factura sin negocio propio y de una con él.
3. **Finanzas / IVA**: si había sustituciones, el facturado y el IVA del trimestre pueden cambiar (ahora la sustituida cuenta en su fecha y la sustitutiva suma cero). Avisar a la asesoría si ya recibió algún trimestre con sustituciones.
4. **Escalado**: si estaba activado, `enabled_at` queda en la fecha del último cambio de la configuración y los impagos cuentan desde ahí. Las suscripciones SEPA `past_due` con el mandato firmado esperando remesa vuelven solas a `active` en la tarea diaria. Ejecutar ahora dos veces seguidas no da pasos de golpe ni correos repetidos.
5. Las cifras de Cobros pendientes, el estado de cuenta, «Hoy», «En riesgo», el Calendario y Finanzas coinciden para un tenant con deuda.
6. Probar una vez una factura de Stripe con cupón en modo de pruebas y mirar que sus líneas cuadran (no se ha podido probar contra Stripe real).

## 244. Cobros del panel admin: pago por cuotas, fila por tenant, promesa de pago, escalado con vista previa y aviso de renovación

Mejoras de las pantallas de **Cobros** del panel del super admin, sobre los arreglos del §243. **Tres migraciones** (se aplican solas), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (comparten el cliente Prisma; las dos tareas diarias nuevas o cambiadas corren en el API).

### Migraciones

- **`20270501100000_cobros_renewal_notices`**: `platform_renewal_notice_settings` (un registro, índice único `((true))`; `enabled` **apagado** por defecto, `days_before` 7, entre 1 y 30) y `platform_renewal_notices` (un aviso por tenant y periodo: único `(tenant_id, period_end)`, importe, destinatarios, entregados y el problema si no llegó). Las dos globales con `REVOKE` a `storageos_app`.
- **`20270501110000_payment_promises`**: `platform_payment_promises` (global con `REVOKE`): `until` (último día sin reclamar, día de Madrid), motivo, autor, `ended_at`/`ended_reason` (`paid` | `expired` | `removed` | `replaced`). **Una vigente por tenant** (índice único parcial `WHERE ended_at IS NULL`).
- **`20270501110100_dunning_history_templates`**: `platform_dunning_events.amount` y `recipients` (lo que se reclamaba y a quién, para el historial; los avisos antiguos quedan sin esos datos) con índice por `sent_at`, y `platform_dunning_settings.templates` (JSONB, textos propios del escalado; null = los de siempre).

### Qué cambia

- **«Registrar pago» por cuotas** (Cobros pendientes y ficha del tenant): con cuotas vencidas, el diálogo lista cada cuota del plan y cada mes de cada extra con casillas (se pagan por orden); el importe sale de lo marcado y se puede cambiar (si es menos, la diferencia queda como **descuento**, con aviso en el diálogo); «Saldar la cuota fallida de Stripe» es una casilla expresa (pasa el tenant a pago a mano); fecha con tope en hoy. La cuota y cada extra generan **su pago y su factura** (decisión del dueño: dos facturas si se paga cuota y extra a la vez). «Otro pago» abre el registro libre de siempre. La aprobación del rol soporte (`manual_payment`) sigue con el registro libre.
- **Cobros pendientes por tenant**: una fila por tenant (cuota y extras dentro, desplegable) con contacto del propietario (email, teléfono con `tel:` y WhatsApp), último recordatorio y paso del escalado, marcas (baja pedida, sin mandato, cobro en curso, promesa de pago hasta…), tramos de antigüedad (0-30, 31-60, 61-90, +90; los suspendidos aparte del total), filtros y CSV con una línea por cuota o extra.
- **Promesa de pago** («no reclamar hasta el día X», con motivo; como mucho **60 días**): desde Cobros pendientes y desde la ficha del tenant (Estado de cuenta). Solo con algo vencido. Mientras dure: el escalado no da pasos (sigue al acabar, un paso por día), «Enviar recordatorio» está **bloqueado** (409 `payment_promise_active`), no salen los avisos de suspensión ni la suspensión de los 30 días en solo lectura ni la suspensión automática de extras, y la devolución de un adeudo SEPA solo avisa de la devolución. El **banner de «pago pendiente» del tenant sigue** y añade «Te hemos dado de plazo hasta el …». Se cierra sola en la tarea diaria al pagar (`paid`) o al darse de baja (`removed`); si vence sin pago, aviso al super admin `platform_dunning.promise_expired` (también al móvil) y el escalado sigue.
- **Recordatorios de impago**: «Qué pasaría hoy» (vista previa: quién recibiría el primer o el segundo recordatorio, quién se suspendería, quién tiene promesa; misma lógica que la tarea, sin enviar nada; con el escalado apagado, lo que pasaría al activarlo), «Historial de envíos» (paso, tenant, importe, direcciones y si llegó, cruzado con «Correos enviados»; filtrable y por páginas) y «Textos de los correos» por paso (asunto y cuerpo con `{empresa}`, `{importe}`, `{cuotas}`, `{fecha_suspension}`, `{como_pagar}`, `{enlace}`; vista previa con la marca y «Restaurar»; sin texto propio, el de siempre). El recordatorio a una cuenta ya suspendida y el aviso de devolución SEPA siguen con su texto fijo.
- **Datos fiscales antes de pagar**: al contratar por Stripe Checkout, pagar con tarjeta/Bizum (Redsys) desde Suscripción o firmar la orden SEPA, el tenant tiene que tener razón social, NIF válido y domicilio (400 `billing_details_required`). En **cualquier pago** que le falten, no solo el primero. En Suscripción se le piden en el mismo paso («Antes de pagar») y sigue con el pago al guardarlos.
- **«Pedir datos»** en Facturas emitidas → Para revisar → Cobros sin factura (solo si le falta algo): correo a los propietarios y al email de facturación con enlace a sus datos de facturación; una vez cada 3 días por tenant (409 `fiscal_data_recently_requested`).
- **Aviso de renovación** a quien paga a mano (de pago, activo, no exento ni en prueba, sin baja pedida; no SEPA, Redsys ni Stripe): N días antes de que venza lo pagado, un correo con el importe (con cupón e IVA, más los extras que vencen antes) y cómo pagar (el mismo texto del escalado), **una vez por periodo**, con registro en «Correos enviados» (tipo nuevo `renewal_notice`, remitente de facturación, `{tipo}` «Renovación»).

- **Anonimizar un tenant** (RGPD) borra también sus promesas de pago (el motivo es texto libre) y sus avisos de renovación (guardan direcciones).

### Tareas programadas

- **`platform-renewal-notices.daily`** a las 09:00 de Madrid (en el API, reservada por día en `cron_runs`). No envía nada mientras el aviso esté apagado.
- El **escalado** (08:00 de Madrid) cierra antes las promesas pagadas o vencidas y respeta las vigentes.

### Activar el aviso de renovación

Sale **apagado**. Se activa en **Cobros → Recordatorios de impago → «Aviso de renovación (pago a mano)»** (superadmin, con confirmación), donde se eligen los días de antelación (7 por defecto). «Enviar ahora» lo lanza en el momento (también apagado: acción expresa) y la tarjeta enseña los últimos avisos y si llegaron.

### Comprobar tras desplegar

1. Cobros pendientes: una fila por tenant, los tramos suman el pendiente sin los suspendidos, el CSV se descarga.
2. Registrar un pago por cuotas a un tenant de prueba con pago a mano (una cuota y un mes de un extra): salen dos pagos y dos facturas, y la deuda baja lo marcado.
3. Poner una promesa de pago a un tenant con deuda: sale la marca en la fila, «Qué pasaría hoy» lo pone en «Con promesa» y su panel enseña el banner con el plazo. Quitarla.
4. «Qué pasaría hoy» antes de la primera tarea del día y, al día siguiente, el «Historial de envíos» con lo que hizo la tarea.
5. Decidir si se activa el aviso de renovación; si se activa, mirar en «Correos enviados» el primero.
6. Un tenant sin NIF o sin domicilio que intente pagar desde Suscripción ve «Antes de pagar».

## 245. Cuenta SEPA, Remesas SEPA y TPV Redsys del panel admin: arreglos

Arreglos de la revisión de las tres pantallas (domiciliación de la cuota de los tenants a la cuenta de la plataforma y TPV Redsys de la plataforma), con lo transversal que salió en ella: firmas dibujadas, Sentry, impersonación, navegadores de PDF y tenants dados de baja. **Tres migraciones** (se aplican solas), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (comparten el cliente Prisma y los tipos de aviso push; la web manda firmas más pequeñas).

### Migraciones

- **`20270502100000_platform_sepa_review`**: el índice de «un adeudo vivo por periodo» de `platform_sepa_remittance_items` pasa a contar solo los `pending` (una devolución fuera de orden ya no deja al tenant fuera); `periods`, `coupon_periods`, `installments` (jsonb: cada cuota del adeudo), `removed_reason` y `from_read_only` en los adeudos; `platform_sepa_mandates` con `signer_email`, `cancelled_at`, `cancelled_by` e índice único parcial **un mandato activo por tenant** (la migración cancela los duplicados y deja el más reciente); `platform_sepa_settings` con `singleton` (CHECK e índice único; se depuran duplicados) y `creditor_changed_at`; `platform_sepa_remittances.file_changed_at`; `tenant_subscriptions.sepa_excluded_at` / `sepa_excluded_reason`.
- **`20270502110000_platform_redsys_fixes`**: en `platform_redsys_orders`, `unanswered_notified_at`, `resolved_at`, `resolved_by`, `register_error`, `includes_addons` y `review_notified_at`, más el índice `(status, created_at)`.
- **`20270502130000_platform_sepa_evidence_retention`**: `platform_sepa_mandates.evidence_purge_after` / `evidence_purged_at` (con índice parcial) y `platform_sepa_remittances.xml_purged_at`.

### Decisiones del dueño aplicadas

1. **Cuotas atrasadas** en un solo adeudo, con tope de **3 cuotas**, detalladas en el preaviso (fecha e importe de cada una).
2. **Devoluciones**: un solo reintento automático. A la segunda devolución seguida del mismo periodo la cuota es impago normal (escalado) y el tenant sale de las remesas hasta que el super admin pulsa **«Volver a incluir en remesas»** (ficha del tenant o lista de mandatos de «Cuenta SEPA»).
3. **Cupón del 100 %**: el periodo avanza y el uso del cupón cuenta, sin adeudo de 0 € ni cargo en el TPV.
4. **Pagar estando de baja**: un tenant dado de baja no paga (ni tarjeta, ni mandato, ni Checkout: «contacta con nosotros»; tampoco se le pasa a domiciliación desde el panel, 400 `tenant_cancelled`). Con la baja pedida o programada, pagar la anula, con aviso al super admin.
5. **Desactivar SEPA**: desactivado no se puede firmar un mandato. Desactivarlo con tenants domiciliados enseña la lista y, al confirmar, pasan a pago manual con un correo.
6. **Cobro de Redsys sin respuesta**: nunca se reintenta a ciegas. A las 48 h, aviso al super admin (campana, móvil y «Hoy») con **«Se cobró»** (registra el pago con su pedido) y **«No se cobró»** (orden fallida, lista para el reintento). Mientras no se resuelve no es impago; Cobros pendientes lo enseña como «cobro sin respuesta».

### Qué más cambia

- **Prueba del mandato tras anonimizar un tenant** (el deudor puede reclamar un adeudo hasta 13 meses después del cargo): se conserva **14 meses desde el último adeudo o la anonimización** (lo que sea más tarde) el texto firmado, la huella, la firma, la evidencia (IP, navegador, cuenta que firmó) y el IBAN cifrado. No sale en ninguna pantalla: en la ficha del tenant anonimizado (pestaña Pagos → Mandatos SEPA) se ve la referencia, las cuatro últimas cifras y hasta cuándo se guarda; el PDF solo lo descarga un **superadmin indicando el motivo** (400 `evidence_reason_required` sin él), que queda en el registro de acciones (`admin.tenant.sepa_mandate_evidence_viewed`). Pasado el plazo, la tarea diaria lo borra (404 `mandate_evidence_purged`). La vista previa de anonimizar avisa de los adeudos que están en una remesa sin confirmar (salen de ella) y de hasta cuándo se guardará la prueba. Cada descarga del PDF de un mandato queda también en el registro.
- **Ficheros de las remesas**: se guardan **cifrados** (`enc:`, clave `MASTER_ENCRYPTION_KEY`); los antiguos que seguían en claro los cifra la primera pasada de la tarea diaria, y **cada fichero se borra a los 14 meses de su fecha de cargo** (llevan el IBAN y el nombre de cada deudor). Solo un superadmin descarga el fichero.
- **Extras pagados a mano por adelantado**: al domiciliar (o con la tarjeta guardada) no se vuelven a cobrar con la cuota hasta su fecha de cobro. Un extra contratado hoy entra desde la cuota siguiente, no en las atrasadas.
- **Domiciliado con impago** (adeudos devueltos o fuera de las remesas, sin adeudo en el banco): puede pagar lo pendiente con tarjeta o Bizum desde Suscripción (pago suelto, sin guardar la tarjeta).
- **Remesas**: una cuenta en solo lectura entra aunque su periodo acabe más tarde (paga desde hoy); la primera fecha de cobro deja siempre un día para subir el fichero al banco (con preaviso de 1 día, el cargo sería pasado mañana); confirmar solo desde el día del cargo y con los rechazados aparte; la baja, pasar a otra forma de pago, cancelar el mandato o pagar por otra vía sacan el adeudo de la remesa sin confirmar.
- **Firmas dibujadas** (contrato, anexo, mandato del inquilino y de la plataforma): el pad las reduce antes de enviar (unos 150 KB como mucho) y esas rutas admiten hasta **1 MB**; el resto del API sigue en 100 KB. Un cuerpo demasiado grande da **413 `payload_too_large`** con mensaje (antes 500). Solo PNG o JPEG.
- **Sentry** ya no recibe el cuerpo de las peticiones ni campos con IBAN, firma, claves, tokens o contraseñas (API y worker).
- **Impersonación con cambios**: no firma ni cancela el mandato, no paga, no cambia de plan ni contrata extras ni abre la cuenta de Stripe del tenant (403 `not_allowed_while_impersonating`); los datos fiscales sí se pueden corregir.
- **Tenant dado de baja** (`cancelled`, sin anonimizar): el panel queda en **solo lectura** (403 `tenant_cancelled_read_only`) salvo exportar sus datos, escribir a soporte y corregir sus datos fiscales; banner «Tu cuenta está dada de baja».
- **Navegadores de PDF**: se cierran tras un minuto sin uso y al apagar el API (antes quedaban abiertos, unos 500 MB cada uno); el API ya atiende SIGTERM y para en segundos.

### Validaciones más estrictas

- **Identificador del acreedor**: el español de **15 caracteres ya no vale** (debe tener 16 y los dígitos de control bien). Revisar el de «Cuenta SEPA (BBVA)» y los de los tenants antes de generar remesas.
- **BIC**: patrón ISO; uno guardado que no lo cumpla sale en el fichero como `NOTPROVIDED`. **IBAN**: país de la zona SEPA y longitud de su país.
- **Redsys** (plataforma **y tenants**): código de comercio de 9 cifras, terminal de 1 a 3 cifras y clave en Base64 de 24 bytes. Un tenant con un comercio o terminal mal guardado tendrá que corregirlo la próxima vez que guarde; una clave de la plataforma imposible deja el TPV como «no configurado» hasta reescribirla.

### Tareas programadas

- **`platform-redsys.watch`**, cada hora (minuto 25, en el API): avisa de los cobros sin respuesta a las 48 h y reintenta registrar los cobrados sin registrar.
- **`platform-redsys.auto-charge`** pasa a las **06:00 de España** (antes las 06:00 del contenedor, en UTC). La remesa automática (`platform-sepa.auto-prepare`) también en hora de España (07:30).
- **`platform-sepa.evidence-purge`**, cada día a las **04:40 de España** (en el API, reservada por día): borra la prueba de los mandatos de tenants anonimizados al cumplir sus 14 meses, borra los ficheros de remesas de hace más de 14 meses y cifra los que seguían en claro.

### Nginx Proxy Manager

En el Proxy Host de **`api.trasteros.pro`**, el cuerpo de la petición debe admitir **1 MB** (`client_max_body_size 1m;` en «Advanced», o más). Con un límite menor, una firma legítima no llegaría al API; el pad la deja en unos 150 KB, así que 1 MB sobra.

### Comprobar tras desplegar

1. «Cuenta SEPA (BBVA)»: el identificador guarda (16 caracteres) y la lista de mandatos se ve con «Firmado y aún en pago manual» y «Fuera de las remesas».
2. Generar una remesa de prueba (sin subirla al banco): la vista previa enseña el tope de 3 cuotas y la primera fecha válida; cancelarla después.
3. TPV Redsys: guardar sin cambiar la clave funciona y la pantalla dice cuántos tenants se cobran solos.
4. Firmar un mandato o un contrato con una firma dibujada grande desde un móvil: entra sin error.
5. Al día siguiente, en «Sistema y colas», que `platform-sepa.evidence-purge` y `platform-redsys.watch` han corrido.
6. `docker stats`: sin Chrome colgando un minuto después de generar PDF; «Update the stack» para el API en segundos.

## 246. Cuenta SEPA, Remesas SEPA y TPV Redsys del panel admin: mejoras

Siete mejoras de la revisión (va después de los arreglos del §245): resultado del banco por adeudo, lista de mandatos y «Cambiar de cuenta» / «Próximo adeudo» del tenant, remesa automática por días, «No incluidos y por qué», «Probar TPV», actividad del TPV y avisos al tenant del cobro automático con tarjeta. **Dos migraciones** (se aplican solas), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (cliente Prisma, tipos de aviso push y `AdminTodayDto`).

### Migraciones

- **`20270503100000_platform_sepa_improvements`**: `platform_sepa_remittance_items.return_code`; `platform_sepa_remittances.bank_response_at`, `file_downloaded_at`, `upload_reminded_at`; `platform_sepa_settings.auto_prepare_days` (INTEGER[], vacío = cada día, como antes); `platform_sepa_mandates.replaced_by_id`, `expiry_notified_for`, `new_account_requested_at`. Sin tablas nuevas.
- **`20270503110000_platform_redsys_improvements`**: `platform_redsys_settings.last_notification_at` / `last_notification_order` / `last_notification_result` y `card_notices_enabled` (**true**); `platform_redsys_orders.notified_at` e índice `(created_at DESC, order)`; tabla global nueva `platform_redsys_card_notices` **con REVOKE** para el rol de la app.

### Tareas programadas

- **`platform-redsys.card-expiry`** (nueva), cada día a las **09:30 de España**, en el API (reservada por día): avisa por correo a los tenants en cobro automático cuya tarjeta guardada caduca en 30 días o ha caducado (hasta 60 días después), una vez por tarjeta y hito.
- **`platform-sepa.auto-prepare`** (07:30, ya existía) hace además: el **aviso de caducidad del mandato** (60 días antes de que caduque, a los 36 meses sin cobros: correo al tenant y aviso `platform_sepa.mandate_expiring` al super admin, una vez por fecha de caducidad) y la **remesa automática por días**: si en «Cuenta SEPA» se eligen días del mes (por ejemplo 1 y 15), solo prepara la remesa esos días y solo con las cuotas que vencen como tarde el día del cargo; al prepararla avisa (campana, móvil y correo a los emails de «Alertas al admin») con la **fecha límite para subir el fichero al banco** y, el último día, si el fichero no se ha descargado, recuerda una vez (`platform_sepa.upload_reminder`). Sin días elegidos, cada día como hasta ahora.

### Antes de desplegar

- **Avisos de la tarjeta encendidos por defecto**: el primer día, a las 09:30, avisarán **de golpe** a todos los tenants en cobro automático con la tarjeta caducando en 30 días o caducada en los últimos 60. Si se prefiere estrenarlo apagado, apagarlo en **Cobros → Recordatorios de impago → «Avisos del cobro automático con tarjeta»** justo después de desplegar y antes de las 09:30 (también el aviso del primer rechazo de cada cuota sale con este interruptor).
- **Nginx Proxy Manager**: las rutas que reciben el **fichero de respuesta del banco** (pain.002: `POST /admin/platform-sepa/remittances/bank-response[/preview]` y `POST /sepa/remittances/bank-response` de los tenants) admiten hasta **6 MB**. En el Proxy Host de **`api.trasteros.pro`**, el cuerpo debe admitir 6 MB (`client_max_body_size 6m;` en «Advanced»; el §245 pedía 1 MB para las firmas: subirlo a 6 MB cubre los dos).
- Para recibir por correo el aviso de la remesa automática, tener al menos un email en **Alertas al admin**; sin ninguno solo llegan la campana y el móvil.

### Comprobar tras desplegar

1. **TPV Redsys → Actividad**: se ven los tenants en cobro automático con su tarjeta y caducidad, los pedidos con filtros y el último aviso del banco. En **Configuración**, «Probar TPV» con los datos guardados responde «datos correctos» (es una devolución de 0,01 € de un pedido que no existe: no mueve dinero).
2. **Cuenta SEPA**: elegir los días del mes de la remesa automática (si se quieren lotes) y ver «Próxima: …»; la lista de mandatos con «Historial» y «Pedir cuenta nueva».
3. **Remesas SEPA → Nueva remesa**: la vista previa enseña «No incluidos y por qué» y el desglose de cada adeudo, sin generar nada.
4. Con la primera respuesta real de **BBVA net cash** (pain.002 de rechazos o de devoluciones): cargarla en «Respuesta del banco», revisar la vista previa y aplicar. Comprobar antes con un fichero real que reconoce los adeudos (por el `OrgnlMsgId` y los EndToEndId).
5. **«Hoy» del super admin**: la tarjeta «Remesas SEPA sin confirmar» aparece con una remesa preparada.
6. En un tenant domiciliado, **Configuración → Suscripción** enseña «Próximo adeudo» (fecha, importe y desglose) y «Cambiar de cuenta».
7. Al día siguiente, en «Sistema y colas», que `platform-redsys.card-expiry` ha corrido; en Recordatorios de impago, la lista de los últimos avisos de tarjeta.

## 247. Seguros: unidades aseguradas, resumen mensual y fecha del aviso de la baja

Para un operador que llega de SpaceManager y pidió «ver qué unidades tienen seguro y exportar el resumen mensual de seguros» y «registrar la fecha del aviso de salida y calcular la fecha efectiva con 15 días de preaviso». **Una migración** (se aplica sola), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (cliente Prisma y tipos compartidos nuevos; los informes se generan en el worker).

### Migración `20270504100000_insurance_periods_notice`

- Tabla **`contract_insurance_periods`** (RLS): cada contrato guarda los periodos en que tuvo seguro (plan, prima, cobertura e IVA congelados, desde y hasta, ambos incluidos). Un solo periodo abierto por contrato. `starts_with_contract`: el periodo empieza con el contrato y sigue su fecha de inicio si cambia (borrador editado, apertura de un local).
- **Relleno**: cada contrato con seguro recibe un periodo desde su fecha de inicio con la prima que tiene; los terminados o cancelados lo cierran en su fecha de fin. No hay forma de saber si antes tuvo otro plan: ese historial empieza con este despliegue.
- **`contracts.notice_received_on`** (DATE): el día en que el inquilino avisó de la baja. Los contratos que ya tenían la baja pedida toman el día en que se pidió.

### Qué cambia

- **Periodos de seguro**: se escriben al dar de alta un contrato con seguro (desde su inicio), al poner, cambiar o quitar el seguro (antes de firmar, desde el inicio; después, desde hoy, cerrando el anterior el día antes; el mismo plan con la misma prima no abre otro), al terminar el contrato (hasta su último día) y al cancelarlo (hasta hoy, o se borra si no llegó a empezar). Lo mismo desde el área de clientes. A un contrato terminado o cancelado no se le puede poner seguro (400 `contract_closed`).
- **Seguros → pestaña «Asegurados»** (`/insurance-plans?tab=insured`): las unidades con seguro hoy (local, unidad, inquilino, contrato, plan, cobertura, prima con y sin IVA, desde), con totales y enlaces a los dos informes. Sigue el local de la cabecera. `GET /insurance-plans/insured?atDate=&facilityId=`.
- **Informes nuevos** (Excel y PDF, con filtro por local y envío programado por correo):
  - **«Unidades con seguro»** (`insured_units`, a una fecha; vacío = hoy): la misma lista con totales. Pide `contracts:read` e `insurance:read`.
  - **«Resumen mensual de seguros»** (`insurance_month`, un mes): unidad a unidad los días cubiertos, altas, bajas y cambios de plan, la prima del mes en proporción a los días (sin IVA, IVA y con IVA), el total por plan y lo **facturado por seguro** (las líneas «Protección de contenido…» de las facturas emitidas en el mes, como en Analítica). Pide además `invoices:read`. **Límite**: los abonos por devoluciones no llevan esa descripción, así que no se restan de lo facturado (marcar el concepto por línea sería otra PR).
  - Solo salen en el catálogo de los negocios con la función de seguros o con algún periodo guardado.
- **Fecha del aviso al pedir la baja** (ficha del contrato → «Solicitar baja»): por defecto hoy; admite fechas pasadas, nunca futuras (400 `notice_date_in_future`) ni anteriores a la firma (400 `notice_date_before_signature`). El preaviso y la regla de fin de mes cuentan desde esa fecha y el diálogo enseña la **fecha efectiva**; el último día propuesto la sigue hasta que se cambie a mano (una baja pactada). Se guarda en el contrato, sale en la ficha («Avisó el …»), en el historial del contrato y en la columna **«Aviso»** del informe «Bajas del periodo». Desde el área de clientes el aviso es del día en que el inquilino la pide. Anular la baja (o renovar, o aceptar una oferta de retención) la borra.
- **Informes**: la vista previa de un informe ancho se desplaza dentro del diálogo (antes lo ensanchaba y tapaba los botones).
- **Vaciar datos de prueba** borra también los periodos de seguro; **anonimizar** los conserva (no llevan datos personales).

### Comprobar tras desplegar

1. Seguros → «Asegurados»: salen las unidades con seguro de hoy y los totales cuadran con la prima de los contratos.
2. Informes → «Resumen mensual de seguros» del mes pasado: vista previa y Excel; lo facturado por seguro cuadra con las líneas de protección de las facturas de ese mes.
3. En un contrato activo, «Solicitar baja» con una fecha del aviso de hace días: la fecha efectiva es esa fecha más el preaviso (a final de mes si el contrato lo dice), y la ficha enseña «Avisó el …».

## 248. Migración desde otro programa (SpaceManager y similares): relacionar columnas, saldos pendientes e histórico de facturación

Lo necesario para traer a TrasterOS un negocio que viene de otro programa de trasteros conservando contratos, fianzas, mandatos, lo que cada inquilino debe y su histórico de facturación. **Tres migraciones** (se aplican solas), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (cliente Prisma: el worker lee `invoices.dunning_paused` en el escalado y los reintentos).

### Migraciones

- **`20270505100000_import_column_mappings`**: tabla `import_column_mappings` (RLS) con la relación de columnas que guardó cada negocio para cada importador y cada juego de cabeceras. Es configuración: anonimizar la conserva y el vaciado de datos de prueba no la borra.
- **`20270505110000_legacy_balances`**: tabla `legacy_balance_imports` (RLS; lotes de saldos importados) y en `invoices` las columnas `legacy_number`, `legacy_issue_date`, `legacy_source`, `legacy_import_id` y `dunning_paused` (false por defecto: las facturas de siempre no cambian), más el índice único parcial `invoices_legacy_number_unique`. Las facturas existentes no se tocan.
- **`20270505120000_legacy_invoices`**: tablas `legacy_invoice_batches` y `legacy_invoices` (RLS) para el histórico de solo consulta.

### Qué comprobar tras desplegar

1. **Configuración → Empresa → Migrar desde otro programa** abre la guía con los ocho pasos y sus plantillas Excel y CSV.
2. Importar un fichero con cabeceras que no sean las nuestras: aparece «Relaciona las columnas»; tras importar, otro fichero con las mismas cabeceras se relaciona solo («Como la última vez»).
3. **Facturas → Saldos del sistema anterior** (`/invoices/import-legacy`): importar un saldo de prueba, verlo en Facturas con el filtro «Saldos del sistema anterior», en Deudores y en el área de clientes del inquilino; deshacer el lote.
4. **Histórico de facturación** (`/legacy-invoices`): importar unas facturas antiguas, verlas en la ficha del inquilino (Historial de pagos) y deshacer el lote.
5. En «Sistema y colas», que el escalado de impagos y los reintentos de cobro corren sin errores (ahora saltan los saldos con los recordatorios pausados).

### Guía de migración para el operador

Orden (cada paso necesita el anterior; todo se importa desde CSV o Excel, con su plantilla en la guía):

1. **Locales y tipos de trastero**, a mano en Locales, con los mismos nombres que en el programa anterior.
2. **Trasteros** (`/units/import`): código, local, tipo y precio. Si el programa solo da los m², la columna «Superficie (m²)» basta: se toma ancho = fondo = √m² (2 decimales) y 2,5 m de alto si no se indica. Con medidas, mandan las medidas.
3. **Inquilinos** (`/customers/import`).
4. **Contratos** (`/contracts/import`): entran como borradores.
5. **Activar los contratos en bloque** (al terminar el paso 4): fecha desde la que factura TrasterOS y «Las fianzas ya están cobradas». No se envía ningún correo a los inquilinos.
6. **Mandatos SEPA** (`/sepa-remittances/import-mandates`), con su referencia y fecha de firma originales.
7. **Saldos pendientes** (`/invoices/import-legacy`): lo que cada inquilino debía, factura a factura con su número original (o un total por inquilino), y los saldos a favor (importe negativo o «a favor»: se descuentan de la siguiente factura de su contrato).
8. **Histórico de facturación** (`/legacy-invoices/import`), solo para consulta. La casilla «Crear también el saldo pendiente» convierte las facturas que quedaron por cobrar en saldos (si ya se importaron en el paso 7 con el mismo número, solo se enlazan).

Y además:

- **Programa de origen**: en los pasos 7 y 8 el asistente pide el programa (por defecto «SpaceManager»); queda guardado en el lote y sale en el PDF del recibo, en los conceptos de las remesas y en la exportación para la asesoría.
- **Qué no se migra**: el histórico **no se vuelve a facturar** ni suma a lo facturado, a los libros de IVA, al 303, al 347 ni a Veri\*Factu (las facturas ya se declararon en el programa anterior). Los saldos tampoco son facturas: no van a Veri\*Factu, ni a Holded, ni a los libros; son deuda que se cobra aquí. Lo cobrado de ellos sí suma al «Cobrado» del Resumen y de Analítica, a la caja, a los cobros de la exportación para la asesoría (con el número original) y a la liquidación del propietario. No se migran los PDF de las facturas antiguas, los accesos (PIN, tarjetas) ni los pagos con tarjeta guardada del otro programa.
- **Recordatorios apagados**: los saldos importados llegan **sin recordatorios ni cobros automáticos** (ni escalado, ni recargo, ni reintentos). Se activan después a mano, por saldo (ficha del saldo) o por lote (Saldos del sistema anterior → «Activar recordatorios»); el escalado cuenta desde ese día, no desde el vencimiento original, y nunca pone recargo. Sí entran en las remesas SEPA y en los recordatorios manuales.
- **Deshacer**: cada lote de saldos se deshace mientras sus saldos no tengan cobros, remesa ni pasos del escalado hechos; un lote del histórico, si ninguna de sus facturas tiene un saldo enlazado (anular o deshacer antes esos saldos).
- **Quién**: importar y deshacer saldos e histórico, solo quien ve todos los locales; crear saldos pide además `invoices:manage`.
- **Antes del día de la migración**: pedir al cliente una exportación real de cada listado del programa anterior y probarla en una cuenta de prueba (los nombres de columna de SpaceManager que conocemos son supuestos; el paso «Relaciona las columnas» cubre cualquier otro y se recuerda).

**Pendiente de la asesoría**: (1) si el efectivo cobrado de un saldo anterior cuenta en el 347 del año en que se cobra (hoy sí, en la columna de cobros en metálico; desde el §249 también lleva al 347 a quien pase de 6.000 € en efectivo aunque no llegue al umbral de operaciones); (2) si es correcto que lo cobrado de un saldo cuente en la liquidación y los honorarios del propietario; (3) que el recibo «Esto no es una factura» basta como justificante del cobro de una factura emitida en el programa anterior.

## 249. Área de clientes con mandato SEPA, próxima factura del mes en curso y 347 por efectivo

Sin migración ni variables nuevas.

Qué comprobar tras desplegar:

1. **Área de clientes de un inquilino con mandato SEPA firmado** (importado o firmado aquí) y sin tarjeta: en «Inicio» → «Mi cuenta» dice «Se cobra solo con tu domiciliación SEPA en la cuenta ··1234»; en «Facturas» → «Método de pago» aparece la domiciliación con la referencia del mandato y ya no «Sin método de pago guardado».
2. **Ficha de un contrato activado hoy en bloque** con «facturar desde» el día 1 del mes: en la pestaña Facturas, «Próxima factura» es la del mes en curso con la fecha de hoy (la crea la facturación de esta noche). Al día siguiente, la del mes que viene. Lo mismo en el estado de cuenta del inquilino y en su área de clientes.
3. **Fiscalidad → Modelo 347**: un cliente que ha pagado más de 6.000 € en efectivo este año (también de saldos del sistema anterior) sale aunque no llegue a 3.005,06 € en facturas, con la marca «Por el efectivo»; el CSV lo lleva con operaciones 0 y su importe en la columna «Efectivo».

**Cambio de criterio**: con una tarjeta guardada y el cobro automático del negocio apagado, el panel decía «tarjeta» aunque el inquilino tuviera un mandato SEPA (sus recibos van en la remesa). Ahora el panel, el área de clientes y los correos de factura dicen lo mismo: tarjeta o adeudo si el negocio cobra solo al emitir; si no, la domiciliación SEPA; si no, el método guardado (a mano).

**Pendiente de la asesoría**: que un cliente vaya al 347 solo por pasar de 6.000 € cobrados en efectivo en el año (aunque sus operaciones no lleguen a 3.005,06 €) y que cuente también el efectivo cobrado de facturas del programa anterior (saldos anteriores) en el año en que se cobra.

## 250. Catálogo y precios del panel admin: arreglos (planes, extras, cupones, simulador y comisión)

Revisión de Planes, Extras, Cupones, Simulador de cuota y Comisión por cobros con tarjeta, con las decisiones 1-24 del dueño. **Cinco migraciones** (se aplican solas, en este orden), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (cliente Prisma y tipos compartidos nuevos: el cálculo de la cuota vive en `@storageos/shared` y lo usan el API y el worker).

### Un solo cálculo de la cuota

La deuda (Cobros pendientes, estado de cuenta, escalado), la remesa SEPA, el cobro con tarjeta de Redsys, el pago a mano, el simulador, los cupones de Stripe y el MRR usan ahora el mismo cálculo (`computeSubscriptionCharge` en shared): plan al precio de la suscripción, trasteros de más del Basic, extras, cupón e IVA incluido o «+IVA». Antes había cinco cálculos que no coincidían. Reglas:

- Un cupón de **porcentaje** descuenta solo la cuota del plan (con los trasteros de más del Basic), **no los extras**; uno **fijo**, igual, con tope en esa cuota. Con «+IVA» el descuento va sobre la base y después el IVA.
- «**Primeras N cuotas**» son N **meses**; en anual se descuenta N/12 de la anualidad, una vez.
- «**Usos máximos**» = tenants que lo canjean; las renovaciones no gastan usos. «Un solo uso» sin meses = 1 mes.
- El cupón queda **asignado a la suscripción**: desactivarlo o que caduque solo impide canjes nuevos; quien lo tiene lo conserva lo que dure. Se quita con «Quitar cupón» en el estado de cuenta del tenant. Un cupón ya canjeado no cambia de tipo ni de valor (409 `coupon_locked`).
- **Precio del plan congelado por suscripción**: cambiar el precio en Planes no cambia lo que pagan los tenants actuales (ni sus cuotas vencidas); solo las altas y los cambios de plan toman el precio nuevo. Subir a los actuales con fecha y aviso es una mejora pendiente.
- **Precio del trastero de más del Basic** congelado en la suscripción (`extra_unit_price`): la fila «Trasteros de más», su línea de Stripe y el Checkout lo toman aunque la fila se borre y se vuelva a crear.
- **Pago anual solo con precio anual**: sin él, 400 `yearly_not_available` (pago a mano, cambio de plan, simulador) y 409 `plan_has_yearly_accounts` al quitar el precio anual a un plan con cuentas anuales.
- **Extras impagados** que se suspenden o cancelan conservan su deuda: siguen en Cobros pendientes y en el estado de cuenta hasta que se cobran («Cobrar lo que debe») o se condonan (papelera → «Condonar»).

### Migraciones

- **`20270506100000_catalog_pricing`**: en `tenant_subscriptions`, `plan_price_monthly`, `plan_price_yearly`, `extra_unit_price`, `coupon_id` (FK SET NULL), `coupon_redemption_id`, `coupon_months`, `coupon_starts_at`, `coupon_assigned_at`; `tenant_subscription_payments.coupon_id`; disparador `tenant_subscriptions_freeze_plan_price` (congela precios al crear la suscripción y al cambiar de plan; deja en mensual un anual sin precio anual o de plan por trastero). **Datos**: congela el precio de hoy de **todas** las suscripciones; el trastero de más con el que pagaba (o el del catálogo); las cuentas anuales de planes sin precio anual pasan a mensual con el mismo periodo pagado; asigna a cada suscripción el cupón de su último uso con cuotas pendientes; reduce los canjes a uno por cupón y tenant, `used_count` = tenants e índice único `platform_coupon_redemptions_coupon_tenant_key`.
- **`20270506110000_catalog_plans`**: `subscription_plans.description` y `seeded_features` (relleno con las funciones de serie de starter, pro y administrador).
- **`20270506120000_addon_debts_and_charge_dates`**: `tenant_subscription_addons.cancelled_at`. **Datos**: los extras activos de cobro aparte sin fecha de cobro en tenants que pagan pasan a cobrarse desde hoy (sin atrasos); las fechas que caían dentro de la prueba pasan al fin de la prueba.
- **`20270506130000_payment_application_fee_refunded`**: `payments.application_fee_refunded` (relleno con la comisión que devolvió Stripe en los reembolsos hechos desde la app) e índice `payments_stripe_account_id_idx`.
- **`20270506140000_quote_offer_snapshot`**: `platform_quote_offers.snapshot` (foto de precios), las enviadas ya caducadas pasan a `expired` e índice `(lead_id, status)`.

Ninguna crea tablas con `tenant_id` (nada nuevo para anonimizar ni para el vaciado).

### Pasos tras desplegar

1. **Cupones que quedan para siempre.** El relleno asigna a cada suscripción el cupón de su último uso; los de duración «siempre» (`coupon_months IS NULL`) conviene revisarlos uno a uno:

   ```sql
   SELECT t.name, c.code, c.discount_type, c.discount_value, s.coupon_months, s.coupon_starts_at
   FROM tenant_subscriptions s
   JOIN tenants t ON t.id = s.tenant_id
   JOIN platform_coupons c ON c.id = s.coupon_id
   WHERE s.coupon_id IS NOT NULL
   ORDER BY s.coupon_months NULLS FIRST, t.name;
   ```

   Los que no deban seguir: ficha del tenant → estado de cuenta → «Quitar cupón».

2. **Cupones usados por Stripe**: en Panel admin → Cupones, pulsar **«Rehacer en Stripe»** en cada cupón que se cobre por Stripe (el espejo cambia de semántica: `repeating N` o `forever`, limitado a los productos de los planes, sin `max_redemptions`; en anual, un cupón `once` por la parte N/12). Las suscripciones de Stripe que ya llevan el cupón antiguo lo conservan hasta que se les aplique otro.
3. **Cuentas que pasan de anual a mensual**: comparar antes y después las suscripciones `billing_cycle = 'yearly'` de planes sin precio anual (el periodo pagado se conserva).
4. **Comisión de Stripe Connect en un reembolso** (cambia el mecanismo): el reembolso va sin comisión y la comisión se devuelve aparte (`POST /v1/application_fees/{id}/refunds`) por la parte del documento devuelto. **No se ha probado contra Stripe**: hacer en **modo test** con una cuenta conectada un cobro de factura + fianza y un **reembolso parcial**, y comprobar en Stripe → Connect → Comisiones que la comisión devuelta coincide con `payments.application_fee_refunded`. Si falla, llega el aviso «Comisión sin devolver en un reembolso» y se devuelve a mano.
5. **Bootstrap**: ya **no pisa las funciones** de los planes editadas en el panel. Solo las rellena si el plan no existe o no tiene ninguna y añade a `pro` (o donde diga el código) una función **nueva** del código, una sola vez, sin quitar nada. Para volver a las de serie: Planes → «Restaurar valores de serie» (solo funciones; precio y límites no). Revisar tras el primer arranque que starter, pro y administrador conservan sus funciones.
6. **Extras que empiezan a cobrarse** por la migración de addons: revisar Cobros pendientes (se cobran desde el día del despliegue).
7. **Price de Stripe de los planes**: al editar un plan con Price, el Price tiene que cobrar exactamente su precio (con «+IVA», la base) en euros y con la periodicidad del ciclo; si no, 400 `stripe_price_mismatch`.

### Qué cambia para el equipo

- **Planes**: descripción, MRR sin IVA igual que Métricas, nº de tenants con el criterio de la pestaña «Clientes» de Tenants, vista previa del cambio de precio («quien ya está conserva su precio»), auditoría con antes y después, «Restaurar valores de serie», Basic obligatorio y coherente (cuota = incluidos × precio por trastero; solo mensual), incluir una función que se vendía como extra da de baja ese extra a sus cuentas con aviso.
- **Extras**: cantidad por tramos recalculada en el servidor, sin prueba gratis de un extra suspendido por impago ni con un pago pendiente (409 `payment_pending`), no se ofrece ni se asigna lo que el plan ya incluye (400 `addon_included_in_plan`), reasignar uno que ya tiene → 409 `addon_already_assigned`, «Cobrar ahora» con forma de pago, extra cancelado con deuda hasta cobrarlo o condonarlo. El tenant puede cancelar con deuda (queda anotada; sin deuda en las primeras 24 h sin cobros). Un extra se paga por meses empezados.
- **Cupones**: estados (activo, caducado, agotado, aún no vale, inactivo), códigos `[A-Z0-9_-]`, fechas en hora de España, «Aplicar» cupón desde Suscripción pague como pague.
- **Simulador y propuestas**: parte de lo que tiene el tenant (sus trasteros, precios congelados, su cupón y su ciclo); la propuesta guarda una foto de los precios que se respeta al aceptarla. El tenant la acepta en **Suscripción → «Tu propuesta» → «Aceptar la propuesta»** y se le asignan plan, ciclo, extras y cupón pague como pague (con Stripe, con prorrateo; los extras quedan en cobro manual). Aceptar en prueba no acaba la prueba. Estados nuevos «Caducada» y «Sustituida». Una propuesta anual a quien paga por domiciliación o tarjeta guardada sigue bloqueada (409 `offer_cycle_not_available`) y se le explica cómo pagar el año: con tarjeta en el momento o por transferencia, pidiéndolo a Soporte. Las propuestas anteriores al despliegue no tienen foto: al aceptarlas se usan los precios del día.
- **Comercial**: el fijo por un extra aprobado se gana con el **primer cobro** de ese extra (antes, al aprobarlo).
- **Comisión por cobros con tarjeta**: la fianza cobrada sola no paga comisión; el informe es neto de devoluciones, con contracargos, en hora de España y sin el negocio propio; porcentaje vacío = error (antes 0 %).

### Comprobar tras desplegar

1. Un tenant con cupón: Cobros pendientes, su estado de cuenta, el simulador con el tenant elegido y la vista previa de una remesa dan la misma cuota.
2. Cambiar el precio de un plan de prueba: los tenants actuales siguen con el suyo (estado de cuenta) y una cuenta nueva toma el nuevo.
3. Planes: tras el arranque, las funciones de los planes editados siguen como estaban.
4. Una propuesta enviada, abierta desde el correo tras iniciar sesión y aceptada desde Suscripción.
5. Comisión por cobros con tarjeta: el informe del mes carga y el porcentaje no admite vacío.

## 251. Catálogo y precios del panel admin: mejoras (cambios de plan y de precio, cobro de los extras, cupones, propuestas y comisiones)

Va después de la §250 (arreglos). Decisiones M1-M16 del dueño. **Cuatro migraciones** (se aplican solas, en este orden), **sin variables nuevas**. Redesplegar **api, worker y web juntos** (cliente Prisma y tipos compartidos nuevos).

### Qué cambia

- **Cambio de plan del tenant sin Stripe** (pago a mano, transferencia, domiciliación SEPA o tarjeta guardada de Redsys): Suscripción → «Cambiar a este plan» con la vista previa del cálculo único (cuota de hoy y la nueva, qué gana y qué pierde, extras que se dan de baja, cupón que deja de valer). **Subir es inmediato** (el precio nuevo desde la siguiente cuota); **bajar queda programado al final del periodo pagado** (decisión M6): conserva su plan y sus funciones hasta entonces, sale en Suscripción con su fecha y se puede anular; las cuotas que se calculan antes (remesa SEPA, aviso de renovación) ya llevan el plan nuevo. Con cuotas pendientes no se puede cambiar (409 `plan_change_with_debt`, M7); en prueba cambia el plan de la prueba. Con Stripe sigue el cambio de siempre (prorrateo de Stripe, inmediato). El super admin recibe el aviso en la campana **y en el móvil** (M10).
- **Cambios de precio con fecha y aviso** (planes y extras): botón «Precio a los actuales» en Planes y en Add-ons. Vista previa del impacto (cuentas, MRR antes y después, quién paga por Stripe), fecha a 30 días o más, correo al tenant con el precio de hoy y el nuevo y, si sube, su derecho a darse de baja antes sin penalización, y aplicación por la tarea diaria (también la línea de Stripe, sin prorrateo). Las exentas cambian sin aviso (M8). Un cambio programado se puede anular (avisa a los ya avisados). En el editor del plan, **impacto antes de guardar**: funciones quitadas que se usan, extras que pasan a incluidos y cuentas por encima de un límite que baja.
- **Suscripción**: el total mensual resta el cupón y enseña el desglose.
- **Extras cobrados por la misma vía que la cuota** (mejora 6): con la cuota en Stripe (mensual), el extra se añade solo a la suscripción de Stripe al contratarlo (también los de una propuesta aceptada y los de precio pactado, con su importe, M14); con pago a mano, correo al tenant con el importe y cómo pagarlo (tarjeta o Bizum con el TPV de la plataforma, transferencia) y pago del extra desde Suscripción. Los impagados reciben **dos recordatorios** antes de suspenderse (M12). La baja de un extra es **al final del mes pagado** (M13; ya en prueba, exentas o en las primeras 24 h sin cobros), con «Mantener». Con SEPA o tarjeta guardada, el mes de un extra cancelado que nunca entró en una cuota se debe aparte y **sale en «Hoy» y en los recordatorios** (M15). Quien pasa de pago a mano a Stripe con extras pagados por adelantado los sigue pagando a mano hasta que el super admin los pase (M16).
- **Cupones** (mejora 2 y 7): asignar, cambiar y quitar desde el estado de cuenta del tenant con vista previa; el tenant ve lo que pagará antes de «Aplicar»; columna y lista «Tenants que lo tienen»; pantalla de Cupones con estado real, buscador y filtros, «Duplicar», usos con su vía y enlace al pago, resultado (captados —no habían pagado nada antes, M3—, descuento concedido, cuántos siguen pagando) y CSV.
- **Propuestas** (mejora 3): al aceptarla se cobra el **menor** entre el precio de la foto y el de hoy (M1); las que dejan de valer (plan desactivado, cupón caducado, agotado o borrado) se marcan y avisan al tenant y a quien la envió; un cambio de precio o un plan oculto solo avisa a quien la envió (M2); recordatorio 3 días antes de caducar también de las del super admin; el rol soporte pide aprobación para enviar una propuesta desde el simulador (solo a tenants, M5).
- **Comisión por cobros con tarjeta** (mejora 7): informe neto de devoluciones con lo cobrado y el % efectivo, por tenant y mes, y CSV (también en Finanzas). En un contracargo la comisión cuenta como cobrada (M4).

### Migraciones

- **`20270507100000_catalog_price_changes`**: tablas globales `platform_price_changes` y `platform_price_change_targets` (con `REVOKE`; la segunda guarda `tenant_id` sin datos personales y se conserva al anonimizar).
- **`20270507110000_addon_billing_channel`**: en `tenant_subscription_addons`, `cancel_at`, `reminder_1_at`, `reminder_2_at`, `reminders_for`; en `platform_redsys_orders`, `tenant_addon_id` (FK SET NULL), `addon_due_at`, `addon_name`.
- **`20270507120000_coupon_offer_improvements`**: en `platform_quote_offers`, `invalid_reason`, `invalid_at`, `invalid_notified_at`, `changed_notified_at`; índices de propuestas y de cobros por cupón.
- **`20270507130000_scheduled_plan_change`**: en `tenant_subscriptions`, `scheduled_plan_id` (FK SET NULL), `scheduled_billing_cycle`, `scheduled_plan_at`, `scheduled_plan_coupon`, `scheduled_plan_requested_at`, `scheduled_plan_by_user_id`, y el disparador `tenant_subscriptions_clear_scheduled_plan` (cualquier otro cambio de plan o el paso a Stripe borra la bajada programada).

Ninguna crea tablas nuevas con datos personales de tenants (nada nuevo para el vaciado).

### Tareas programadas

- **`catalog-price-changes.daily`** (00:40 Madrid, en el API, una vez al día entre réplicas): avisos pendientes de los cambios de precio, aplica los que llegan a su fecha y **las bajadas de plan programadas** del día (si ya no se puede —plan desactivado, pasa de los límites, ahora paga por Stripe, exenta— la anula y avisa al tenant y al super admin).
- **`quote-offers.watch`** (minuto 35 de cada hora, en el API): propuestas que dejan de valer, cambios de catálogo y recordatorios de caducidad.
- **`extra-units.daily`** (06:15) aplica además las bajas de extras programadas; el escalado diario envía los recordatorios de los extras.

### Pasos tras desplegar

1. **Stripe → Webhooks → endpoint de la plataforma (`/webhooks/stripe`)**: añadir el evento **`application_fee.refunded`** (es de la cuenta de la plataforma, no del endpoint «Connect»). Sin probar contra Stripe: en **modo test**, con una cuenta conectada, hacer una devolución parcial de la comisión y comprobar que `payments.application_fee_refunded` coincide con Stripe → Connect → Comisiones.
2. **Primera pasada de las propuestas**: la primera ejecución de `quote-offers.watch` avisa (una vez cada una) de todas las propuestas abiertas que ya no valían; conviene avisar antes al equipo comercial. Las propuestas enviadas antes del despliegue no tienen el catálogo en su foto y no avisan de cambios de precio.
3. **Texto del aviso de cambio de precio** (correo `price_change`): revisarlo con la **asesoría** (30 días de preaviso y derecho a darse de baja o cancelar el extra antes sin penalización) antes de programar el primer cambio (M11).
4. **Correo saliente**: hay dos tipos nuevos en «Remitente de la plataforma»: «Cambio de precio del plan o de un extra» (suscripción) y «Pago de un extra que se cobra aparte» (facturación). Los avisos de propuestas salen como «Email directo y anuncios».
5. **Extras de los tenants que pagan por Stripe**: a partir de ahora los que se contraten van solos a su suscripción de Stripe. Los que ya tenían siguen en cobro manual hasta pasarlos («Cobrar por Stripe»).

### Comprobar tras desplegar

1. Un tenant de pago a mano que baja de plan: Suscripción enseña «El … pasas al plan …» con «Anular el cambio»; su estado de cuenta y la próxima cuota ya son del plan nuevo; el día de la fecha la tarea lo aplica (o comprobarlo al día siguiente en el registro de actividad).
2. Programar un cambio de precio de un extra de prueba con una cuenta de prueba: el correo llega (Correos enviados) y el aviso sale en su panel; anularlo y ver el correo de anulación.
3. Contratar un extra con pago a mano: llega el correo «Pago de …» y «Pagar con tarjeta» abre el TPV de la plataforma.
4. Cupones: «Tenants que lo tienen» y el resultado cuadran con el estado de cuenta de un tenant con cupón.
5. Comisión por cobros con tarjeta: el CSV se descarga y la fila «TOTAL» del mes coincide con la tabla.

## 252. Cuenta de demostración: remesas SEPA, conciliación Norma 43 y exportación para la asesoría

Sin migración ni variables nuevas. Solo cambia lo que siembra la cuenta de demostración de los comerciales (y una advertencia de React en la ficha del inquilino).

El reinicio de la demo (el de cada noche o «Reiniciar» en Equipo comercial) siembra además:

- **Acreedor SEPA** (identificador `ES97ZZZB12345678`, IBAN de ejemplo de BBVA, preaviso de 7 días), conciliación automática de extractos activada, **gastos por recibo devuelto** de 3,50 € y el email de la asesoría `asesoria@example.com` **sin envío automático**.
- **Mandatos SEPA** de los inquilinos que domicilian (al menos 18): los antiguos, migrados del programa anterior (referencia `SM-000…`, «firmado en papel», con su fecha de firma original); los nuevos, firmados online con su documento. IBAN de ejemplo válidos de varios bancos.
- **Remesas confirmadas de los tres últimos meses**, con el cobro de cada factura enlazado a su adeudo y la constancia del preaviso. La del mes pasado lleva **dos devoluciones**: AM04 (la factura vuelve a deberse, tiene su factura de gastos y se vuelve a presentar) y MD06 (la factura se anuló con su rectificativa R4).
- **La remesa de este mes generada y sin confirmar** (`REM-DEMO-ACTUAL`, adeudos `E2E-DEMO-0001…`), con su fichero pain.008 válido y la fecha de cobro respetando el preaviso.
- **El extracto Norma 43 del mes pasado** (`BBVA_N43_<mes>.txt`), leído con el lector real: el abono de la remesa conciliado con ella, las dos devoluciones, transferencias conciliadas (una «Automática»), una transferencia pendiente con sugerencias y una comisión del banco para «Es un gasto…».
- Dos altas a primeros del mes pasado y una baja ese mes (fianzas cobradas y devueltas en la exportación del mes pasado) y el domicilio del cliente en todas las facturas de la demo (la exportación para la asesoría ya no avisa de «falta Domicilio»).

Todo se escribe directamente (sin eventos): la demo **no envía** preavisos ni ningún otro correo.

Ficheros de ejemplo para subir en directo y guion de la demo: `docs/demo/` (`ejemplo-extracto-n43.txt`, `ejemplo-respuesta-banco-pain002.xml`, `guion-sepa-banco.md`). La respuesta del banco de ejemplo rechaza el adeudo `E2E-DEMO-0002` de la remesa de este mes.

### Tras desplegar

1. Redesplegar **api y worker** (el reinicio de la noche corre en el API; con el worker basta con que tenga la misma versión).
2. Pulsar **«Reiniciar»** en la cuenta de demostración (Panel admin → Equipo comercial) para no esperar a la noche.
3. Abrir la demo y comprobar: Remesas SEPA (cuatro remesas, la de este mes «Pendiente del banco»), Recibos devueltos (AM04 y MD06), Conciliación bancaria (el extracto del mes pasado, «2 sin revisar») y Fiscalidad → Asesoría con el mes pasado (Excel con facturas, cobros con las devoluciones en negativo, fianzas y gastos).

## 253. Domiciliación SEPA de la plataforma por tramos de clientes domiciliados

La domiciliación SEPA ya no tiene un precio fijo: se cobra por **tramos de clientes domiciliados** (mandatos SEPA activos y cobrables del tenant con sus inquilinos; los inquilinos borrados o de prueba no cuentan). Nunca por remesa ni por recibo. Se cuenta antes de cada cobro de la cuota (remesa SEPA, Redsys) y cada mañana (`extra-units.daily`, 06:15), igual que los trasteros de más del Basic.

| Planes                                                   | Tramos (de serie)                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Basic y Starter (con el extra «Domiciliación SEPA», 9 €) | hasta 150: 9 €; de 151 a 200: 15 € (suplemento de 6 €); más de 200: sigue el último y se le recomienda el Pro                        |
| Pro y Administrador (incluida)                           | hasta 500: incluida; 501–1.000: +15 €; 1.001–1.500: +25 €; más: sigue el último y llega al super admin un aviso de «precio a medida» |

El suplemento es un extra interno de la plataforma («**Domiciliaciones adicionales**», `addon-sepa-mandates`): una línea más de la cuota por cualquier vía (con Stripe, una línea con su importe sobre el producto del extra, sin prorrateo), nunca con el cupón. Al llegar al 90 % de un tramo el propietario recibe un correo (tipo nuevo «Aviso de tramo de la domiciliación SEPA») y un aviso en su panel, una vez por tramo.

### Migración

- **`20270508100000_sepa_mandate_tiers`**: `subscription_addons.amount_bands`; en `tenant_subscriptions`, `sepa_tiers_since` (las que **ya existen quedan sin tramos**; las nuevas los llevan desde el alta y quien cambia de plan desde el cambio, por un disparador), `sepa_tier_bands`, `sepa_mandates_count`, `sepa_mandates_counted_at` y `sepa_tier_notices`; `platform_price_changes.sepa_bands` y el tipo `sepa_tiers`. Sin datos personales nuevos.
- El **bootstrap** crea el extra interno con los tramos de serie (si ya tiene tramos, no los toca).

### Pasos tras desplegar

1. **Panel admin → Catálogo y precios → Add-ons → «Domiciliaciones adicionales»**: revisar los tramos (hasta cuántos y el suplemento de cada uno). Cambiar los tramos vale para las cuentas nuevas: cada suscripción congela los suyos.
2. **Cuentas que ya tenían SEPA** (el extra o un plan Pro/Administrador): conservan su precio sin tramos (decisión 6). Si se quiere llevárselos, el botón del calendario en esa fila («Aplicar a los actuales») enseña cuántas cuentas pagarían suplemento y el MRR antes y después, y programa el cambio con **30 días de aviso** (correo y aviso en su panel con su derecho a darse de baja). Exentas y negocio propio, nunca. El texto del aviso conviene revisarlo con la asesoría, como el de los cambios de precio (§251).
3. **Textos de precios**: la web (portada, `/precios`, registro con `?plan=`, página de cobros), Suscripción y el simulador dicen ahora «Domiciliación SEPA como extra*» o «incluida hasta 500 clientes domiciliados*» con la nota al pie. Las cifras salen del catálogo.
4. **Correo saliente**: tipo nuevo «Aviso de tramo de la domiciliación SEPA» (suscripción) en «Remitente de la plataforma».

### Comprobar tras desplegar

1. Suscripción de un tenant con SEPA: «X clientes domiciliados · tramo hasta N · próximo cambio a partir de N+1» y, en Remesas SEPA, la misma línea.
2. Ficha de un tenant con SEPA (panel admin → Add-ons): el tramo y, al elegir «Domiciliación SEPA» para asignar o proponer, cuántos domiciliados tiene y en qué tramo caería.
3. Simulador: con «Clientes domiciliados» por encima de 150 (Starter con el extra) o de 500 (Pro), la línea «Domiciliaciones adicionales» y la nota.

## 254. Emails con comodines: un guion bajo permitía entrar en el área de clientes de otro inquilino (arreglo de seguridad)

Prisma convierte las comparaciones «sin distinguir mayúsculas» en un `ILIKE` sin escapar, así que en un email tecleado el guion bajo valía por cualquier carácter: pedir el enlace del área de clientes con `maria_lopez@…` encontraba la ficha de `maria.lopez@…` y el enlace se enviaba a la dirección tecleada. Detalle y alcance en `docs/AUDITORIA.md` → «Comodines en las comparaciones de texto».

**Sin migración y sin variables nuevas.** Redesplegar **api y worker** (comparten el código); la web no cambia.

### Pasos tras desplegar

1. **Cerrar las sesiones abiertas del área de clientes** (recomendado). Una sesión conseguida antes del arreglo sigue valiendo 48 horas (30 días si se pidió como app instalada, y se renueva sola al abrirla). Para cerrarlas todas de una vez (cada inquilino vuelve a entrar con su enlace o su contraseña; no cambia PIN ni contraseñas):

   ```sql
   UPDATE customers SET portal_session_version = portal_session_version + 1 WHERE deleted_at IS NULL;
   ```

   Para un solo inquilino: su ficha → «Acceso al portal» → «Cerrar sesiones del portal».

2. **Si hay indicios de que alguien entró en una ficha** (ver «Cómo saber si alguien lo aprovechó»): cerrar sus sesiones, quitarle la contraseña del área de clientes (ficha → «Acceso al portal» → desactivar), regenerar su PIN o QR en Accesos y avisarle.

### Comprobar tras desplegar

1. Área de clientes → pedir el enlace de acceso con la dirección de un inquilino escrita en mayúsculas: el correo llega a la dirección de la ficha y abre su área.
2. Lo mismo con una dirección inventada que cambie un punto o una letra por un guion bajo (`ana_garcia@…` en vez de `ana.garcia@…`): la pantalla responde igual y **no llega ningún correo a ninguna de las dos**.
3. Reserva online con esa dirección inventada: sigue en pantalla con su enlace de firma (es una persona nueva); con la dirección de verdad del inquilino, «Revisa tu email».
4. Inquilinos → buscar `_`: solo salen las fichas que llevan un guion bajo (antes salían todas).
5. Dos direcciones que solo se diferencian en un guion bajo pueden convivir: dos inquilinos, dos entradas de la lista de espera, dos trasteros `A_1` y `A-1`.

### Cómo saber si alguien lo aprovechó

**El área de clientes no deja rastro propio**: los correos con enlaces de acceso no se guardan a propósito (llevan un enlace que abre la cuenta) y la entrada no se anota en el registro. Lo que hay:

1. **Registro del proveedor de correo** (lo único que prueba un envío). En Brevo → Transaccional → Registros (o Resend → Emails), buscar los correos con asunto «Accede a tu cuenta de …» y «Restablece tu contraseña de …» (en inglés, «Sign in to your … account» y «Reset your … password») durante el tiempo que el proveedor los conserve. Antes del arreglo el correo se enviaba a la dirección tecleada **solo si casaba con una ficha**, así que cualquier destinatario que no sea, letra por letra, el email de un inquilino es un enlace entregado a otra persona. Para cruzar la lista de destinatarios con las fichas:

   ```sql
   -- Destinatarios (del registro del proveedor) que no son el email de ninguna ficha
   SELECT d.email
     FROM (VALUES ('destinatario1@ejemplo.com'), ('destinatario2@ejemplo.com')) AS d(email)
    WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE lower(btrim(c.email)) = lower(d.email));
   ```

   Lo que salga, si lleva un guion bajo, es un caso: la ficha afectada es la que casa con ese patrón (`SELECT id, tenant_id, email FROM customers WHERE email ILIKE 'la_direccion@…' AND deleted_at IS NULL`).

2. **Cambios hechos desde el área de clientes** (quedan en el registro de actividad del negocio). Quien entrara pudo cambiar el email de acceso por el suyo:

   ```sql
   SELECT a.occurred_at, t.slug, a.entity_id AS customer_id, a.action, a.changes
     FROM audit_logs a JOIN tenants t ON t.id = a.tenant_id
    WHERE a.action IN ('customer.email_changed_by_customer', 'payment_method.removed_by_customer',
                       'customer.preferences_changed_by_customer')
    ORDER BY a.occurred_at DESC;
   ```

3. **Fichas que pudieron cruzarse sin mala intención** (dos direcciones del mismo negocio «iguales por patrón»): entre ellas, el enlace, la reserva online, el correo entrante, la baja comercial o el anonimizado pudieron ir a la otra.

   ```sql
   SELECT t.slug, a.id AS ficha, a.email, b.id AS otra_ficha, b.email AS otro_email
     FROM customers a
     JOIN customers b ON b.tenant_id = a.tenant_id AND b.id <> a.id
     JOIN tenants t ON t.id = a.tenant_id
    WHERE a.deleted_at IS NULL AND b.deleted_at IS NULL
      AND a.email LIKE '%\_%' AND b.email ILIKE a.email AND lower(b.email) <> lower(a.email);
   ```

4. **Reservas online y contactos colgados de la ficha de otra dirección** (el contacto guarda la dirección tecleada):

   ```sql
   SELECT t.slug, l.id AS contacto, l.email AS tecleado, c.id AS ficha, c.email AS email_ficha,
          l.booked_at, l.converted_contract_id
     FROM leads l
     JOIN customers c ON c.id = l.converted_customer_id
     JOIN tenants t ON t.id = l.tenant_id
    WHERE l.email IS NOT NULL AND c.email IS NOT NULL
      AND lower(l.email) <> lower(c.email) AND c.email ILIKE l.email;
   ```

   Cada fila es una reserva o una conversión hecha con una dirección que no era la de esa ficha: revisar el contrato (`converted_contract_id`) con el negocio.

5. **Puertas abiertas con un comodín como tarjeta** (el registro de accesos guarda lo que mandó el lector):

   ```sql
   SELECT l.occurred_at, t.slug, l.device_id, l.customer_id, l.attempted_value
     FROM access_logs l JOIN tenants t ON t.id = l.tenant_id
    WHERE l.method = 'rfid' AND l.result = 'allowed'
      AND (l.attempted_value LIKE '%\%%' OR l.attempted_value LIKE '%\_%')
    ORDER BY l.occurred_at DESC;
   ```

6. **Correo entrante en el hilo de otro inquilino**: el mensaje no guarda el remitente; solo se ve en el registro de correo entrante del proveedor (remitentes con guion bajo que no son el email de ninguna ficha).

Las consultas se lanzan con el usuario propietario de la base de datos (el de `DATABASE_ADMIN_URL`): con el de la aplicación la RLS no deja ver varios negocios a la vez.

## 255. Comunicación del panel admin: arreglos (anuncios, bajas, novedades, banners y Correos enviados)

**Migraciones** (se aplican solas, en este orden): `20270509100000_announcement_recipients`, `20270509110000_platform_news_opt_out`, `20270509120000_product_update_highlight_views`, `20270509130000_banner_dismissals_admin_notification_reads` y `20270509140000_platform_email_log_rows`. Las tablas nuevas globales (`platform_announcement_recipients`, `platform_news_opt_outs`, `super_admin_notification_reads`) llevan `REVOKE` al rol de la aplicación; las de tenant (`product_update_highlight_views`, `platform_banner_dismissals`) llevan RLS.

**Api y worker juntos**: el procesador de la cola `email` (worker) reserva cada destinatario del anuncio y deja una sola fila por correo en «Correos enviados»; el resumen mensual de novedades corre en el worker y ahora va los días 2 a 5. Con la cola llena al desplegar, los trabajos antiguos (sin destinatario guardado ni clave de fila) se envían como antes.

**Lo que cambia para los usuarios**

- **Baja de novedades y ofertas por dirección**: quien se había dado de baja de los anuncios comerciales, quien apagó el resumen mensual en su perfil y quien marcó como spam un correo de TrasterOS quedan dados de baja de **todo** lo comercial de la plataforma (anuncios comerciales, resumen mensual, correos de retención y ofertas de extras). Las supresiones globales «solo comerciales» se borran: esas direcciones vuelven a recibir las campañas de los negocios de los que son inquilinos. Una queja de spam ya no la puede deshacer el super admin (400 `platform_news_spam_complaint`): solo el usuario desde Configuración → Perfil → Avisos.
- **Banners**: cada usuario verá **una vez más** los banners que ya había cerrado (el cierre pasa del navegador al servidor). Conviene revisar la lista antes del despliegue y apagar los que ya no hagan falta. Un banner guardado con «Activos» sigue llegando a los mismos negocios (la migración lo pasa a «Al día» + «Con un pago pendiente» + «Solo lectura»), y uno guardado con «En prueba» llega además a las pruebas vencidas sin pagar («Solo lectura»); sin situaciones marcadas ya no llega a los dados de baja. La cuenta de demostración nunca recibe banners. El crítico va siempre antes que un aviso o una información.
- **Novedades**: quien cerró la destacada actual en su navegador la verá una vez más. El servidor no deja programar en el pasado (el botón dice «Publicar ahora»).
- **Anuncios**: un anuncio que esté en «Enviando» al desplegar pasa a borrador con el aviso de revisar «Correos enviados» antes de reenviarlo. «Reenviar» va solo a los destinatarios con el envío fallido. Un público sin nadie a quien enviarlo da 400 en vez de quedar «Enviado · 0». La cuenta demo y las cuentas sin activar no reciben anuncios; las exentas solo lo comercial si se marca la casilla del segmento.
- **Correos enviados y el rol soporte**: las alertas al administrador (MRR, impagos, resumen semanal) solo las ve el superadmin; soporte no las tiene en la lista, el cuerpo, el CSV ni el filtro de tipos.
- **Notificaciones del super admin**: leídas por persona (cada contador empieza con lo que ya tenía leído) y borradas a los 180 días en la limpieza diaria.
- **Correos enviados**: un correo es una fila (los reintentos la actualizan); los reintentos ya guardados antes no se agrupan. Los correos a propietarios, a la asesoría, los informes programados y los vencimientos a direcciones externas pasan a Comunicaciones del tenant (ahí se ve si rebotan).
- **Nombre del remitente (`{tipo}`)**: hay tipos nuevos de correo (Anuncio, Correo de retención, Encuesta NPS, Propuesta, Comercial, Aviso al comercial, Tarjeta, Baja del plan, Tu plan) con su texto por defecto. Si se había personalizado el `{tipo}` de «Email directo y anuncios», hay que repetirlo en «Anuncio», «Correo de retención» y «Encuesta NPS» (panel admin → Correo saliente → Remitente de la plataforma).

**Qué comprobar tras desplegar**

1. Panel admin → Comunicación → Anuncios: el historial carga por páginas; un anuncio de prueba a un solo tenant propio sale y sus cifras dicen «1 correo · 1 entregado» al llegar el aviso del proveedor.
2. Configuración → Perfil → Avisos (en un negocio): aparece «Novedades y ofertas de TrasterOS» con su estado.
3. Banners: la lista sale en orden de nivel y avisa de los que están «Tapados por…»; cerrar uno en el panel del tenant enseña el siguiente.
4. Correos enviados: un correo reenviado sale con su remitente y su insignia «Reenvío»; el filtro «Marcó spam» funciona.
5. Que el worker arrancó con la versión nueva (Sistema y colas → latido del worker) antes del día 2 del mes (resumen de novedades).

**Decisiones del dueño** (2026-12-06): un anuncio por tenant aunque el email se repita; el correo directo a una cuenta sin activar no sale por defecto; los banners generales no llegan a los dados de baja y «Al día» va aparte de «pago pendiente». Quitar los bloqueos también en Brevo va en la PR de mejoras.

## 256. Comunicación del panel admin: mejoras (anuncios, novedades, banners y Correos enviados)

**Migraciones** (se aplican solas, en este orden): `20270510100000_announcement_origin` (`platform_announcements.origin`), `20270510120000_product_update_metrics_digest_runs` (`product_update_events` con RLS y `product_update_digest_runs` global con `REVOKE`), `20270510130000_banner_stats_service_status` (`platform_banners.source`/`service_incident_id`, `platform_service_status.show_banner` y `platform_banner_views` con RLS) y `20270510140000_email_delivery_health` (umbrales en `platform_email_settings`). Todas solo añaden.

**Api y worker juntos**: el worker lleva la tarea nueva `product-updates.orphan-images` (04:30 UTC: borra las capturas de novedades subidas y nunca guardadas) y el resumen mensual de novedades, que ahora deja él mismo el mes como hecho cuando sale entero y guarda cada envío en `product_update_digest_runs`. La limpieza diaria (`data-retention`) borra además los adjuntos del correo directo subidos y nunca enviados (`<tenant>/platform-messages/`, más de 24 h). Sin tareas nuevas en el API.

**Lo que cambia para los usuarios**

- **Banner automático de incidencia**: desde el despliegue, publicar «Funcionamiento degradado» o «Incidencia» en Estado del servicio enseña un banner a **todos los tenants, también a los dados de baja** (la demo nunca); la casilla «Avisar también con un banner» viene marcada. El degradado se puede cerrar, la incidencia no; «Todo funciona» lo retira. **Si hay una incidencia abierta al desplegar, su banner no sale hasta la siguiente publicación del estado** (volver a guardarla). Los paneles abiertos se enteran al momento por el canal en vivo; los que tengan la web anterior, al minuto.
- **Banners en solo lectura**: un negocio suspendido, en solo lectura o de baja ya puede cerrar, ver y pulsar los banners (antes daba error).
- **Cifras**: las de cada banner (vistos, cerrados, clics) y las de cada novedad (lectores, clics, «desde la novedad») empiezan en cero; las pruebas y contrataciones de extras de los 30 días siguientes a una novedad se calculan con lo que ya hay. «Desde la novedad» solo cuenta si el clic es anterior a la prueba o la contratación, y los usuarios sin la cuenta activada no cuentan como destinatarios posibles.
- **Resumen mensual de novedades**: el historial de envíos empieza vacío (los anteriores siguen en Correos enviados); los meses que la tarea antigua ya dio por hechos salen como «Enviado». Cada título del correo enlaza a su novedad (`/updates?n=…`).
- **Anuncios**: tres pestañas (Nuevo anuncio, Historial, Mensajes uno a uno). Los mensajes a tenants elegidos desde Tenants o Pruebas que ya estaban enviados pasan a «Mensajes uno a uno». Público por situación de cobro (también «En prueba»), forma de cobro y función.
- **Hora de España**: todo lo que se programa en el panel admin (anuncios, novedades, banners) se elige y se enseña en hora de España, también desde otra zona y el día del cambio de hora.
- **Salud de los correos**: si al desplegar la tasa de quejas ya pasa del 0,1 % (o la de rebotes del 3 %, o la de fallos del 5 %) con más de 50 correos en 30 días, sale un aviso en «Hoy» al momento; se puede apartar o subir el umbral en Correos enviados → Salud.
- **Desbloquear una dirección** quita también el bloqueo en Brevo con la `BREVO_API_KEY` que ya existe (sin ella, solo de nuestra lista, y se dice). `DELETE /admin/email-settings/suppressions/:id` responde ahora 200 con el resultado de Brevo.

**Qué comprobar tras desplegar**

1. **Brevo** (no se ha probado contra Brevo real): bloquea una dirección **propia** (por ejemplo, marca como spam un correo de prueba), ábrela en Correos enviados (`?address=`), pulsa «Desbloquear» y comprueba en Brevo → Contactos → Bloqueados que ya no está. El aviso debe decir «También se ha quitado en Brevo.» (o «Brevo no la tenía bloqueada.»); si dice «No se ha podido quitar en Brevo», revisar la clave y quitarla a mano.
2. **Estado del servicio**: publica un «Funcionamiento degradado» de prueba con un panel de tenant abierto: el banner aparece sin recargar; vuelve a «Todo funciona» y desaparece. En Banners sale como «Automático» y terminado, con sus cifras.
3. **Anuncios**: «Ver a quién» y «Enviarme una prueba» con un público pequeño; la prueba llega con «[Prueba]» y el pie de baja sin enlace. Tras un envío, «Destinatarios» lista a cada persona y «Ver el correo» abre Correos enviados filtrado.
4. **Novedades**: en «Resumen mensual por correo», «Vista previa», «A quién llega» (y su CSV completo) y el estado de la repetición automática. «Copiar el enlace» de una novedad publicada abre `/updates?n=…` resaltada.
5. **Correos enviados → Salud**: las tasas de 30 días por proveedor y por tipo; revisar si los umbrales por defecto valen.
6. Que el worker arrancó con la versión nueva (Sistema y colas → latido y la tarea `product-updates.orphan-images` en la lista).

**Decisiones del dueño** (2026-12-07): el banner de una incidencia llega también a los dados de baja; casilla «Avisar también con un banner» marcada por defecto; el degradado se cierra y la incidencia no. Umbrales 3 % rebotes, 0,1 % quejas, 5 % fallos desde 50 correos; un comercial no se reenvía a otra dirección; los tipos solo se marcan en rojo; la ficha solo enseña nuestro bloqueo. «Reanudar» solo sobre pendientes con más de 2 minutos en cola; pastilla «En prueba» en la situación de cobro; el pie de baja de la prueba sin enlace. **Pendientes de confirmar por el dueño** (cada una en su commit, se pueden quitar solas): «desde la novedad» solo con el clic anterior, sin activar fuera de los destinatarios posibles, CSV de «A quién llega» completo desde el servidor; la prueba del resumen va solo a quien la pide.

## 257. Trasteros cedidos: fianza informativa

**Migración** `20270511100000_unit_cession_deposit` (se aplica sola): cinco columnas nuevas en `unit_cessions` (importe, recibida, devuelta, importe devuelto y nota de la fianza) y un CHECK. Solo añade; las cesiones que ya hay quedan «Sin fianza». Sin variables nuevas ni tareas nuevas; basta con el API y la web (el worker no cambia).

**Lo que cambia**: al ceder un trastero se puede anotar la fianza (importe y «Ya la he recibido» con su fecha), editarla después desde la tarjeta de la cesión y, al terminar, marcarla devuelta (entera o una parte). La página **Cedidos** enseña arriba «Fianzas en tu poder» y «Pendientes de recibir», una línea con la fianza en cada cesión, un filtro por la fianza y las columnas en el CSV. Es solo informativo: **no crea cobros, facturas, movimientos de caja ni entra en Analítica, Fiscalidad ni la exportación de la asesoría**. «Pasar a contrato» con la fianza recibida la propone como fianza del contrato (sin marcarla cobrada) y la cesión la deja como devuelta con la nota «Pasa a la fianza del contrato». La exportación de datos del tenant gana las columnas de la fianza en la hoja «Cesiones».

**Qué comprobar tras desplegar**: en un negocio con «Trasteros cedidos» activado, ceder un trastero de prueba con una fianza pendiente, marcarla recibida desde la tarjeta, ver el resumen de Cedidos y terminar la cesión devolviendo una parte; después, en «Cesiones anteriores» de la ficha, la línea de la fianza.

## 258. Métricas: tarjeta «Este mes»

**Sin migración, sin variables nuevas ni tareas nuevas**; basta con el API y la web (el worker no cambia).

**Lo que cambia**: arriba en **Métricas** (portada del panel admin) sale la tarjeta **«Este mes»** con lo que toca cobrar a los tenants en el mes natural en curso (hora de España): **Esperado**, **Cobrado**, **En curso** (adeudos en una remesa SEPA sin confirmar y cobros con la tarjeta esperando al banco), **Pendiente** (con cuántos tenants y lo que ya venció este mes sin cobrar) y, aparte, **Vencido de meses anteriores**; una barra cobrado/en curso/pendiente, el desglose por forma de cobro (Stripe, remesa SEPA, tarjeta, a mano), el conmutador con/sin IVA y enlaces a Cobros pendientes y al Calendario de cobros. Endpoint nuevo `GET /admin/finance/this-month` (lectura para superadmin y soporte). No hay fórmula nueva: los cargos salen de la misma proyección que el calendario y la caja del mes de Finanzas (la deuda única de `computeSubscriptionDue`) y lo cobrado, de la misma regla que la caja del mes (la caja del mes pasa a leerlo del mismo método).

**Qué comprobar tras desplegar**: que **Esperado − Cobrado − En curso** de «Este mes» es lo que queda por cobrar en Finanzas → «Caja prevista» más lo que ya venció este mes, y que **Vencido de meses anteriores + lo vencido de este mes** es el total de **Cobros pendientes**. Con un tenant domiciliado en una remesa sin confirmar, que su cuota sale en «En curso» y no en «Pendiente».

## 259. Panel admin: una sola cifra de «cobrado»

**Sin migración, sin variables nuevas ni tareas nuevas**; basta con el API y la web (el worker no cambia).

**Lo que cambia**: «cobrado» (lo que los tenants pagan por la suscripción y los extras) se calculaba de dos formas según la pantalla. Ahora hay una sola definición, en todo el panel: **cobrado = lo cobrado en el periodo por la fecha de cobro**, **devuelto = lo devuelto en el periodo por la fecha de la devolución** y **cobrado neto = cobrado − devuelto**, siempre **sin cuentas exentas** (tampoco el negocio propio). Lo devuelto se enseña en su propia línea («Devuelto: −79,00 €») en el Calendario de cobros, «Hoy» (debajo de «Cobrado 7 días» cuando hay devoluciones), Finanzas (KPI, caja del mes, cada forma de cobro, gráfica, CSV y PDF), Métricas (periodo, gráfica de ingresos y CSV), «Este mes» y el informe mensual.

**Qué cifras se mueven en producción y por qué** (para que no sorprenda):

1. **Calendario de cobros y «Cobrado 7 días» de «Hoy»** bajan si alguna cuenta **exenta** (el negocio propio) tiene pagos: antes contaban; ahora no. Los adeudos SEPA **rechazados al presentar la remesa** ya no restan como «Devuelto» (no llegaron a cobrarse) y salen en el calendario como «Adeudo SEPA rechazado al presentar la remesa» (fallido), no como devueltos.
2. **Finanzas → Cobrado neto, caja del mes y cada forma de cobro**, **Métricas → Cobrado neto e Ingresos por mes**, **objetivo de cobro** y **«Este mes»**: una devolución resta en el mes en que se hizo, no en el mes del cobro. Un pago de noviembre devuelto en diciembre: noviembre sube (vuelve a contar entero) y diciembre baja. En un mes con devoluciones de cobros antiguos el neto puede ser menor (incluso negativo en una forma de cobro).
3. **Métricas → Ingresos por mes y periodo** dejan fuera las cuentas exentas (antes las contaban).
4. **«Este mes»**: «Cobrado» es ahora el bruto del mes (la barra y el porcentaje van sobre él) y debajo sale «Devuelto» y «Cobrado neto»; «Esperado» = cobrado bruto + en curso + pendiente.
5. La **serie por forma de cobro** de Métricas y los **ingresos del margen** de Finanzas usan la misma regla.

No cambian: el estado de cuenta y la ficha de negocio de cada tenant (totales de toda su vida, iguales con las dos reglas), el análisis de reintentos, la actividad de «Hoy», las comisiones de los comerciales y la exportación para la asesoría (que tiene su propio libro).

**Qué comprobar tras desplegar**: con el mismo periodo, que el «Cobrado neto» del Calendario (`pastDays` hasta el día 1) coincide con la caja del mes de Finanzas, «Este mes» y el mes en curso de Métricas, y que «Devuelto» es la suma de las devoluciones y adeudos devueltos de esos días. Si hay negocio propio con pagos, que no aparece en el Calendario.

## 260. Casos de éxito en trasteros.pro (PR 1)

> Número reservado tras el §259 de la PR #1090 (abierta al escribir esto). Si se fusiona antes otra con el §260, renumerar.

**Migración** `20270512100000_success_stories` (se aplica sola): dos tablas globales nuevas con `REVOKE` para el rol de la app (`platform_success_stories` y `platform_success_story_slug_redirects`) y el caso **GUÁRDALO en borrador** (`/casos-de-exito/guardalobox`, si no existe ya esa dirección). Sin variables nuevas ni tareas nuevas; basta con el API y la web (el worker no cambia). No se ve nada en la web hasta publicar un caso: sin casos publicados, `/casos-de-exito` da 404 y el enlace del menú («Recursos → Casos de éxito») y del pie no salen.

**Lo que cambia**: panel admin → Plataforma → **Casos de éxito** (leer: superadmin y soporte; escribir y publicar: superadmin; el comercial no entra). Cada caso tiene datos (nombre, dirección, localidad, n.º de trasteros, resumen, web del cliente, logo y portada), hasta 4 cifras destacadas, 7 bloques activables y ordenables (diseño del centro, reservas online, accesos, facturas y contratos, impagos, ocupación y tiempo ahorrado, este con la tabla «antes / con TrasterOS»), imágenes por bloque con texto alternativo y pie, SEO e imagen para redes, vista previa con enlace de 30 minutos y publicar/despublicar. No se publica (ni se guarda un caso ya publicado) con un bloque activo vacío, una imagen sin texto alternativo o un hueco `[cifra]` sin rellenar en un bloque activo, en el resumen o en las cifras destacadas. Al final de cada caso hay un formulario propio («Quiero algo así para mi centro») que entra en **Leads** con el origen **«Caso de éxito»** y la campaña `caso-<dirección>`, avisa como el formulario de contacto y manda copia al buzón configurado en Web de TrasterOS si lo hay. Los casos publicados entran en el `sitemap.xml` (listado y cada caso, con su fecha de cambio). El listado, el menú y el pie guardan la lista 60 segundos (como el blog): tras publicar o despublicar, tardan hasta un minuto en cambiar; la página del caso cambia al momento. Si el pie de la web ya se guardó desde el panel, el enlace «Casos de éxito» no se añade solo: ponerlo a mano en Web de TrasterOS → Pie de la web (columna Recursos, `/casos-de-exito`).

**Lo que tiene que hacer el dueño antes de publicar GUÁRDALO**:

1. **Revisar cada frase** de los 7 bloques: son textos provisionales escritos a partir de lo que hace TrasterOS, en tercera persona y sin citas. Quitar o reescribir lo que no sea cierto para GUÁRDALO (por ejemplo, si no usa el control de accesos o la domiciliación, apagar o cambiar ese bloque). GUÁRDALO se presenta como un cliente más: no decir ni insinuar que es del dueño de la plataforma.
2. **Rellenar los huecos `[cifra]`** con cifras reales (o borrar la cifra del bloque): reservas online, facturas al mes sin intervención, cobro en plazo, ocupación y horas ahorradas; y las tres cifras destacadas de la cabecera. Mientras quede uno en un bloque activo, ese bloque (y por tanto el caso) no se publica. Las cifras calculadas con los datos del centro llegan con la PR 2.
3. **Rellenar la localidad y el número de trasteros** (vienen vacíos a propósito).
4. **Subir el logo, la portada y las fotos o capturas** de cada bloque, con su texto alternativo. Fotos del centro sin personas ni matrículas; **capturas siempre de la cuenta demo** (datos inventados), nunca de inquilinos reales.
5. La tabla de tiempos del bloque «Menos horas de gestión» viene vacía: añadir las tareas con los minutos al mes antes y ahora (estimación del propio centro) o dejar el bloque sin tabla.
6. Revisar el título y la descripción para Google, abrir **Vista previa** y, cuando esté bien, **Publicar**.

**Qué comprobar tras desplegar**: que en Casos de éxito sale GUÁRDALO en borrador con «cosas por resolver»; publicar un caso de prueba con un bloque completo y ver `/casos-de-exito`, el caso, el enlace en Recursos y la entrada en `sitemap.xml`; enviar el formulario del caso y ver el lead con origen «Caso de éxito» en Leads; despublicarlo y comprobar que `/casos-de-exito` vuelve a dar 404.

## 261. Casos de éxito en trasteros.pro (PR 2: cifras del centro, portada, funcionalidades y medición)

> Va después de la PR 1 (§260). Si se renumera aquel, este va justo detrás.

**Migración** `20270513100000_success_stories_metrics` (se aplica sola): en `platform_success_stories`, `tenant_id` (FK a `tenants`, SET NULL), `featured_on_home` (índice único parcial: un caso a la vez), `computed_metrics` (jsonb, último cálculo) y `metrics_as_of` (fecha de los datos de las cifras calculadas publicadas); tabla global nueva **`platform_success_story_stats`** (REVOKE para el rol de la app; recuento por caso y día de visitas y clics, sin datos de quien visita). Sin variables nuevas ni tareas nuevas; API y web (el worker no cambia).

**Lo que cambia**:

- **Cifras con los datos del centro** (editor del caso, solo superadmin; soporte las ve): se vincula el caso a un tenant y «Calcular con los datos del centro» propone, con las definiciones que ya usa la aplicación, la ocupación de hoy y la de hace 12 meses (Analítica → Ocupación y su histórico mes a mes), los trasteros y locales, el % de altas de 12 meses que salieron de una reserva online, el % de altas con el acceso emitido solo, las facturas al mes emitidas sin intervención, el % de facturas cobradas en plazo y el % de lo cobrado por pasarela o domiciliación. Cada cifra lleva su definición. Calcular **no publica nada**: el dueño elige cuáles publicar y dónde (cifra destacada, nueva o sustituyendo una, o cifra de un bloque, que rellena su hueco `[cifra]` conservando lo que mide). Las publicadas quedan **fijadas** con la fecha de sus datos («datos de diciembre de 2026», visible en la página) y solo cambian con «Recalcular las publicadas»; si se cambia una a mano, deja de ser calculada. Solo se guardan agregados (porcentajes, recuentos y la base sobre la que salen). Queda en el registro de acciones del panel admin (`admin.platform.success_story_tenant_linked`, `…_metrics_calculated`, `…_metrics_applied`, `…_metrics_recalculated`).
- **Franja en la portada**: casilla «Destacar en la portada» en el caso (uno a la vez; marcar uno quita el anterior). Sale entre los testimonios y «Cómo funciona», solo mientras el caso está publicado.
- **Recuadro «Así lo usa…»** en cada `/funcionalidades/...` que enlace un bloque activo de un caso publicado (nombre del caso, la primera frase del resultado del bloque y enlace a ese bloque).
- **Medición del caso**: visitas (una por navegador cada 30 minutos) y clics en «Pide una demo», «Prueba gratis» y «Visitar su web», sin contar al equipo, a quien elige «Solo necesarias» ni a robots (como los clics del blog). Tarjeta **«Resultados»** en el editor (30/90 días/todo): visitas, clics, formularios enviados y los leads con la campaña del caso, con cuántos crearon cuenta («En prueba») o pagan («Cliente»), con el criterio de Leads → Resultados. «Prueba gratis» y «Pide una demo» dejan el caso como origen de la visita si no traía otro. Evento de GA4 `success_story_click` (solo con «Aceptar todas»).

**Qué comprobar tras desplegar**: vincular GUÁRDALO a su tenant, calcular y revisar que las cifras cuadran con Analítica del propio GUÁRDALO (ocupación de hoy con Analítica → Ocupación); publicar alguna y ver la fecha de los datos en el caso; marcar «Destacar en la portada» y ver la franja (tarda hasta un minuto, como el listado); abrir `/funcionalidades/reserva-online` con el caso publicado y ver el recuadro; abrir el caso desde un navegador que no sea del equipo (o una ventana privada aceptando las cookies) y ver la visita en «Resultados» al día siguiente de haberlo publicado.

**Para el dueño**: revisar las definiciones antes de publicar una cifra calculada (sobre todo «cobro automático», que cuenta lo que entra por pasarela o domiciliación SEPA: un pago online con Redsys sin tarjeta guardada entra como cobro registrado y no suma) y decidir qué caso destacar en la portada.

## 262. Panel admin: arreglos de Correos automáticos, Encuestas NPS y Guías de ayuda

PR de la segunda revisión de «Comunicación» del panel admin (la #1092 usa §261). **Aplicar api y worker juntos** (el worker gana una tarea y las tres migraciones tocan tablas que usan los dos).

**Migraciones** (aditivas, se aplican solas y en este orden):

1. `20270514100000_lifecycle_emails_review`: interruptores por tipo, episodios de los avisos de la prueba y de lo que ya se envió.
2. `20270514110000_nps_comun2`: `platform_nps_responses.queued_at` (relleno para las encuestas ya enviadas, que no se reenvían).
3. `20270514120000_help_topic_original_hash`: `platform_help_topics.original_hash` (aviso de que la aplicación corrigió el texto original).

**Qué cambia en cada pantalla**

- **Correos automáticos**: ya no hay plantilla «Pago pendiente» (`past_due`): sus textos pasan a Recordatorios de impago y, si había filas guardadas, se migran. Vista previa con el mismo render que el envío, aviso de variables desconocidas (400 `unknown_variables`), `{empresa}` y demás textos del tenant escapados como texto, un interruptor por tipo, «Ver lo que saldría» (`POST …/run/preview`) y «Enviar los pendientes ahora» con confirmación. Los avisos de la prueba salen una vez por episodio. Las cuentas sin activar solo reciben «activa tu cuenta» y ya no se usa el email de facturación como respaldo para ellas.
- **Encuestas NPS**: «Reanudar envío» si se corta, el comentario se conserva al reenviar la respuesta, la página pública distingue enlace inválido, cerrada y error, recuento previo igual al envío, registro de acciones y aviso al super admin con notas de 0 a 6 (también en «Hoy»).
- **Guías de ayuda**: 48 guías (22 nuevas), el «?» de la cabecera cubre las 137 pantallas, buscador por principio de palabra y plurales, imagen comprobada al subir (400 `file_not_uploaded`), edición simultánea detectada (409 `help_topic_changed`), orden visible con flechas y vista previa «como la verá el tenant».

**Avisos antes de desplegar**

- **Interruptor general de Correos automáticos**: ahora apaga también la suspensión, el plan gratuito y las cuentas sin activar (antes solo algunos tipos). **Comprobar en Panel admin → Comunicación → Correos automáticos que está encendido en producción**; si estaba apagado, tras desplegar no saldrá ninguno de esos avisos.
- **La encuesta NPS pasa a contar como correo comercial**: respeta la baja de «novedades y ofertas» (y a quien marcó spam), lleva enlace de baja de un clic, deja fuera las cuentas **exentas** (casilla para incluirlas), los dados de baja y las pruebas terminadas sin pagar; la demo nunca. Cuentas que antes recibían la encuesta pueden dejar de recibirla.
- **Tarea nueva del worker**: `help-topics.orphan-images` (a diario) borra las imágenes de guías subidas hace más de 24 h y nunca guardadas.

**El dueño debe revisar** las 22 guías nuevas antes de darlas por buenas (tono y afirmaciones legales: desistimiento, requerimiento de 15 días, expedientes de impago, trasteros cedidos, protección de datos). Están redactadas con lo que hace el código hoy; se pueden ocultar desde Guías de ayuda.

**Qué comprobar tras desplegar**: crear una encuesta de prueba y abrir su enlace `/nps/<token>`; ver la vista previa de un correo automático; abrir `/help` y el «?» en varias pantallas; en `/admin/today` que no hay avisos NPS duplicados.

## 263. Panel admin: mejoras de Correos automáticos, Encuestas NPS y Guías de ayuda

> Va después de los arreglos (§262). Api y worker juntos; las tres migraciones se aplican solas.

- `20270515100000_email_template_versions`: tabla global (REVOKE) con el historial de versiones de las plantillas de correo (restaurar solo superadmin).
- `20270515110000_nps_mejoras`: `platform_nps_surveys.reminder_days`/`continuous`; `platform_nps_responses.round`/`reminded_at`/`followup_id` (FK a `tenant_followups`, SET NULL); el índice único pasa a (encuesta, usuario, ronda).
- `20270515120000_help_misses`: tabla global `platform_help_misses` (REVOKE; sin tenant ni usuario) con las búsquedas de guías sin resultado.

**Qué cambia**: Correos automáticos gana el mapa de correos (interruptor, último envío, dónde se edita), «Enviarme una prueba», vista previa con datos de un tenant real, aviso de enlaces rotos al guardar (400 `broken_links`) e historial de versiones. NPS gana «Crear seguimiento» en notas 0-6, recordatorio único (`reminderDays`), encuesta continua opcional (cron `platform-nps.daily`, 10:15 Madrid, API) y respuesta de un clic desde el correo (`?s=N`, la nota se registra con un POST). Guías: «Cobros y facturas» se divide en «Cobros» y «Facturas y fiscalidad», herramienta `search_help` del asistente, tarjeta de búsquedas sin resultado en `/admin/help-topics` y «?» sin guía que lleva a `/help?from=`.

**Qué comprobar tras desplegar**: abrir el mapa en Correos automáticos y mandarse una prueba; abrir una encuesta NPS de prueba y pulsar un número del correo; en `/admin/help-topics` ver la tarjeta de búsquedas sin resultado; preguntar al asistente por una guía. **Con la asesoría**: revisar los textos de las guías que tocan lo legal (desistimiento, requerimiento de 15 días, expedientes de impago).

## 264. Cada usuario elige sus avisos del móvil

PR 1 de los avisos configurables (la 2 añade Telegram). §263 es la PR de mejoras de Comunicación.

**Migración** `20270516100000_user_notification_prefs` (se aplica sola): `users.notification_prefs`. Api y worker juntos.

**Lo que cambia**: en Configuración → Perfil → Avisos, cada usuario marca qué grupos de avisos quiere en el móvil u ordenador. Sin tocar nada le llega lo mismo que antes. Tres grupos son nuevos y empiezan apagados: «Contratos firmados», «Pagos y facturas vencidas» y «Problemas de facturación» (los dos últimos solo para quien ve facturas). La campana no se filtra; además gana el aviso «Contrato firmado».

**Qué comprobar**: con los avisos activados en un móvil, marcar «Contratos firmados» y firmar un contrato de prueba. Requiere las claves `VAPID_*` (§36).

## 265. Avisos por Telegram

PR 2 de los avisos configurables (va después de la de §264).

**Migración** `20270517100000_telegram_alerts` (se aplica sola): `tenants.telegram_enabled/telegram_detail`, tablas `platform_telegram_settings` y `telegram_chats`, y añade la función `telegram_alerts` a los planes Pro y Administrador. Api y worker juntos (el worker es quien envía).

**Pasos tras desplegar** (una vez):

1. En Telegram, hablar con **@BotFather** → `/newbot` → elegir nombre y usuario.
2. En el mismo BotFather, `/setjoingroups` → **Enable** (para poder añadirlo al grupo del equipo).
3. Pegar el token en **Panel admin → Plataforma → Bot de Telegram**. Si sale un aviso sobre la dirección, revisar que `API_BASE_URL` sea la pública con https (`https://api.trasteros.pro`).
4. Revisar en `/admin/addons` el precio del extra «Avisos por Telegram» (se siembra a 5 €/mes) para los planes que no lo incluyen.

**Qué comprobar**: en una cuenta Pro, Configuración → Avisos por Telegram → encender; en Perfil → Avisos → «Conectar Telegram»; crear una incidencia y ver que llega.

**Asesoría**: Telegram pasa a recibir datos de inquilinos (nombres en los avisos). Añadirlo como destinatario en la política de privacidad. Cada negocio puede quitar los detalles de los mensajes.

## 266. Arreglos de Web, Blog, Páginas legales, Correo saliente y avisos

Arreglos de la revisión del submenú Plataforma, de Telegram y del push.

**Migraciones** `20270518110000_platform_blog_fixes`, `20270518120000_platform_legal_fixes` y `20270518130000_email_outbound_fixes` (se aplican solas). La de correo borra los registros sobrantes de `platform_email_settings` y deja el más antiguo, que es el que se venía usando. Api, worker y web juntos. Sin variables nuevas.

**Pasos tras desplegar**:

1. Si se usa Resend, añadir a su webhook los eventos `email.complained` y `email.suppressed`.
2. **Panel admin → Plataforma → Páginas legales**: si privacidad o cookies ya estaban guardadas, la web no cambia sola. Cargar el texto de serie desde el aviso, revisarlo (nombra Google Analytics, el origen de la visita y Telegram) y guardar. La línea del Delegado de Protección de Datos se ha quitado del texto de serie: si hay uno, añadirla a mano.
3. Si la imagen para redes de la web es WebP, volver a subirla en PNG o JPG.

**Cambios que se van a notar**:

- Las cuentas sin aceptación de términos registrada (creadas desde el panel o antiguas) verán el aviso al entrar el propietario. No bloquea el panel.
- Cambiar la contraseña o cerrar las demás sesiones desconecta Telegram: hay que volver a conectarlo. Cambiar el bot en el panel admin desconecta a todos (pide confirmación).
- Algunos usuarios con un rol a medida dejan de recibir avisos de cosas que no pueden ver.
- Una tarea nueva del worker **borra las imágenes del texto del blog de TrasterOS que no se usan en ninguna parte y tienen más de 30 días**. Una usada solo fuera de la aplicación (pegada en un correo externo) también se borra.
- Un dominio de correo sin autenticar en un proveedor se envía por el otro si ese sí lo tiene.
- Si en Portainer `VAPID_SUBJECT` acaba en `.local`, se usa `mailto:info@trasteros.pro`.

**Qué comprobar**: enviar el correo de prueba de «Correo saliente»; con el bot real, convertir un grupo conectado en supergrupo y ver que los avisos siguen llegando.

**Asesoría**: revisar los textos nuevos de privacidad y cookies (duraciones, base jurídica, Google Ireland y Telegram como destinatarios, transferencias fuera del EEE).

## 267. Mejoras de Plataforma (web, blog, legales, correo) y de los avisos

Va después de §266.

**Migraciones** `20270519100000_push_device_user_agent`, `20270519110000_email_provider_retry`, `20270519130000_platform_blog_versions` y `20270519140000_platform_contact_spam` (se aplican solas). Api, worker y web juntos. Sin variables nuevas; la publicación inmediata usa `INTERNAL_API_TOKEN` (§26), también ahora para las webs de los negocios (antes pedía `REVALIDATE_SECRET`, que el compose no pasa).

**Avisos (equipo de cada negocio)**: en Configuración → Perfil → Avisos se puede agrupar los avisos y poner horas de silencio (apagado de inicio; las alarmas se saltan ambos), enviarse una prueba, ver y quitar dispositivos, activar el resumen diario por Telegram y usar `/hoy` en el bot. **Llegan avisos nuevos sin tocar nada**: desistimientos, lista de espera y respuestas de contactos.

**Correo**: tarea horaria `email-watch.check` que avisa de dominios sin autenticar, claves rechazadas, pocos créditos en Brevo o avisos de entrega que no llegan. La primera pasada avisará de lo que ya esté mal. Un correo rechazado por culpa del proveedor se reenvía una vez por el otro (no los de cuenta ni los de dominios propios).

**Legales**: «Quién ha aceptado» con recordatorio y CSV, y aviso si se usa un servicio que los textos no nombran.

**Blog**: comprobación antes de publicar (bloquea huecos sin rellenar, imágenes sin dirección y bloques mal escritos), historial de versiones (empieza vacío) y cifras de Google por entrada si SEO Avanzado ya las descarga.

**Web de TrasterOS**: un solo «Guardar» y antispam en contacto, demo y calculadora. Lo sospechoso no se pierde: queda en «Apartados como spam» con «No es spam».

**Qué comprobar**: guardar un texto de la portada y verlo cambiado al recargar la web; enviar el formulario de contacto como lo haría un cliente y ver que llega; «Enviarme una prueba» de avisos en el móvil; `/hoy` en el bot; el correo de prueba hasta que marque «Entregado».

## 268. Arreglos de Asistente IA, IA de WhatsApp y Alertas al admin

Va después de §267.

**Migraciones** `20270520100000_ai_limits_cost`, `20270520110000_whatsapp_ai_fixes` y `20270520120000_alerts_fixes` (se aplican solas). Las dos últimas dejan un solo registro en `platform_whatsapp_ai_settings` (el último que se tocó) y en `platform_alert_settings` (el que tiene email). Api, worker y web juntos. Variable nueva, opcional: `RETENTION_AI_USAGE_DAYS` (760). `AI_PROVIDER` y `AI_MODEL` ya no tienen valor por defecto.

**ANTES de desplegar**: comprobar que hay clave de IA, en **Panel admin → Asistente IA** o con las dos variables `AI_PROVIDER=anthropic` y `ANTHROPIC_API_KEY` en Portainer (la clave sin el `AI_PROVIDER` no vale). Sin ella la IA deja de responder a todos los negocios sin clave propia (503 `ai_not_configured`); antes contestaba el simulador, con datos inventados.

**Tras desplegar**:

1. **Asistente IA**: «Probar conexión», y revisar si algún 0 guardado en «Consultas al mes» o en el chat de la web era intencionado (0 bloquea; vacío es sin tope). Los 0 de los topes diarios pasan solos a vacío.
2. **IA de WhatsApp**: pulsar «Probar».
3. **Alertas al admin**: comprobar que hay un email puesto y activar los avisos en el móvil (Notificaciones).

**Avisos que se van a notar**:

- Gasto de IA: sale del aviso diario y llega aparte (80 %, superado y previsión). Si el umbral ya está superado, llega en la primera hora.
- IA de WhatsApp caída: aviso en el panel y el móvil del super admin; la conversación pasa a una persona y, si falla la clave de un negocio, se le avisa a él. También al 80 % y al agotar las respuestas del mes (campana, móvil, Telegram y correo a los propietarios).
- Worker parado: el aviso sale del API; sin email en Alertas va a los super admins.
- Un correo o chat de avisos que falla crea una notificación con el motivo, y los avisos por chat se reintentan. Un problema de correo saliente abierto se recuerda cada 7 días.
- El gasto de IA que se ve baja (la caché se cobra a su tarifa y WhatsApp va aparte), aunque ahora se apuntan llamadas que no constaban.
- Un negocio suspendido o de baja ya no responde por WhatsApp con IA.

## 269. Mejoras de Asistente IA, IA de WhatsApp y Alertas al admin

Va después de §268.

**Migraciones** `20270521100000_ai_cost_cap_models`, `20270521110000_whatsapp_ai_improvements`, `20270521120000_admin_alerts_improvements` y `20270521130000_single_usd_eur_rate` (se aplican solas). Api, worker y web juntos. Sin variables nuevas.

**Nace apagado o vacío** (hay que encenderlo a mano):

- **Asistente IA**: tope de gasto del mes (vacío = sin tope; 0 = la IA de la plataforma bloqueada) y modelo propio para el área de clientes y para las redacciones (vacío = el general).
- **IA de WhatsApp → Ajustes**: proveedor de respaldo, precio por millón de tokens de modelos sin precio conocido y «Avisarme cuando un negocio llegue al 80 % o al 100 %».
- **Alertas al admin**: horas de silencio, avisos de «resuelto» y avisos de negocio al momento. La tabla «aviso × canal» nace con todo marcado: llega lo mismo que antes.

**Nace encendido** (avisos de que algo está roto): si el Asistente IA o la IA de WhatsApp dejan de responder, llega por campana, móvil, correo y chat y sale en «Hoy». Si en WhatsApp contesta el respaldo, el aviso lo dice así y vuelve a avisar si también cae.

**Tras desplegar** (nada obligatorio):

1. **Alertas al admin**: pulsar «Probar todos».
2. **Finanzas**: revisar el cambio dólar-euro (0,92 de serie). Es el único: lo usan el margen, el Asistente IA y la IA de WhatsApp.
3. **IA de WhatsApp**: configurar el respaldo si se quiere y probarlo con «Probar».

El primer aviso diario y semanal no traen comparación (aún no hay una foto anterior).

## 270. Paquetes de respuestas de IA (WhatsApp y chat de la web) y límite de WhatsApp por plan

Va después de §269.

**Migración** `20270522100000_ai_reply_packs` (se aplica sola; solo columnas nuevas). Api, worker y web juntos. Sin variables nuevas.

**Qué aparece al desplegar**: el arranque crea dos extras nuevos en **Panel admin → Extras** (si ya existen, no los toca):

- «Respuestas de WhatsApp ampliadas»: +500 respuestas al mes de la IA de WhatsApp, 15 €.
- «Chat de la web ampliado»: +500 respuestas al mes del chat con IA de la web, 15 €.

Son paquetes mensuales de precio fijo, como «IA ampliada»: se contratan en Configuración → Suscripción (el negocio) o se asignan desde su ficha, admiten varias unidades y se cobran por la misma vía que cualquier extra. Los precios son provisionales: **revisar el precio y las respuestas de cada uno en Extras** antes de anunciarlos (lo que suma un extra no se puede cambiar cuando ya lo tiene algún negocio; el precio sí, y quien lo tiene conserva el suyo).

**Cómo queda el límite de cada negocio** (la misma regla en las tres IA):

- Límite = el propio del negocio, o el de su plan, o el general; **más** lo que suman sus paquetes activos × unidades.
- **Vacío = sin tope**: un paquete no cambia nada y no se le ofrece.
- **0 = bloqueado**, pero un paquete suma sobre ese 0: el negocio tiene justo lo que ha comprado. Para bloquear del todo a un negocio que tiene un paquete hay que suspendérselo o quitárselo.
- Un paquete suspendido (por impago) o quitado deja de sumar ese mismo momento.
- Quien responde siempre con su propia clave no ve los paquetes (no le aportarían nada); tampoco quien no tiene WhatsApp Business (paquete de WhatsApp) o el asistente IA (paquete del chat de la web, que es lo que exige el chat).

**Límite de WhatsApp por plan**: en **IA de WhatsApp → Ajustes → Respuestas al mes por plan**. Nace vacío: todos siguen con el general, nada cambia al desplegar.

**Lo que ve el negocio**: junto a «X de Y respuestas este mes» (Configuración → WhatsApp y Configuración → Asistente IA → Chat con IA en tu web) hay un recuadro para ampliar, destacado desde el 80 %; los avisos del 80 % y del 100 % (campana, móvil y, en WhatsApp, correo) proponen el paquete y enlazan a contratarlo. Nada se contrata solo. Quien ya tiene un paquete y quiere más unidades lo pide a soporte (la cantidad se cambia en su ficha → Extras → Editar).

**Qué comprobar**: en Extras, los dos paquetes; en la ficha de un negocio con WhatsApp, asignarle uno y ver que su límite sube igual en su ficha, en IA de WhatsApp → Negocios y en su Configuración → WhatsApp; en IA de WhatsApp → Consumo y coste → «Margen del extra de WhatsApp», las cifras de los paquetes.

**Pendiente**: el negocio no puede subir él mismo las unidades de un paquete que ya tiene; y si deja de tener WhatsApp Business o el asistente, su paquete no se da de baja solo (igual que «IA ampliada»).

## 271. Resumen: orden de los pasos manuales de §266–§270

Un solo redespliegue (api, worker y web juntos) aplica todas las migraciones: #1101, #1102 y #1103 están fusionadas. El detalle está en cada apartado.

**Antes de desplegar**

1. Comprobar que hay **clave de IA**: Panel admin → Asistente IA, o `AI_PROVIDER=anthropic` **y** `ANTHROPIC_API_KEY` en Portainer (§268). Sin ella la IA deja de responder.

**Después de desplegar**

2. Resend (si se usa): añadir al webhook los eventos `email.complained` y `email.suppressed` (§266).
3. Páginas legales: cargar, revisar y guardar los textos nuevos de privacidad y cookies (§266).
4. Correo saliente: enviar la prueba y esperar a «Entregado» (§266–§267).
5. Asistente IA → «Probar conexión» y revisar los límites a 0; IA de WhatsApp → «Probar» (§268).
6. Alertas al admin: comprobar que hay un email, activar el push en el móvil y pulsar «Probar todos» (§268–§269).
7. Finanzas: revisar el cambio dólar-euro; decidir si se encienden el tope de gasto, el proveedor de respaldo, las horas de silencio, «resuelto» y los avisos de negocio al momento (§269).
8. Extras: **revisar precio y respuestas** de «Respuestas de WhatsApp ampliadas» y «Chat de la web ampliado» antes de anunciarlos (§270).

## 272. Arreglos de Seguridad, Eventos de seguridad, Registro de acciones e Impersonaciones

Va después de §271.

**Antes de desplegar**: `ALLOWED_ORIGINS` o `WEB_BASE_URL` tienen que incluir **exactamente** la dirección desde la que se usa el panel admin (protocolo, dominio y puerto). Renovar y cerrar la sesión del panel comprueban el origen: si no coincide, 403 `origin_not_allowed` y no se puede renovar la sesión.

**Migraciones** (se aplican solas): `20270523100000_security_events_coverage`, `20270523110000_super_admin_audit_fixes`, `20270523120000_impersonation_owner_notice`. Api, worker y web juntos. Sin variables nuevas.

**La migración borra datos**: quita del registro de acciones los textos personales (emails, destinatarios, motivos, notas) de los tenants que **ya** estaban anonimizados, conservando acción, autor y fecha. También deja las IP bloqueadas en su forma canónica y, si dos quedan iguales, conserva la que dura más. Si hace falta lo anterior, copia de seguridad antes.

**Lo que se notará**:

- El despliegue ya **no reactiva** la cuenta inicial de super admin si se desactivó. `BOOTSTRAP_SUPERADMIN_EMAIL` se pasa a minúsculas: si la cuenta se creó con mayúsculas (no podía entrar), se crea la de minúsculas.
- El rol **soporte** ve y exporta en el Registro de acciones **solo lo suyo**. El historial de cada tenant y «Hecho hoy» le siguen enseñando lo de otras personas (sin IP).
- Las exportaciones y consultas sensibles quedan anotadas; si no se pueden anotar, no se entregan (503 `audit_unavailable`). Si el registro falla, llega un aviso al panel y al móvil.
- Activar la verificación en dos pasos cierra las demás sesiones; regenerar los códigos pide la contraseña; bloquear un email cierra sus sesiones.
- Los fallos de entrada del área de clientes, de la verificación en dos pasos o el PIN de un equipo y las claves de API no válidas dejan evento y cuentan para las alertas.
- En una **sesión de soporte** no se ven PIN, QR, tarjetas ni enlaces de acceso, y con cambios no se crean accesos, no se abren puertas, no se generan enlaces de firma o pago, no se aceptan propuestas de cuota ni se aplican cupones. La cuenta de demostración de los comerciales abierta con cambios queda fuera de estos bloqueos nuevos.
- El propietario recibe un aviso con texto fijo (sin el motivo, que pasa a ser una nota interna) y una notificación en la campana.
- Salir, cerrar sesión en el panel admin, cerrar una sesión propia, cambiar la contraseña, un refresh reutilizado, desactivar o cambiar de rol cortan las sesiones de soporte abiertas de ese super admin.

**Qué comprobar**: entrar al panel admin con la verificación en dos pasos y recargar la página (la sesión se renueva); «Seguridad» → la gráfica de entradas la cuenta; «Eventos» y «Registro de acciones» filtrando «Desde» y «Hasta» el día de hoy; impersonar en solo lectura y abrir Accesos (los códigos salen ocultos).

**Pendiente**: las pantallas no se han probado en un navegador. La lista de lo prohibido durante una impersonación es por rutas: una ruta nueva que cree accesos hay que añadirla en `common/guards/impersonation.guard.ts`.

## 273. Mejoras de Seguridad, Registro de acciones e Impersonaciones

Va después de §272.

**Migraciones** (se aplican solas): `20270524100000_security_block_history`, `20270524110000_account_notices`. Solo tablas y columnas nuevas. Api, worker y web juntos. Sin variables nuevas.

**Nace apagado** (nada corta el acceso ni avisa de más hasta encenderlo):

- **Bloqueo automático de IP reincidentes**: Panel admin → Seguridad → «Bloqueo automático». De serie, 30 fallos en una hora y 24 horas de bloqueo. No bloquea redes internas, una IP desde la que haya entrado un super admin en los últimos 30 días, una compartida por 3 o más usuarios en 7 días ni una desbloqueada a mano en los últimos 7 días. Un super admin que falle muchas veces desde una red desde la que nunca ha entrado puede quedar bloqueado: se deshace desde otra red.
- **Aviso de acciones delicadas de otras personas** (anonimizar, vaciar, cambiar roles, quitar la verificación en dos pasos, descargas de datos): cada superadmin lo enciende en su menú de usuario → Seguridad (2FA) → «Avisos de tu cuenta».

**Lo que se notará**:

- **Avisos de tu cuenta**, siempre encendidos (campana, móvil y correo): entrada desde un dispositivo o una IP nuevos, contraseña o verificación en dos pasos cambiadas, código de recuperación usado y cambios que otra persona haga en tu acceso. Con IP dinámica (red móvil) habrá avisos al cambiar de red. La primera entrada tras desplegar compara con las sesiones de los últimos 30 días.
- El **rol soporte** ya puede impersonar, solo en solo lectura y con motivo. En solo lectura ve lo mismo que el propietario salvo códigos, tarjetas, enlaces secretos y los **documentos de identidad de los inquilinos**: salen enmascarados (`***` y los 4 últimos, como en el panel admin), también dentro de textos y exportaciones, y no puede descargar los documentos subidos ni los PDF que los llevan (contrato, anexo, factura, mandato SEPA y depósito de la fianza).
- El propietario tiene **Configuración → Accesos del soporte**, también con las sesiones anteriores (sin motivo, IP ni nombre de quien entró). El correo y la campana de «ha entrado el soporte» llevan ahí.
- **Cortar todas** las sesiones de soporte en Panel admin → Impersonaciones.
- El Registro de acciones enseña **antes y después** en los ajustes y el nombre de lo afectado.
- Eventos de seguridad: vistas «Por IP» y «Por email», y **historial de bloqueos** en Seguridad.

**Para quien programa** (sustituye lo que decía §272): lo que el soporte puede cambiar es una lista cerrada, `apps/api/src/common/impersonation/support-write-routes.ts`. Una ruta de escritura nueva sin clasificar se rechaza y hace fallar `support-write-routes.spec.ts`. Una acción delicada nueva se añade en `account-notices.rules.ts`.

**Tampoco con cambios** una sesión de soporte puede: firmar un contrato, cambiar a dónde va el dinero (IBAN de transferencia y de propietarios, acreedor SEPA, Redsys, GoCardless, Stripe Connect y proveedor de tarjeta), subir, cambiar o revocar el certificado de la AEAT, descargar todos los datos (exportación del negocio y exportación RGPD de un inquilino, esta tampoco en solo lectura) ni anonimizar o fusionar inquilinos (la fusión no se puede deshacer). La cuenta demo de los comerciales, abierta con cambios, queda fuera. Los envíos programados a correos externos siguen permitidos.

**Límites del enmascarado**: oculta los documentos guardados (fichas, personas autorizadas y facturas) y cualquier DNI o NIE válido. Un pasaporte o CIF que ya no esté guardado y solo siga escrito en un texto antiguo se ve. No se mira dentro de imágenes ni de ficheros que no se bloquean (fotos de incidencias o de inspección, informes generados).

**Qué comprobar**: encender lo que se quiera; entrar al panel desde otro navegador (llega el aviso); entrar en solo lectura en un tenant y verlo en su Configuración → Accesos del soporte.

**Pendiente**: las pantallas no se han probado en un navegador. No hay cierre de la sesión de soporte por inactividad (caduca a la hora y se puede cortar).

## 274. Arreglos de Super admins, Sistema y colas, Estado del servicio y Limpieza de webhooks

Va después de §273.

**Migraciones** (se aplican solas): `20270525100000_super_admin_invitations`, `20270525110000_cron_run_results`, `20270525120000_service_status_one_open`, `20270525130000_webhooks_review`. La última crea índices en `webhook_deliveries` sin `CONCURRENTLY`: con una tabla muy grande, la escritura de envíos espera unos segundos. Api, worker y web **juntos**. Sin variables nuevas (`WEBHOOK_DELIVERIES_RETENTION_DAYS` por debajo de 7 se sube a 7).

**Antes de desplegar** (opcional): la migración de invitaciones deja «pendientes» las cuentas invitadas que nunca han entrado (siempre queda otro superadmin activo). Para ver las que nunca han entrado:

```sql
SELECT email, role, created_at FROM super_admins WHERE is_active AND last_login_at IS NULL;
```

**Compose**: el API gana healthcheck (`docker-compose.portainer.yml` y `.prod.yml`; se aplica al actualizar el stack). En producción, el worker se cierra solo si su proceso lleva 5 minutos colgado y Docker lo levanta.

### Comando de rescate de super admin

Si nadie puede entrar al panel. Solo en el servidor: Portainer → contenedor `api` → Console.

```
node dist/scripts/rescue-superadmin.js --list
node dist/scripts/rescue-superadmin.js --email tu@correo.com --reactivate --make-superadmin --reset-2fa --reset-password
```

- `--reactivate`: activa la cuenta (también una invitación sin aceptar).
- `--make-superadmin`: le devuelve el rol (no vale para comerciales).
- `--reset-2fa`: quita la verificación en dos pasos.
- `--reset-password`: escribe en pantalla un enlace de un uso (1 hora) para elegir contraseña.

Se usan solo las que hagan falta. Cierra las sesiones de la cuenta, queda en el Registro de acciones y avisa en el panel.

### Lo que se notará

- **Super admins**: una cuenta invitada (también de comercial) no está activa hasta que elige su contraseña; el enlace dura 7 días y se puede reenviar o cancelar. Otro superadmin puede restablecerle la verificación en dos pasos. Al desactivar una cuenta se pregunta a quién pasar su trabajo pendiente y se ofrece quitar su email de Alertas al admin; al reactivarla, su contraseña anterior ya no vale. `bootstrap` no crea la cuenta inicial con una `BOOTSTRAP_SUPERADMIN_PASSWORD` de menos de 8 caracteres.
- **Reintentar en bloque**: pide confirmación y solo relanza lo fallado en las últimas 24 horas. Los correos, mensajes a inquilinos, automatizaciones, acciones de impago y cobros automáticos **caducan a las 48 horas**: si el worker pasa más de dos días parado, o una de esas colas se deja pausada, lo acumulado se descarta (queda anotado) en vez de salir de golpe. Facturación, PDF, Veri\*Factu, webhooks e informes no caducan.
- **Avisos nuevos**: tarea programada que falla o se pierde, cola pausada o atascada, Redis al 80 %, MinIO sin respuesta y worker reiniciándose. Pueden salir los primeros días por tareas que ya fallaban sin que nadie lo viera. Si el despliegue pisa la hora de una tarea diaria, saldrá como perdida.
- **Estado del servicio**: confirmación antes de publicar, «Resuelto» visible 12 horas en Soporte, una sola incidencia abierta y el banner de la incidencia en curso no se puede borrar.
- **Webhooks**: 5 intentos en unos 15 minutos; una redirección o un 410 no se reintentan (un receptor que respondiera así fallará al primer intento); lo atascado en «Pendiente» se reenvía y a las 24 horas queda fallido. Máximo 20 activos por negocio y direcciones nuevas solo `https://`. Al renovar el secreto, durante 24 horas va además `X-Storageos-Signature-Previous`. La limpieza nocturna pasa a las 04:30 UTC y avisa si falla. Anonimizar borra el contenido de sus envíos.

**Qué comprobar**: Panel admin → Sistema y colas (las cuatro tarjetas en verde y las tareas sin fallos); invitar una cuenta de prueba y cancelarla; tener a mano el comando de rescate.

**Pendiente**: las pantallas no se han probado en un navegador. No se vigila el disco.

## 275. Mejoras de Super admins, Sistema y colas, Estado del servicio y Webhooks

Cuatro ramas de mejoras (sobre los arreglos de §274) integradas en una sola PR. Cuatro migraciones aditivas, en este orden: `20270526100000_super_admin_owner_email_change`, `20270526110000_system_maintenance_cron_history`, `20270526120000_service_status_features` y `20270526130000_webhooks_improvements`. Se aplican solas. **Api, worker y web juntos**: la web anterior no manda la contraseña que ahora piden las altas y reactivaciones de super admins, y el worker lleva la vigilancia y los reintentos de webhooks nuevos. Sin variables nuevas.

### Super admins

- Ficha de cada cuenta (último uso, 2FA, sesiones, IP y últimas acciones). Cambiar un email envía un enlace a la dirección nueva (24 h, un uso) y un aviso a la actual; hasta confirmarlo se entra con el de siempre.
- Hace falta tu contraseña para crear una cuenta (también comerciales), reactivar, ascender a superadmin, cambiar un email y fijar la cuenta propietaria.
- **Cuenta propietaria**: nadie más puede desactivarla, cambiarle rol, email o 2FA. Al desplegar queda marcada sola si solo hay un superadmin activo; con varios, aviso en «Super admins» y botón «Hacer la mía propietaria». **Tras desplegar, comprobar en Super admins que la propietaria es la correcta.**
- Comandos de rescate nuevos (Portainer → contenedor `api` → Console):

```
node dist/scripts/rescue-superadmin.js --list                       # dice cuál es PROPIETARIA
node dist/scripts/rescue-superadmin.js --email tu@correo.com --set-owner
node dist/scripts/rescue-superadmin.js --email otro@correo.com --remove-owner
```

`--set-owner` exige que la cuenta quede como superadmin activo (se combina con `--reactivate --make-superadmin --reset-2fa --reset-password`). La propietaria nunca se puede desactivar desde el panel; el comando sí puede con ella.

### Sistema y colas

- Las últimas 15 ejecuciones de cada tarea, colas con su problema a la vista, aviso de «no para de crecer», barra de memoria de Redis, un solo aviso por causa (Redis lleno, tareas perdidas por un proceso parado) y las 14 colas y 132 tareas con nombre en español (`ADMIN_CRON_INFO`: toda `@Cron` nueva debe añadirse allí; una prueba falla si no).
- **Modo mantenimiento** (superadmin, 5–240 minutos): mientras dura, la vigilancia no avisa ni abre ni cierra problemas. Úsalo antes de un despliegue. Al terminar, la primera pasada avisa de lo que siga mal («Tras el mantenimiento, hay que revisar el sistema»), incluidas las tareas que no llegaron a ejecutarse.

### Estado del servicio

- **`/estado` es una página pública** (sin indexar) con estado, cronología, mantenimientos y 90 días; lo que se escriba en Estado del servicio pasa a ser público (sin nombres de negocios). Aviso en `/login` si hay incidencia o mantenimiento. Las incidencias resueltas antes de este cambio no se publican.
- Cronología con notas, «Corregir las horas», casilla «Avisar también por correo a N propietarios» (solo al abrir y resolver, desmarcada cada vez), tarjeta en «Hoy» y confirmación con vista previa del banner.
- **Mantenimientos programados**: banner antes y durante, aviso en Soporte y en `/estado`; desaparecen solos. No envían correos.

### Webhooks

- Panel admin → «Webhooks de los tenants» (`/admin/webhooks`; la ruta vieja redirige) con pestañas Salud y Limpieza (plazo editable 7–3650 días, solo superadmin).
- **Pausa automática**: un webhook con 5 o más fallos y 23 h sin entregas correctas se pausa y avisa en la campana; se reactiva solo cuando una prueba sale bien. Los avisos que le llegan pausado quedan guardados como fallidos.
- **Reintentos repartidos en 24 h** (7 intentos: 1 min, 5 min, 30 min, 2 h, 6 h, 15 h). **Los envíos ya encolados al desplegar conservan la política antigua.** «Reintentar todos los fallidos» por tandas de 500.
- Reparto justo entre negocios (turno según lo que cada uno ya tiene esperando); concurrencia 10. La vigilancia de Sistema cuenta también los trabajos con turno (`system-watch-queues.ts`).

**Qué comprobar**: Sistema y colas con todo en verde, un mantenimiento de prueba de 15 minutos y terminarlo, `/estado` sin sesión, Webhooks → Salud, y la cuenta propietaria.

**Pendiente**: las pantallas no se han probado en un navegador. No se vigila el disco. La página `/estado` vive en el mismo servidor: si cae entero, tampoco carga.

## 276. No se vuelve a alquilar un trastero con el acceso anterior aún en un terminal

Sin migración. Con terminales que validan sin conexión (Dahua), si al terminar un contrato el terminal no responde, el PIN o la tarjeta del inquilino anterior se quedaba en él. Además, esos accesos **no se reintentaban nunca**: el repaso de cada 15 minutos solo volvía a quitar los caducados, no los revocados.

- **Reintento**: `access.sweep` (cada 15 min) vuelve a intentar quitar todo lo que no debería estar en un terminal (revocado, caducado o fuera del alcance de la credencial). Solo terminales activos y lo que llegó de verdad al terminal.
- **Bloqueo**: mientras en un terminal siga el acceso de quien tuvo el trastero (en su cerradura o en una puerta del local), no se crea ni se firma un contrato de ese trastero ni se traslada a él otro inquilino (409 `unit_access_revocation_pending`). Lo que quede del propio inquilino no bloquea. La reserva online salta esos trasteros y coge otro libre del mismo tamaño.
- **Panel**: la ficha del trastero lo avisa con «Reintentar» y «Marcar como quitado» (con motivo, queda en el registro de actividad). Si el terminal se ha sustituido o el acceso se borró desde su pantalla, se marca a mano.
- **Sin cambios** para los terminales que validan en la nube (HTTP): sin conexión no abren, así que no hay nada pendiente.

**Tras desplegar**: nada que hacer. Si había accesos atascados de antes, el primer repaso los intentará quitar; los que sigan sin poder quitarse saldrán en la ficha de su trastero.

## 277. Entradas relacionadas elegidas a mano en el blog de TrasterOS

Migración `20270527100000_platform_blog_related` (`platform_blog_posts.related_post_ids`, vacío por defecto). En el editor (Panel admin → Plataforma → Blog de TrasterOS) se eligen hasta 3 entradas relacionadas, en orden; salen al final de la entrada. Solo se enseñan las publicadas. Si no se elige ninguna (o ninguna de las elegidas está publicada), salen las 3 últimas publicadas, como hasta ahora. Una entrada no puede ser relacionada de sí misma (400 `related_post_self`) y, al borrar una entrada, desaparece de las que la tenían como relacionada.

**Tras desplegar**: nada; las entradas actuales siguen enseñando las 3 últimas hasta que se elijan.

## 278. Importar entradas de blog por CSV o Excel

Sin migración. Un importador nuevo, igual para el blog de cada negocio (Web Premium, Configuración → Blog → «Importar») y para el de trasteros.pro (Panel admin → Plataforma → Blog de TrasterOS → «Importar», solo superadmin).

- **Columnas**: título y contenido obligatorios (el contenido en Markdown, como en el editor); opcionales resumen, dirección, categorías (separadas por comas, como mucho 3), autor, título y descripción para Google y texto alternativo de la portada. Plantilla en CSV y Excel desde la misma pantalla.
- **Todo entra en borrador y sin portada**: la foto se sube después en el editor de cada entrada, antes de publicarla. No hay columna de estado ni de fecha.
- **Las repetidas se saltan siempre**: una fila cuya dirección (o, si no la lleva, su título) ya es de otra entrada, o se repite en el mismo fichero. No se ofrece «Crear igualmente».
- **Ficheros más grandes en todas las importaciones**: las rutas de importación aceptaban como mucho 100 KB y un fichero algo mayor daba error 413; ahora hasta 8 MB (`common/http/import-file-body.ts`). Vale también para inquilinos, trasteros, contratos y el resto.

**Tras desplegar**: si el proxy (NPM) del API tiene un límite de tamaño propio menor de 8 MB, súbelo (con 6 MB ya configurados por los extractos bancarios, §246, los ficheros de importación de más de 6 MB se cortarían ahí).

## 279. Soporte del panel admin: arreglos

Migración `20270528100000_support_admin_fixes` (`support_tickets.waiting_since` y el motivo de cierre `resolved`). Se aplica sola.

- **Correos**: la respuesta del soporte llega entera (antes, 140 caracteres); en los correos directos las respuestas siguientes llegan a quien contestó (o a los propietarios); los correos de cierre no invitan a responder.
- **Respuestas por correo**: un remitente que no es usuario del negocio, o una respuesta a un ticket cerrado hace demasiado, queda como nota interna con aviso al soporte. Una respuesta a un ticket cerrado reciente lo reabre.
- **Resueltos**: se cierran solos a los 7 días sin movimiento. **La primera pasada cierra los resueltos antiguos.**
- **Anonimizar un negocio** vacía ahora los asuntos y mensajes de sus tickets y sus «Mensajes de TrasterOS». No es retroactivo con los ya anonimizados.

## 280. Soporte del panel admin: mejoras

Migración `20270529100000_support_admin_improvements`. Va después de §279.

- **Bandeja por vistas** (Me toca, Míos, Sin asignar, Esperando al cliente, Pospuestos, Terminados) con plazo a la vista. Los plazos, también en «Hoy», son **horas laborables** (lunes a viernes de 9 a 18, hora de España): urgente 2 h, alta 4 h, normal 9 h, baja 18 h. No se descuentan festivos.
- **Ficha**: responder y resolver, borrador guardado, aviso de quién más responde (en Redis), datos del negocio, borrador con IA (usa la clave de la plataforma; manda la conversación del ticket al proveedor de IA), respuestas guardadas con temas, posponer, unir duplicados y enlazar con una incidencia para responder a todos.
- **Valoración desde el correo**: los correos de resuelto y cerrado llevan un enlace firmado a `/support-rating/<token>` (firmado con una clave derivada de `MASTER_ENCRYPTION_KEY`).

**Tras desplegar**: nada que configurar. La IA necesita la clave de la plataforma ya puesta en Panel admin → Asistente IA.

## 281. «Hoy» del panel admin: arreglos

Sin migración. Va después de §280.

- **Tickets**: salen también los «En curso» sin contestar; urgen con menos de 2 h **laborables**; apartar uno en «Hoy» lo pospone también en Soporte.
- **Leads**: los prospectos de los comerciales dejan de salir como «sin atender» (se ven en Carteras); un lead nuevo ya no puede quedarse fuera por el límite de la lista.
- **Sin duplicados**: un impago sale una vez, en «Pagos pendientes», con su último rechazo.
- **Nuevo apartado**: pruebas terminadas sin pagar, con los días hasta la suspensión.
- **Apartados**: se quitan solos al resolverse el aviso (la primera vez desaparecerán los ya resueltos) y tienen «Deshacer».
- Tareas programadas que fallan (no solo las que no se ejecutan), «hoy/mañana» por días de calendario, confirmaciones en cobrar, suspender, ampliar y recordar.

**Tras desplegar**: nada que configurar.

## 282. «Hoy» del panel admin: mejoras

Migración `20270530100000_today_improvements`. Va después de §281.

- **Pruebas sin pagar** con «Escribir» y «Reabrir la prueba»; prospectos de los comerciales resumidos en una línea.
- **Apartar con motivo** y **encargar** cualquier aviso a una persona.
- **Tickets**: responder y resolver, y respuestas guardadas, sin salir de «Hoy».
- **Avisos inmediatos** también de tickets fuera de plazo, cobros rechazados, IA con fallos y último día de una remesa SEPA.
- **Pestaña «Por tenant»**, colas agrupadas por motivo y **tendencia** diaria en Actividad (empieza a dibujarse a los dos días).
- **Resumen diario** personal por correo o campana/móvil, a la hora que elija cada uno (apagado hasta que se active). No hay Telegram personal.

**Tras desplegar**: nada obligatorio. El worker o el API ejecutan `today-tools.hourly` cada hora.

## 283. SEO de las webs de los negocios: datos estructurados

Sin migración ni variables nuevas. En el JSON-LD de las webs de los negocios: el teléfono va en formato internacional (`+34…`), `priceRange` con punto decimal (`€36.30-€102.85`) y las portadas de los artículos que salen en la portada llevan texto alternativo (el propio de la portada o el título). **Tras desplegar**: nada. Lo que sigue pendiente es de datos de cada negocio, no de código: guardar las coordenadas del local (sin ellas no sale `geo`), unificar precio, horario y estado del local en todas las páginas, y redirigir el `www` del dominio en Nginx Proxy Manager.

## 284. SEO local: perfiles de la web y avisos en «Conviene revisar»

Sin migración ni variables nuevas. **Perfiles**: en Configuración → Web → «SEO de la web», «Tus perfiles en Internet» (hasta 8 direcciones https: ficha de Google, Instagram, Facebook…); salen como `sameAs` en los datos estructurados de la organización de la portada. Se guardan dentro de los ajustes SEO que ya existían. **Avisos** nuevos en el inicio de Configuración → «Conviene revisar»: local sin coordenadas, sin horario o con la fecha de apertura vencida y aún en «próxima apertura»; preguntas frecuentes escritas en inglés (se ven así en la web en español); y páginas de zona con la presentación casi igual (se compara el texto propio, sin el nombre del lugar; umbral 50 % de grupos de tres palabras en común). **Tras desplegar**: nada. Los avisos aparecen solos a los propietarios y gestores que pueden abrir cada página.

Lo que NO cambia a propósito: el sitemap sigue sin versión inglesa de las páginas de zona y del blog (el texto lo escribe el negocio en español), y las páginas de zona siguen indexándose solo con 120 palabras propias.

## 285. SEO de trasteros.pro: datos de la empresa en los datos estructurados

Sin migración ni variables nuevas. El nodo `Organization` de trasteros.pro sale ahora siempre con razón social, NIF (`taxID`) y dirección postal; si en el panel admin (Facturación SaaS o pie de la web) no hay dirección o razón social, se usan los de la empresa de la declaración responsable de Veri\*Factu (Urbanbox Soluciones SL, Mislata), que ya son públicos. Lo que se ponga en el panel sigue mandando. **Tras desplegar**: nada. Para que además salgan los perfiles (`sameAs`), rellenar las redes en Panel admin → Web de TrasterOS → Pie de la web.

## 286. Web de los negocios: tamaños reales de los trasteros

Sin migración ni variables nuevas. Un tipo de trastero («Pequeño») puede tener trasteros de distintos m²: antes la web enseñaba una sola fila con los m² medios y el precio del más barato, y la reserva asignaba ese trastero, así que el visitante podía recibir uno de otro tamaño. Ahora la portada, las fichas, `/precios`, el blog, las landings de promoción, la calculadora y la reserva sacan **una fila por cada m² del tipo** (con su precio «desde» y sus plazas), y reservar un tamaño asigna el trastero más barato **de esos m²**. Los enlaces de reserva llevan `areaM2` además de `unitTypeId`; los enlaces antiguos (solo el tipo) siguen funcionando y asignan el más barato del tipo. El asistente de WhatsApp y el chat de la web numeran cada tamaño (`L1-T2`, …) y reservan ese tamaño. La lista de espera sigue siendo por tipo. **Tras desplegar**: nada obligatorio; un negocio con un solo tamaño por tipo ve la web igual que antes.

## 287. Área de clientes: revisión de Contratos y Facturas

Migración `20270601100000_portal_contracts_fixes` (se aplica sola). Sin variables nuevas.

Arreglos: una factura anulada ya no sale como pendiente; las ofertas para quedarse nunca suben la cuota, devuelven el descuento anterior al caducar y solo se aceptan con la baja en curso; la baja desde el área de clientes se pide como mucho a **6 meses vista**, se puede alargar sin nuevo preaviso y, al cancelarla, vuelven las subidas anunciadas que se habían saltado; la fianza sin cobrar ya no sale como retenida; contratos anteriores visibles; confirmación de la tarjeta (3-D Secure) al pagar con Stripe; poder pagar con otra tarjeta teniendo una guardada en Redsys; PDF en iPhone; abonos, retención y devoluciones explicados.

**Cambia cómo se cobra el seguro que pone o quita el inquilino** (decisión del dueño): se cobra desde el día en que lo pone (si el periodo ya está facturado sale una factura por los días que quedan) y al quitarlo sigue cubierto hasta el final de lo facturado o del mes. El equipo recibe un aviso de cada cambio. Lo que cambia el equipo desde el panel se comporta como antes.

**Tras desplegar**: nada obligatorio. Si hay ofertas de retención pendientes creadas antes, las que no mejoren el descuento actual se enseñan con la cuota de ahora.

## §288. Área de clientes: diez mejoras en Contratos y Facturas (2026-12-16)

Va después de §287. Dos migraciones aditivas que se aplican solas: `20270601110000_advance_payments` (`invoices.advance_expires_at`) y `20270601120000_invoice_offline_choice` (`invoices.offline_payment_method`). Api, worker y web juntos.

Qué gana el inquilino: ficha de cada contrato, lo que le va a pasar antes de confirmar la baja, liquidación de la fianza en los contratos anteriores, pagar 3, 6 o 12 meses por adelantado, elegir qué facturas paga, añadir la tarjeta y pagar en un paso, ver la forma de pago que dijo que usaría (con el IBAN), «Comprobando tu pago» al volver del banco, pedir la renovación, recibo en PDF de cada pago y filtros de facturas.

Cómo se comporta:

- **Pagar por adelantado** solo sale si el negocio cobra online. Crea un borrador que no cuenta como deuda ni se lista; se convierte en factura al cobrarse y, si no se paga en 2 horas, se descarta.
- **Renovar** es una petición: el equipo recibe el aviso y envía la oferta.
- El **IBAN del negocio** se ve en pantalla en el área de clientes cuando el inquilino elige transferencia (antes solo iba por correo).

**Tras desplegar**: nada obligatorio.

## §289. Analítica de las webs de los negocios: permiso por categorías y comercio electrónico (2026-12-16)

Va después de §288. Sin migración. Api, worker y web juntos. Guía completa en `docs/ANALITICA.md`.

Cambia el aviso de cookies (analítica y publicidad por separado), se añade Consent Mode v2 y los eventos de GA4 pasan a los nombres recomendados, con importes. `payment_completed` pasa a ser `purchase` y las devoluciones mandan `refund`.

**Tras desplegar, en cada negocio con GA4**:

1. Marcar `purchase` y `generate_lead` como eventos clave en GA4 y desmarcar `payment_completed`.
2. Comprobar que está puesta la clave de Measurement Protocol (Configuración → Marca y SEO). Sin ella no hay `refund`, y `purchase` depende de que el cliente vuelva a la web.
3. Si se van a importar conversiones a Google Ads, dejar vacía la acción de conversión en Marketing → Canales → Google Ads.
4. Revisar con la asesoría los textos de cookies y privacidad; si el negocio los tiene escritos a mano, actualizarlos.

Los visitantes que habían aceptado las cookies verán el aviso otra vez.

## §290. Google Tag Manager y pantalla «Analítica y publicidad» (2026-12-16)

Va después de §289. Migración `20270606100000_tenant_web_analytics` (seis columnas en `tenants`, con los valores de ahora). Api, worker y web juntos.

Nada cambia hasta que un negocio escribe su contenedor. El ID de medición y la clave de Measurement Protocol pasan de Marca y SEO a **Configuración → Integraciones → Analítica y publicidad**, con sus valores.

El soporte, entrando en una cuenta con cambios, no puede poner un contenedor (ejecuta código en la web del negocio); quitarlo y los demás ajustes, sí.

La CSP de la web admite además el modo de vista previa de GTM (`tagmanager.google.com`, fuentes de Google).

Pasos para conectar un contenedor: `docs/ANALITICA.md` → «Instalar el contenedor».

## §291. Área de clientes: arreglos de Accesos, Mensajes e Incidencias (2026-12-16)

Va después de §290. Migración `20270607100000_access_pass_window` (`access_credentials.first_used_at`). Api, worker y web juntos.

Cambios que se notan:

- Un pase de un solo uso (visita, nocturno) vale en todas sus puertas durante 30 minutos desde el primer uso.
- Al terminar uno de varios contratos, los códigos dejan de abrir ese trastero. Al firmar o pagar otro, los que abrían todo lo suyo lo abren también.
- El pase nocturno solo se vende en locales con horario de cierre, y caduca al terminar ese horario.
- Correo nuevo «Novedades de sus incidencias», activado por defecto (Configuración → Correo).
- En producción, una puerta sin cerradura conectada deja de ofrecerse en el área de clientes.

Los códigos que ya abrían un trastero que se dejó antes de este despliegue no cambian solos. Para verlos:

```sql
SELECT DISTINCT c.tenant_id, c.id, c.customer_id
FROM access_credentials c
JOIN contracts k ON k.customer_id = c.customer_id AND k.status IN ('ended','cancelled')
  AND k.unit_id = ANY(c.allowed_unit_ids)
WHERE c.status IN ('active','suspended')
  AND NOT EXISTS (
    SELECT 1 FROM contracts v
    WHERE v.customer_id = c.customer_id AND v.unit_id = k.unit_id
      AND v.status IN ('active','ending') AND v.deleted_at IS NULL
  );
```

Se arreglan revocando ese acceso desde la ficha del inquilino y creando otro.

## §292. Área de clientes: mejoras de Accesos, Mensajes e Incidencias (2026-12-16)

Migración `20270608100000_portal_improvements` (solo columnas nuevas; se aplica sola). Api, worker y web juntos.

- **Accesos**: pases de visita para hoy o hasta 14 días, con franja; accesos adicionales con horario y caducidad; historial con el nombre del código, si se abrió desde el móvil y el motivo de la denegación; aviso opcional en el móvil al usarse un código suyo; botón «No puedo entrar» (incidencia urgente; en 30 minutos se suma a la misma).
- **Mensajes**: horario de atención y «Visto»; «Preguntar esto a una persona» desde el asistente; el asistente conoce local, horarios, próximo cargo y estado del acceso.
- **Incidencias**: conversación con fotos, reapertura durante 15 días, fecha prevista, aviso al pasar a «En curso» y al contestar, y aviso general a los inquilinos del local. Las de agua, cerradura y acceso que reporta el inquilino entran como de gravedad alta.

Para el equipo: en la incidencia hay «Que lo lea el inquilino» al comentar, y en «Editar» la fecha prevista y el aviso a todo el local.

## §293. Área de clientes: arreglos de Contratar, Cambio, Tu local, Mis datos e Inicio (2026-12-16)

Sin migración. Api, worker y web juntos.

Lo que cambia para el negocio:

- **Contratar desde el área de clientes**: un solo trastero reservado sin pagar a la vez; no se puede con facturas vencidas (salvo plan de pagos al día); el equipo recibe el aviso de «reserva» y el inquilino puede anular la suya.
- **Lista de espera**: el trastero guardado se contrata también desde el área.
- **Mis datos**: no se pueden dejar en blanco los datos de facturación ya puestos; cada cambio queda en el registro y avisa al equipo; al cambiar el documento, la identidad deja de estar verificada; no se puede borrar el DNI con el que se verificó.
- **Cambio de trastero**: solo entre iguales (trastero o vivienda), sin fecha posterior a la baja, y el inquilino puede anular su solicitud (estado «Anulada por el inquilino»).
- **Tu local**: sin teléfono ni email propios, se enseñan los del negocio (Configuración → Tu negocio).

## §294. Área de clientes: mejoras de Cambio, Contratar, Tu local y Mis datos (2026-12-16)

Migración `20270609100000_portal_unit_improvements` (columnas nuevas; se aplica sola). Api, worker y web juntos.

- **Cambio de trastero**: comparación con el actual, coste estimado de los días que quedan de mes, plano del trastero y **propuesta de cuota** desde Cambios de trastero («Proponer»): el inquilino la recibe por correo y la acepta o rechaza antes del traslado. El traslado lo sigue haciendo el equipo.
- **Contratar**: trasteros agrupados por tamaño con precio «desde», filtros, fotos del local, plano, elección de la fecha de inicio (hasta 60 días) y enlace a la reserva online para quien ya no tiene ninguno. Las fotos de cada trastero siguen siendo solo del panel.
- **Tu local**: «Abierto ahora», en qué planta está su trastero y **normas del local** (Locales → Ajustes → Cómo llegar).
- **Mis datos**: aviso de lo que falta para facturar, email de facturación para empresas, foto de documentos con la cámara y descarga de sus datos.

## §295. Gateway de accesos: la parte de la nube (2026-12-17)

Migración `20270610100000_access_gateway`: tablas `gateways`, `access_controllers` y `access_orders` (RLS) y columnas en `access_credentials`, `access_devices` y `access_logs`. Se aplica sola. Api y worker juntos. Sin variables nuevas.

**No cambia nada hasta dar de alta un gateway**, y de momento solo se puede por la API del super admin: las pantallas llegan en otra PR. Las puertas actuales (ESP32, Shelly, MQTT, Dahua directo) siguen igual.

- El gateway pregunta a `GET /v1/gateway/orders?wait=25`, que deja la petición abierta hasta 25 s. Nginx Proxy Manager corta a los 60 s por defecto: no hay que tocarlo.
- Si la hora del **servidor** está mal más de un minuto, ningún gateway podrá entrar (401 `gateway_clock_skew`).
- El vaciado de datos de prueba de un negocio con códigos en una controladora con gateway se detiene (409 `gateway_codes_present`): antes hay que desactivar sus puertas y esperar a que los quite.

## §296. Gateway de accesos: las pantallas, y fin de la conexión directa con Dahua (2026-12-17)

Migración `20270611100000_retire_dahua_direct` (se aplica sola). Api, worker y web juntos. Sin variables nuevas.

**Antes de desplegar**: si algún negocio tiene un dispositivo de tipo «Terminal Dahua» en Accesos → Dispositivos, deja de funcionar. La migración lo desactiva y sale como «Conexión retirada»; para volver a usar esa puerta hay que darla de alta en un gateway. Se comprueba con:

```sql
SELECT t.slug, d.name, d.is_active FROM access_devices d JOIN tenants t ON t.id = d.tenant_id WHERE d.provider = 'dahua';
```

Los códigos que ese terminal ya tuviera dentro **siguen abriendo**: hay que borrarlos en su propia web.

Si en Portainer está puesta `LOCK_PROVIDER=dahua`, se trata como `stub`: cámbiala.

**Dar de alta un gateway** (solo superadmin; soporte lo ve): Tenants → el negocio → pestaña **Accesos**.

1. «Añadir gateway»: local y forma de conexión («Equipo en el centro» por defecto). Sale un código que se enseña una vez y vale 7 días.
2. En el equipo del local: `trasteros-gateway enrol -code XXXX-XXXX-XXXX` y `trasteros-gateway run`. En una Raspberry, con su propio usuario y un servicio que lo arranca solo al encenderla, sigue `docs/INSTALAR_RASPBERRY.md` del repositorio `trasteros-gateway`.
3. «Añadir controladora» (su dirección en la red del local, usuario y contraseña) y después sus puertas.
4. Los códigos de los inquilinos de ese local llegan solos en unos segundos.

Lo que ve el negocio: en Accesos → Dispositivos, si el gateway tiene conexión y qué códigos no han llegado; en la ficha del inquilino, en qué puertas está cada código y desde cuándo. El inquilino ve «Se está activando en la puerta» hasta que su código esté en alguna.

- Las puertas de un gateway las crea y las quita el super admin. El negocio puede cambiarles el nombre, el tipo y desactivarlas.
- Para borrar una puerta o una controladora hay que desactivarla antes y esperar a que el gateway retire sus códigos.
- Vaciar los datos de prueba de un negocio con códigos en sus puertas queda bloqueado hasta quitarlos.
- Las controladoras con gateway no leen QR ni caras: en esas puertas hace falta PIN o tarjeta.
- El extra **«Acceso por reconocimiento facial»** se queda sin equipo que lo use y se retira: ver §297.

## §297. Se retira el extra de reconocimiento facial (2026-12-17)

Migración `20270612100000_retire_facial_addon` (se aplica sola): desactiva `addon-facial-access` en el catálogo, así que no se puede contratar, probar ni proponer. Desaparece también de trasteros.pro (precios, página de control de accesos y portada). Api y web juntos.

Quien ya lo tuviera contratado **lo conserva y lo sigue pagando**: hay que quitárselo a mano en su ficha → Pagos. Para saber si hay alguno:

```sql
SELECT t.slug, a.price_monthly, a.suspended_at, a.cancelled_at
FROM tenant_subscription_addons a
JOIN subscription_addons s ON s.id = a.addon_id
JOIN tenants t ON t.id = a.tenant_id
WHERE s.slug = 'addon-facial-access';
```

Si algún día hay un lector facial que funcione con el gateway, se vuelve a activar en `/admin/addons`.

## §298. Puertas con gateway: número de usuario + PIN de 4 cifras (2026-12-18)

Migración `20270613100000_access_keypad_numbers` (se aplica sola): tabla `access_keypad_numbers` (RLS). Api, worker y web juntos, y la versión del gateway que desactiva «solo PIN» (repo `trasteros-gateway`, PR #5).

Probado con el equipo real: con solo el PIN la controladora Dahua **no apunta quién entra**, así que no se sabe qué inquilino abrió ni se puede limitar un pase a una entrada. Con número de usuario delante del PIN sí. En las puertas con gateway se teclea ahora `número#PIN#`, por ejemplo `12#4567#`.

- **Número de usuario por local**: el código principal de un inquilino lleva el número de su trastero (1-999; con varios, el más bajo). Lo demás, en series de 4 cifras: **5, 6 y 7** accesos adicionales, **8** visita, **9** pase nocturno (trastero 12 → 5012, 8012, 9012), y **4** correlativo (4001…) para lo que no va ligado a un trastero con número (trasteros con letras o de más de 999, accesos temporales, personal). Un número no se reutiliza hasta que el código anterior ya no vale y se ha quitado de las puertas.
- **PIN de 4 cifras** en los negocios con gateway y sin cerraduras que abran con el PIN solo (ESP32, Shelly, HTTP, MQTT). Esos siguen con PIN de 6 cifras único.
- El gateway desactiva al instalarse el modo «solo PIN» y la **coacción** (PIN + 1), y **bloquea** un código tras 5 PIN equivocados en 10 minutos: lo quita de la puerta 15 minutos y llega al negocio el aviso «Código bloqueado».
- El inquilino ve en el área de clientes, en la página sin conexión y en el correo de acceso lo que tiene que teclear (`12#4567#`). El equipo lo ve en Accesos → Credenciales.

**Antes de desplegar**: ningún negocio tiene todavía un gateway en producción, así que no hay inquilinos que avisar. Si lo hubiera, sus códigos cambian de número en cuanto el gateway pregunte: hay que avisarles de lo que tienen que teclear.

## §299. Anular la fianza de un inquilino «sin fianza» (2026-12-18)

Sin migración. Al anular el justificante de fianza (`FZ-…`) de un contrato vivo, la ventana de confirmación ofrece **«Quitar también la fianza del contrato»**, marcada de serie si el inquilino está marcado «Sin fianza». Con ella, el contrato pasa a fianza 0 y queda anotado en su historial («Sin fianza»). Antes, la fianza de un contrato firmado no se podía quitar y la ficha seguía diciendo «pendiente de cobro» con el botón de cobrarla en el local.

## §300. Datos de facturación propios del inquilino (2026-12-18)

Migración `20270614100000_customer_bill_to` (se aplica sola): columnas `bill_to_*` en `customers`.

En la ficha del inquilino (pestaña Datos), la tarjeta **«Datos de facturación»** permite **«Facturar a otros datos»**: razón social o nombre, NIF o CIF, dirección fiscal, código postal, ciudad y país. Desde ese momento sus facturas nuevas salen a nombre de esos datos (PDF, Veri\*Factu, Holded, libro de IVA, 347 y exportación para la asesoría, que usan los datos congelados al emitir). El contrato, el área de clientes y los avisos siguen con sus datos de contacto. Las facturas ya emitidas no cambian; para corregir una, rectificarla.

## §301. Actualizaciones del gateway y avisos de conexión (2026-12-18)

Migración `20270615100000_gateway_releases` (se aplica sola): tablas globales `gateway_releases` y `gateway_release_files`, y en `gateways` la arquitectura, el grupo de actualizaciones, la última actualización, las versiones con las que volvió atrás y los avisos.

Va con la PR de actualizaciones de `trasteros-gateway` (script de instalación, descarga firmada y vuelta atrás).

**Para activar las actualizaciones (una vez):**

1. En una terminal con Go, en el repositorio del gateway: `go run ./cmd/gwtool keygen`. Da una clave privada y una pública.
2. En GitHub, repositorio `trasteros-gateway` → Settings → Secrets and variables → Actions: secreto `RELEASE_SIGNING_KEY` con la privada, variable `RELEASE_PUBLIC_KEY` con la pública, secreto `TRASTEROS_API_URL` (`https://api.trasteros.pro`) y secreto `TRASTEROS_RELEASE_TOKEN` con un texto aleatorio de 32 caracteres o más.
3. En Portainer, variables del stack: `GATEWAY_RELEASE_PUBLIC_KEY` (la pública) y `GATEWAY_RELEASE_TOKEN` (el mismo texto del paso 2). Redesplegar.
4. Guardar la clave privada también fuera de GitHub (gestor de contraseñas): sin ella no se pueden firmar versiones y los gateways instalados no aceptan otra.

**Publicar una versión:** crear la etiqueta `v1.2.3` en el repositorio del gateway. La CI compila, firma y la sube a TrasterOS sin publicar. En el panel admin → Seguridad y sistema → **Versiones del gateway**, publicarla primero «para pruebas» (los gateways con «Actualizaciones: Pruebas» en la ficha de su negocio) y, cuando funcione, «para todos». Cada gateway la instala de 03:00 a 05:00 en la hora de su centro; si no conecta con ella en 3 minutos, vuelve solo a la anterior, no se le vuelve a ofrecer y llega el aviso «Un gateway ha vuelto a la versión anterior».

**Avisos:** si un gateway pasa 10 minutos sin hablar con TrasterOS, aviso al super admin y al negocio (uno por caída, y otro cuando vuelve). Mientras el gateway está caído no se avisa además por cada puerta. Al super admin también le llega si a la tarjeta le quedan menos de 500 MB.

**Volver a ofrecer:** si un gateway volvió atrás por algo pasajero (un corte de internet justo en la ventana), en la ficha de su negocio, tarjeta del gateway, «Volver a ofrecer» la deja otra vez disponible; el gateway olvida por su cuenta las versiones fallidas a las 24 horas.

**Pendiente:** `install.sh` está en las releases de un repositorio privado; por ahora se baja con `gh release download` y se copia a la Raspberry (lo explica `docs/INSTALAR_RASPBERRY.md` del gateway).

## §302. Mantenimiento a distancia de los gateways (2026-12-18)

Migración `20270616100000_gateway_maintenance` (se aplica sola): tabla global `gateway_maintenance_sessions` y `super_admins.ssh_public_key`.

Va con la PR 7 de `trasteros-gateway` (servicio `trasteros-gateway-maintenance` en la Raspberry). Sin configurar, no cambia nada: el panel dice que el túnel no está configurado.

**Cómo funciona:** en la ficha del tenant → Gateways, «Mantenimiento: Abrir» con motivo y duración (1 h por defecto, 4 como máximo). Se descarga un fichero de WireGuard para el Mac del técnico; el gateway lo ve en menos de un minuto, levanta el túnel y un SSH que solo escucha en él, y el panel enseña `ssh -p 2222 trasteros-soporte@10.99.x.y` (puerto 2222 desde §303) y la línea de `known_hosts`. Se cierra solo al vencer (también en la Raspberry, aunque no tenga internet), desde el panel o al desconectar el gateway. Se avisa a los propietarios del negocio por correo y en la campana, queda en el registro del super admin, y si el equipo no levanta el túnel en 5 minutos llega el aviso `gateway.maintenance_not_ready`. Solo el rol superadmin abre y cierra; soporte ve el historial.

El concentrador (`wg-hub`) solo deja pasar al técnico de cada sesión al puerto 2222 (antes 22, ver §303) de su gateway: ni entre centros, ni a la red del cliente, ni a internet. Lo que entra por el túnel no llega al propio contenedor.

**Para activarlo (una vez):**

1. Crea la clave del concentrador: `docker run --rm alpine sh -c 'apk add -q wireguard-tools && wg genkey'` (o `wg genkey` donde tengas las herramientas). Guárdala también en el gestor de contraseñas.
2. En el servidor, carga el módulo de WireGuard y déjalo para cada arranque: `sudo modprobe wireguard` y `echo wireguard | sudo tee /etc/modules-load.d/wireguard.conf`. Sin él el contenedor `wg-hub` no arranca (lo dice en su registro). Ubuntu lo trae desde el núcleo 5.6.
3. Abre el puerto **UDP 51820** en el cortafuegos del VPS (y en el del proveedor, si tiene). No pasa por Nginx Proxy Manager.
4. Un registro DNS para la dirección del túnel, p. ej. `vpn.trasteros.pro` → IP del VPS (sin proxy de Cloudflare: es UDP).
5. En Portainer, variables del stack:
   - `COMPOSE_PROFILES`: añade `maintenance` (separado por comas si ya hay otros, p. ej. `observability,maintenance`).
   - `WG_HUB_PRIVATE_KEY`: la clave del paso 1.
   - `GATEWAY_MAINTENANCE_ENDPOINT`: `vpn.trasteros.pro:51820`.
   - `INTERNAL_API_TOKEN` (ya debería estar; el concentrador lo usa para hablar con el API).
6. «Update the stack» con «Re-pull image». Comprueba en el registro de `wg-hub`: «concentrador listo: UDP 51820».
7. En el panel, al abrir el primer mantenimiento, pega tu clave pública SSH (`cat ~/.ssh/id_ed25519.pub`).

**En la Raspberry** el instalador nuevo cierra el SSH de la red local (salvo `--keep-lan-ssh`), así que a partir de ahí solo se entra por el túnel o con teclado y pantalla.

**Si no conecta:** el gateway necesita salir por UDP 51820; algunas redes de empresa lo bloquean (los accesos siguen funcionando igual, solo no habrá mantenimiento remoto). El registro de `wg-hub` dice cuántos peers tiene y si el API le contesta.

## §303. Gateway de accesos: arreglos de la revisión (2026-12-19)

Migración `20270617100000_gateway_revision` (se aplica sola): `access_orders.attempt` (intentos seguidos sin éxito con un mismo código) y dos índices parciales para lo que mira el gateway cada vez que pregunta.

**El concentrador y los gateways van a la vez.** El SSH de mantenimiento del gateway pasa al **puerto 2222** (con `--keep-lan-ssh` el 22 lo ocupa el SSH del sistema). El concentrador nuevo solo deja pasar al técnico al 2222; un gateway con el programa anterior sigue escuchando en el 22, así que hasta que se actualice no se le podrá entrar por mantenimiento (los accesos no se ven afectados). Orden recomendado: redesplegar el stack (api, worker, web y `wg-hub` con «Re-pull image») y publicar el mismo día la versión del gateway que trae el puerto 2222 y el `retryable` del resultado de la actualización. El panel enseña ya `ssh -p 2222 …` y la línea de `known_hosts` con `[dirección]:2222`.

**Qué cambia:**

- **Equipo de repuesto:** al dar de alta una Raspberry nueva se olvidan todas las órdenes de códigos del equipo anterior (puestas y quitadas) y se calcula todo otra vez contra lo que llegó a salir: se vuelve a poner lo que debe estar y se manda quitar lo demás, también lo que se cortó mientras el equipo viejo estaba averiado. Antes, un código quitado y vuelto a poner y cortado durante la avería no se quitaba nunca.
- **Órdenes que se pierden:** una orden que el gateway recogió y de la que no dice nada en 30 minutos se vuelve a mandar (salvo los códigos que el gateway guarda hasta su hora). «Reintentar» también las coge.
- **Reintentos con freno:** cada fallo seguido con un mismo código dobla la espera (5 min → 6 h como mucho; un rechazo, 1 h → 24 h). Mientras el gateway diga que la controladora no contesta, no se reintenta. El primer rechazo de un alta avisa al equipo en la campana (`access.code_rejected`).
- **Números de teclado:** solo se dan a los códigos que llegan a ese local; las pantallas (estado de los gateways, puertas de un acceso, ficha del super admin) ya no escriben. Un código aún sin número cuenta como «en camino».
- **Versiones del gateway:** nunca se ofrece una más antigua que la instalada (retirar una versión no hace bajar a nadie); si la más nueva falló, se ofrece la más nueva que no falló; `beta.10` va después de `beta.9`; la descarga va en flujo, solo de versiones publicadas para el grupo del gateway, y lo comprobado se guarda en una clave aparte que la dirección de subida ya no puede sustituir. Un resultado `retryable: true` se guarda sin apuntar la versión como fallida.
- **Mantenimiento:** si el concentrador no da su clave cuando pregunta el gateway, el API contesta 503 (antes decía «no hay sesión» y el gateway cerraba la que tenía). La clave se guarda 10 minutos y, si falla al renovarla, vale la última conocida. El concentrador recibe la caducidad de cada sesión y la quita solo al vencer, aunque no hable con el API, y un repaso que empezó antes de abrir una sesión ya no la borra.
- **Borrar un local** con códigos del gateway en las puertas queda bloqueado (bloqueo `gateway_codes` en la vista previa): hay que revocar los accesos o desactivar las puertas y esperar a que se quiten. Si el gateway ya no funciona, el super admin puede quitar la controladora forzando desde la ficha del tenant (los códigos que queden en ella habrá que borrarlos a mano en la Dahua).
- **Anonimizar un negocio** con un gateway conectado se rechaza (409 `gateway_connected`, y aviso en la vista previa): antes, revocar los accesos para que se quiten de las controladoras y desconectar el gateway. Una anonimización programada con el gateway aún conectado falla al llegar su día y queda en el registro.
- **Accesos con retraso:** un acceso solo se apunta a un código si ese número ya era suyo en la fecha del acceso (no gasta un pase nocturno recién comprado); de una tarjeta reutilizada, la que estaba dada de alta entonces.
- **Reloj atrasado:** si una controladora manda un registro nuevo con fecha anterior a su alta, se guarda marcado (`metadata.clockBehind`, sin contar usos) y se avisa al equipo una vez al día por controladora (`access.controller_clock_behind`).
- **Cerraduras que leen el PIN solo:** darlas de alta en un negocio con PIN de 4 cifras (número + PIN) pide confirmar (409 `keypad_pins_exist`): esos PIN no les valen.
- **Tarjetas:** un número de tarjeta que sea solo cifras dentro de los números de teclado (4001-9999, 40000-49999) se rechaza (400).
- **Errores de la controladora:** el negocio los ve sin la dirección interna (IP, URL o nombre `.local`); el super admin, enteros.
- **Desconectar** despierta la espera larga del gateway y, al despertar, se comprueba otra vez su clave: no sale ninguna orden después. Sin Redis, la espera larga mira la base de datos cada 3 s.
- `POST /v1/gateway/results` admite tandas grandes (30 s, como `events`).

## §304. Gateway de accesos: lo que pasa en la puerta (2026-12-19)

Migración `20270618100000_gateway_puerta` (se aplica sola): `access_controllers.clock_offset_seconds/clock_checked_at/inventory_at`, tabla `access_controller_unknown_refs` (con RLS) y la comprobación de `access_orders` pasa a admitir órdenes sin referencia de tipo `set_clock`. Api, worker y web juntos. **Para que lleguen las fichas desconocidas, el reloj y los avisos en directo hace falta la versión del gateway que manda `POST /v1/gateway/inventory`, `POST /v1/gateway/alerts` y `clockOffsetSeconds` en el estado, y que sabe cumplir la orden `set_clock`;** hasta entonces, esas pantallas salen vacías y lo demás (entradas indebidas y estado del corte) funciona ya, porque sale de lo que el gateway ya manda.

- **Inventario («Fichas que TrasterOS no conoce»):** el gateway manda las referencias que tiene hoy una controladora (nunca PIN). Lo desconocido es lo que no está en el plan ni en ninguna orden ya pedida (puesta, quitada o en camino), así que un código recién cortado que aún no ha llegado no cuenta. Se enseña en Accesos → Dispositivos, con «Quitar» (crea una orden `remove` sin código detrás; no se repite) y, por controladora, «Resincronizar todo» (olvida las órdenes de códigos de esa controladora para que el plan lo vuelva a poner todo, y quita las desconocidas; pide confirmación). Avisa una vez por controladora y día (`access.unknown_codes`). Solo propietario y gestor (`access:manage`).
- **Reloj:** la tarjeta de la controladora enseña su desfase y avisa (`access.controller_clock`, una vez por controladora y día) a partir de 120 s. «Poner en hora» crea la orden `set_clock` (caduca a los 60 s; el resultado se ve en la tarjeta: hecho, rechazada o caducó sin llegar). No toca los códigos.
- **Avisos en directo:** `access.door_forced`, `door_held_open`, `door_tamper` y `door_duress`, con el nombre de la puerta, a campana, móvil y Telegram según las preferencias de cada persona (grupo «Accesos y cámaras»). No se repite el mismo (controladora, puerta, tipo) en 10 minutos y lo de hace más de una hora no avisa.
- **Entradas indebidas:** con los accesos que llegan por `/events`, si entra alguien con un código suspendido, dado de baja, caducado o desconocido se avisa (`access.improper_entry`, una vez por código y hora, con el nombre y la puerta) y la fila del registro lleva «Entrada indebida: …» (`metadata.improperEntry`). No cuentan los pases de usos limitados (caducan al gastarse), lo viejo ni las aperturas desde el panel.
- **Corte por impago con estado real:** «cortado en la puerta» solo cuando ya no queda ninguna ficha de ese código en las puertas con gateway (la orden `remove` aplicada); mientras tanto, «Corte pendiente de llegar a la puerta · desde …» en Deudores, en la ficha del inquilino (Accesos y Cuenta) y en el área de clientes (que no dice «suspendido» si aún abre). Las reglas de corte no cambian.
- Los tipos de aviso nuevos van al móvil y a Telegram; ningún correo propio (solo los que ya tenían uno).

## §305. Gateway de accesos: soporte sin túnel, controladora que cambia de IP, certificado nuevo y renumerar al trasladar (2026-12-21)

Migración `20270619100000_gateway_soporte` (se aplica sola): `access_orders.controller_id` admite nulo (órdenes de todo el gateway), `gateway_id` y `detail` nuevos, cinco tipos de orden más (`support_restart`, `support_logs`, `support_probe`, `unlock_user`, `accept_cert`), `access_controllers.found_address/cert_changed/cert_fingerprint` y la tabla global `gateway_support_logs` (sin RLS, solo la conexión de administración). El índice de «una orden viva por código» pasa a contar solo `put` y `remove`: las órdenes de soporte con referencia (usuario, huella) no lo estorban. **El gateway necesita su versión nueva** para hacer caso a las órdenes y mandar `foundAddress`, `certChanged` y `detail`; con el programa anterior las órdenes de soporte caducan a los 5 minutos y nada más cambia.

**Soporte sin túnel (solo superadmin, auditado).** En la ficha del gateway (Tenants → pestaña Gateways), bajo cada gateway conectado:

- **Reiniciar**: el agente sale con código 0 y el servicio del sistema lo vuelve a arrancar. Los códigos que ya están en las puertas siguen abriendo.
- **Pedir registros**: sube las últimas ~500 líneas del registro del agente. La nube les quita PIN, contraseñas, tokens y `número#PIN#` (además de lo que ya quite el gateway), los guarda **7 días** (la limpieza diaria los borra) y los enseña en un diálogo.
- **Probar «controladora»**: comprueba HTTPS, Digest, modelo, hora y nº de fichas; el resultado sale en la lista, debajo de los botones.
- Todas caducan a los **5 minutos** si el gateway no las recoge (se ven como «Caducó»); pulsar dos veces es la misma orden. Un gateway sin conexión no recoge nada: los botones se desactivan.
- **Levantar bloqueo** (orden `unlock_user`): también la puede pedir el equipo del negocio con `access:manage` desde Accesos → Credenciales → ⋮ → «Levantar bloqueo» (con confirmación). Repone el código en las controladoras que lo llevan si el gateway lo había quitado por PIN equivocados seguidos, sin esperar los 15 minutos. Solo códigos PIN activos.

**Controladora que cambia de IP.** Si la dirección configurada ya no responde y el gateway la encuentra en la red local por su número de serie, el estado trae `foundAddress`: Accesos → Dispositivos enseña «La encontramos en <dirección>» con **Usar esta** (cambia la dirección de la controladora, `access:manage`), y se avisa al equipo una vez por controladora y día (`access.controller_found`). El gateway usa la dirección encontrada mientras tanto sin guardarla; si la controladora vuelve a su dirección, el aviso desaparece solo.

**Certificado nuevo.** El gateway fija el certificado de la controladora la primera vez. Si cambia (sustitución, restablecimiento de fábrica… o alguien en medio) se desconecta de ella y avisa: al equipo (`access.controller_cert_changed`, una vez al día) y al super admin. En la ficha del gateway sale la huella sha256 y **Aceptar el certificado nuevo** (solo superadmin): **comprueba la huella con el cliente** antes. La orden `accept_cert` lleva esa huella y el gateway solo la aplica si coincide con la que ve en ese momento; si la controladora ya presenta otra, la nube contesta 409 `cert_fingerprint_changed` y hay que volver a mirarla.

**Trasladar de trastero.** Al cambiar un contrato de trastero en un local con gateway, el número de usuario principal del PIN pasa al del trastero nuevo (el más bajo de sus trasteros numéricos del local, con las reglas de siempre: 1-999; si el número no está libre, la serie 4). El plan de órdenes pone el número nuevo y quita el viejo. **Un número viejo no se da a otro hasta que se confirme que se ha quitado de la controladora** (mira las órdenes ya enviadas), así que el trastero que queda libre puede alquilarse enseguida sin pisar la ficha de quien se fue. El inquilino recibe el correo «Cambio de número de usuario» (con el número de cada local si tiene varios; sin el PIN, que no cambia), apagable en Configuración → Correo como el resto. Si el cambio no altera su número (tiene otro trastero con número más bajo), no se envía nada.

**Comprobar tras desplegar:** con el gateway nuevo, desde la ficha de un gateway de prueba, «Pedir registros» y «Probar controladora» deben responder en unos segundos; cortar la red de una controladora y moverla a otra IP de la misma red debe sacar «La encontramos en…».

## §306. Gateway de accesos: despliegue por tandas, modo rescate y puesta en marcha (2026-12-22)

Migración `20270620100000_gateway_rollout_commissioning` (se aplica sola, aditiva): `gateway_releases.rollout_percent` (1-100, por defecto 100), `paused_at`, `paused_reason`, `resumed_at`; `gateways.rescue_active`, `rescue_notified_at`, `commissioned_at` y `commissioning` (estado del asistente). Sin tablas nuevas. Api y web a la vez; el gateway no necesita cambios para lo de las versiones (el modo rescate lo manda el instalador nuevo, `rescueActive` en `POST /v1/gateway/status`).

- **Despliegue por tandas:** cada versión tiene un porcentaje. Un gateway solo la recibe si `sha256(idDelGateway:versión)` módulo 100 es menor que el porcentaje: reparto estable (subir de 10 a 50 solo suma gateways, nunca quita a los que ya la tienen). Si no le toca la nueva, sigue recibiendo la más nueva anterior que sí le toque. Se publica con `rolloutPercent` (por defecto 100; al cambiar de grupo también vuelve a 100 salvo que se diga otro) y se sube con `POST /admin/gateway-releases/:id/rollout {percent}`. En «Versiones del gateway» hay barra de avance (instalada, vuelta atrás, a cuántos se ofrece de cuántos del grupo) y botones 10 / 25 / 50 / 100 %.
- **Parada automática:** cuando un gateway informa de que ha vuelto atrás con una versión (no cuenta el retroceso «retryable» por falta de conexión) se mira la ventana de 48 h: si dos gateways, o una quinta parte de los que la recibieron (los que la llevan más los que fallaron con ella), han vuelto atrás o fallado, la versión pasa a **parada**: deja de ofrecerse, queda el motivo en la ficha y se avisa al super admin (`gateway.release_paused`). «Reanudar» la vuelve a ofrecer y los fallos anteriores ya no cuentan para pararla otra vez; «Parar» lo hace a mano. Publicar de nuevo una versión parada también la reanuda. La descarga de quien ya tenía la oferta sigue funcionando.
- **Modo rescate:** `GatewayStatusSchema.rescueActive` (true mientras el SSH local está reabierto por el instalador). La ficha del gateway del super admin enseña «Modo rescate activo: el SSH local está reabierto» y se avisa al super admin (`gateway.rescue_active`) como mucho una vez al día mientras siga; cuando el gateway deja de mandarlo se limpia.
- **Asistente «Poner en marcha un centro»** (Accesos → Dispositivos, tarjeta del gateway; permiso `access:manage`): cinco pasos con estado en vivo (se repregunta cada 3 s) y «Reintentar» por paso con la causa legible: 1) gateway conectado y versión (avisa si hay una estable más nueva, sin bloquear), 2) la controladora responde (el estado que el gateway manda cada poco; no se ha usado `support_probe`, que llega con la PR de soporte), 3) abre la puerta (orden `open`, **abre de verdad**), 4) código de prueba (un acceso temporal de 30 minutos, `metadata.source = 'commissioning'`, que sale como orden `put`; se enseña el número y el PIN para teclearlos; se da por entrado cuando el gateway reporta un acceso `allowed` de ese código o a mano con «Ha entrado, lo confirmo yo») y 5) retirada (se revoca y se espera a que la orden `remove` esté aplicada). Al terminar queda `gateways.commissioned_at` y un resumen en texto descargable (sin PIN). El estado vive en `gateways.commissioning`; si se empieza otra vez se retira el código de prueba anterior. El código de prueba aparece mientras tanto en «Accesos temporales».

## §307. SEO: portada de trasteros.pro y plantillas de los negocios (2026-12-22)

Solo web (y `@storageos/shared`), sin migración ni variables nuevas. Los números §305 y §306 son de las PR del gateway.

- Los textos nuevos de la portada están en el código: si en Panel admin → Web de TrasterOS → Textos de la portada hay un subtítulo o unas preguntas guardadas, mandan los del panel y hay que cambiarlos allí.
- El logo de la web se sirve ya redimensionado, pero la imagen para redes se sirve tal cual: conviene subir un JPG de 1200×630 de menos de 300 KB.
- En las webs de los negocios cambian los textos de «qué cabe» de las plantillas Cabe y Trstrom y de la página de ciudad.

## §308. Una migración fallida detiene el despliegue (2026-12-23)

El servicio `migrate` salía con éxito aunque `prisma migrate deploy` fallara. Ahora sale con error y el API y el worker nuevos no arrancan: Portainer marcará el despliegue como fallido.

Si pasa, mira el registro del contenedor `migrate`, corrige la causa y vuelve a desplegar. Mientras tanto se puede volver a la versión anterior con `IMAGE_TAG=sha-<commit>`.

Sin migración ni variables nuevas. El compose cambia, así que Portainer debe leer el repositorio de nuevo («Pull and redeploy»).

## §309. Webhooks de Stripe: sin secreto real, apagados (2026-12-23)

`/webhooks/stripe` y `/webhooks/stripe-connect` responden 404 si `STRIPE_WEBHOOK_SECRET` o `STRIPE_CONNECT_WEBHOOK_SECRET` faltan o son un valor de ejemplo. Si se usa Stripe, cada variable tiene que llevar el secreto de firma de su endpoint (Stripe → Developers → Webhooks); si no, sus avisos se rechazan y Stripe los reintenta durante unos días.

Sin migración. El compose cambia.

## §310. `PORTAL_JWT_SECRET` y `SENTRY_DSN` llegan a los contenedores (2026-12-23)

El compose no las nombraba, así que definirlas en Portainer no hacía nada.

- `PORTAL_JWT_SECRET` (mínimo 32 caracteres): secreto propio de las sesiones del área de clientes. Al definirlo se cierran las abiertas.
- `SENTRY_DSN`: activa Sentry en API y worker.

Las dos son opcionales. Sin migración.

## §311. Redis no arranca: cómo repararlo (2026-12-23)

Si Redis no está sano, el API, el worker y la web no arrancan. Síntoma al desplegar: `container storageos-redis-1 is unhealthy`, y en su registro `Bad file format reading the append only file`.

En el servidor, por SSH:

```sh
# 1. Para Redis
docker stop storageos-redis-1

# 2. Copia de seguridad antes de tocar nada
docker run --rm -v storageos_redis-data:/data -v "$PWD":/backup redis:7.4.12-alpine \
  tar czf /backup/redis-aof-$(date +%F-%H%M).tar.gz -C /data appendonlydir

# 3. Ver qué está dañado
docker run --rm -v storageos_redis-data:/data redis:7.4.12-alpine \
  redis-check-aof /data/appendonlydir/appendonly.aof.manifest

# 4. Reparar (pide confirmación: y). Descarta lo posterior al punto dañado
docker run --rm -it -v storageos_redis-data:/data redis:7.4.12-alpine \
  redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest

# 5. Arrancar
docker start storageos-redis-1
```

Después, «Update the stack» en Portainer.

Solo si la reparación no funciona se puede vaciar el volumen. Se pierden las tareas en cola, los enlaces de acceso pendientes del área de clientes, los bloqueos por intentos fallidos, las sesiones cerradas del área de clientes (vuelven a valer hasta caducar) y las vinculaciones de Telegram a medias.

Para descartar la causa: `df -h /` (disco lleno) y `dmesg -T | grep -i oom` (falta de memoria).

### Ajuste del servidor (una sola vez)

```sh
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/99-redis.conf
sudo sysctl --system
```

El compose fija la versión de Redis, le da 30 s para parar y le pone un tope de 1 GB.

## §312. Estado en directo de las puertas (2026-12-23)

En **Accesos → Puerta**, marca «Tiene contacto magnético» en cada puerta que lo tenga cableado. El panel muestra abierta, cerrada o forzada, con unos 10 segundos de retraso. Sin contacto no lo marques.

Necesita la versión del gateway que lo lee (PR 13 de `trasteros-gateway`); con la anterior sale «Sin datos». Migración `20270621100000_door_state`.

## §313. Restaurar una copia: privilegios del rol de la aplicación (2026-12-27)

La copia no guarda privilegios. `scripts/restore.sh` los vuelve a aplicar solo. Si se restaura a mano (por ejemplo, desde la copia del servicio `backup` en Portainer), después de `pg_restore` hay que ejecutar:

```sh
docker exec -i <contenedor-postgres> psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" < scripts/app-role-privileges.sql
```

Si la base de producción se restauró alguna vez desde una copia, hay que ejecutarlo una vez; repetirlo no tiene efectos.

## §314. Freno por cuenta y límites de entrada en Redis (2026-12-27)

Migración `20270622100000_auto_block_default` (se aplica sola). Sin variables nuevas.

- Tras desplegar, revisar **Panel admin → Seguridad → Bloqueo automático**: viene encendido, pero si ya había ajustes guardados se conserva lo que hubiera.
- El bloqueo automático solo acierta si `TRUST_PROXY_HOPS` refleja los proxies reales: comprobar que las IP de los eventos de seguridad son las de los usuarios y no la del proxy.
- Quien vea «Demasiados intentos con esta cuenta» puede esperar 15 minutos o restablecer la contraseña. Para liberar todas las cuentas: borrar en Redis las claves `auth:fail:*`.

## §315. Tipo de contenido de los ficheros (2026-12-27)

Sin migración ni variables. Desplegar api, worker y web juntos.

1. Revisar lo ya guardado: `docker exec <contenedor-api> node dist/scripts/fix-content-types.js` (solo lista). Si la lista es razonable, repetir con `--apply`. Importa sobre todo para el bucket público. Se puede repetir.
2. Recomendado, en Nginx Proxy Manager → Proxy Host de `files.trasteros.pro` → Advanced:

```nginx
add_header X-Content-Type-Options "nosniff" always;
add_header Content-Security-Policy "script-src 'none'; form-action 'none'; base-uri 'none'" always;
```

Después, abrir un PDF y una imagen para comprobar que se siguen viendo (no probado en NPM). No usar `sandbox`: impide ver PDF en línea en algunos navegadores.

## §316. Avisos de GoCardless por negocio y otros cambios sin pasos (2026-12-27)

La migración `20270622100000_gocardless_events_by_tenant` crea `gocardless_tenant_events` y se aplica sola. La tabla `processed_gocardless_events` se conserva para no repetir avisos anteriores y se vacía sola a los 30 días.

Sin pasos manuales: los Excel de importación que ocupan más de 50 MB descomprimidos (100 MB el de Search Console) se rechazan.

### Para quien desarrolle

- Una migración que añada o cambie índices, restricciones, disparadores, funciones o políticas tiene que regenerar el inventario: `UPDATE_SQL_INVENTORY=1 pnpm -F @storageos/database test sql-only-objects`.
- Todo `REVOKE` nuevo se apunta también en `scripts/app-role-privileges.sql`.
- `pnpm db:migrate` (`migrate dev`) está desactivado.
- Una consulta nueva sin `tenantId` con el cliente administrador hace fallar `admin-client-usage`.

## §317. Fases 1 y 2 de la auditoría: orden del despliegue (2026-12-28)

Cubre de la #1171 a la #1193. Las migraciones se aplican solas. Desplegar api, worker y web **a la vez**. No hay variables obligatorias nuevas.

### Antes de desplegar

1. **Origen del panel.** En Portainer, `WEB_BASE_URL` y `ALLOWED_ORIGINS` tienen que llevar la dirección pública del panel (`https://trasteros.pro`, y también cualquier otra por la que se entre, como `www`).
2. **Datos fiscales.** Las facturas ya emitidas quedan fijadas con la razón social, el NIF y el domicilio que tengan ese día el negocio y sus propietarios (§320). Comprobar que son correctos.
3. **Proxy del API.** En Nginx Proxy Manager → Proxy Host de `api.trasteros.pro` → Advanced: `client_max_body_size 13m;` (capturas de cámaras; cubre lo que pedían los §245 y §246).
4. **Cerraduras HTTP.** Con `LOCK_PROVIDER=http`, las cerraduras sin forma de conexión propia ya no admiten direcciones de la red local.
5. **Negocio propio.** Comprobar que está marcado en Facturación SaaS: así no se puede anonimizar.

### Después de desplegar

1. En el registro del API debe salir «El panel se admite desde: https://trasteros.pro». Entrar en el panel y en el panel admin y recargar la página. Probar la web, la reserva, el chat y el área de clientes de un negocio con dominio propio. Si alguien no puede entrar, buscar «Petición rechazada por origen»; para deshacerlo, `ORIGIN_PROTECTION=off`.
2. Subir desde el navegador una foto de un local y un documento de un inquilino. Si fallan, `UPLOAD_METHOD=put` y redesplegar api y worker.
3. Ejecutar las comprobaciones de la base de datos del §319.
4. En un móvil con la app instalada y PIN, dejarla 20 minutos sin usar y abrirla: debe pedir el PIN.
5. Pasar los scripts del §318.

## §318. Scripts que se ejecutan una vez (2026-12-28)

En la consola del contenedor del api. Sin argumentos solo listan.

| Orden                                     | Para qué                                             | Cuidado                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `node dist/scripts/fix-content-types.js`  | Tipos de los ficheros guardados (§315)               | Repetible                                                                                                       |
| `node dist/scripts/copy-unit-photos.js`   | Pasar las fotos de trastero al almacén privado       | No borra los originales, que siguen siendo públicos. Antes de volver a una versión anterior: `--revert --apply` |
| `node dist/scripts/delete-face-photos.js` | Borrar las fotos faciales y revocar sus credenciales | **No se puede deshacer.** Antes, la consulta de abajo                                                           |

Para aplicarlos, añadir `--apply`. Las copias de seguridad del almacén pueden conservar las fotos hasta que roten.

¿Alguien tiene contratado el acceso facial? Quien salga como «extra contratado» paga por algo que ya no existe:

```sql
SELECT 'extra contratado' AS que, t.slug AS negocio, ta.price_monthly::text AS precio
  FROM tenant_subscription_addons ta
  JOIN subscription_addons a ON a.id = ta.addon_id
  JOIN tenants t ON t.id = ta.tenant_id
 WHERE a.feature = 'facial_access'
UNION ALL
SELECT 'fotos guardadas', t.slug, count(*)::text
  FROM access_credentials c JOIN tenants t ON t.id = c.tenant_id
 WHERE c.face_photo_key IS NOT NULL GROUP BY t.slug;
```

## §319. Comprobar las restricciones de la base de datos (2026-12-28)

Las migraciones no paran el despliegue aunque haya datos antiguos incorrectos; hay que mirarlo después:

```sql
SELECT * FROM tenant_fk_check();             -- 9 filas «validada», mismatched = 0
SELECT * FROM integrity_check();             -- todo «validada»
SELECT * FROM invoice_payment_mismatches();  -- cobros que no cuadran con su factura
```

- `falta` en `tenant_fk_check`: las tablas estaban ocupadas. En un momento tranquilo, `SELECT tenant_fk_add();` y después `SELECT tenant_fk_validate();`.
- `falta` o `sin validar` en `integrity_check`: revisar las filas de `sample_ids`, corregirlas y ejecutar `SELECT integrity_add();` y `SELECT integrity_validate();`.
- No borrar nada sin revisarlo. Lo que salga en la tercera se avisa además cada día a las 05:30 en el panel admin; la tarea no cambia nada.

La migración `20270624100000` retira al rol de la aplicación la escritura en planes y extras. Vuelta atrás: `GRANT INSERT, UPDATE, DELETE ON subscription_plans, subscription_addons TO storageos_app;`.

## §320. Facturas y cobros (2026-12-28)

**Datos congelados en las facturas.** Cada factura guarda al emitirse los datos del emisor y del cliente. Las anteriores quedan con los del día de la migración:

```sql
SELECT tenant_id, count(*) FROM invoices
 WHERE issuer_snapshot->>'backfilled' = 'true' GROUP BY 1;
```

Los PDF ya guardados no cambian hasta que se rehacen. Regenerar unos cuantos antiguos y revisarlos. Si un negocio o propietario cambió de datos después de facturar, corregir `issuer_snapshot` de esas facturas antes.

**Cobros en curso.** La tarea `payments.review-in-progress` (07:20, worker) pregunta a Stripe y GoCardless por los cobros con más de 3 días en curso. La primera pasada puede resolver de golpe cobros antiguos, con sus avisos al inquilino. Para verlos antes:

```sql
SELECT gateway, count(*) FROM payments
 WHERE status = 'processing' AND gateway IN ('stripe','gocardless')
   AND created_at < now() - interval '3 days' GROUP BY 1;
```

Cobros de GoCardless marcados antes como fallidos sin respuesta; contrastarlos en su panel, porque alguno pudo cobrarse:

```sql
SELECT tenant_id, invoice_id, amount, created_at, failure_reason FROM payments
 WHERE gateway = 'gocardless' AND gateway_payment_id LIKE 'gc_failed_%';
```

**Conciliación por CSV.** Si el fichero no trae IBAN, a partir de la segunda vez se pregunta de qué cuenta es: elegir siempre la misma para cada cuenta del banco.

## §321. Qué notarán los usuarios (2026-12-28)

- **Área de clientes:** la primera contraseña pide un código por email. Solo propietario y gestores (`access:manage`) copian el enlace de acceso de un inquilino; el resto se lo envía por email. Los cambios de email sin confirmar al desplegar caducan.
- **Equipo:** cerrar una sesión corta al momento. Activar la verificación en dos pasos pide la contraseña. Un rol a medida con «Gestionar usuarios» solo alcanza a quien no tenga más permisos que él. Cancelar una venta ya cobrada pide «Devolver dinero».
- **Claves de API:** se pueden caducar y rotar; las existentes no cambian. Las de un negocio dado de baja dejan de valer.
- **Anonimizar un negocio:** hay que teclear su identificador y tener una exportación de los últimos 7 días (o marcar que se hace sin ella). El negocio propio y las demos no se pueden anonimizar.
- **Dominios de correo:** uno pedido y sin verificar en 7 días se cede a quien lo pida.

## §322. Ajustes opcionales (2026-12-28)

- **Ficheros sin usar.** El worker los lista cada día (`[huerfanos]` en el registro). Para que los borre, revisar la lista unos días y poner `ORPHAN_CLEANUP_DELETE=true`. Dejarlo en `false` antes de restaurar una copia antigua. `STORAGE_ALERT_GB` (5) es el umbral del aviso por negocio.
- **Token de Brevo.** Si al arrancar sale «EMAIL_WEBHOOK_TOKEN tiene menos de 32 caracteres», generar otro (`openssl rand -hex 32`), cambiarlo en Portainer y en la URL del webhook de Brevo.
- **Registros antiguos.** Loki y Docker pueden conservar enlaces con token de antes de la #1172: purgarlos o acortar la retención.
- **HSTS.** En Nginx Proxy Manager → SSL, «HSTS Enabled» en `trasteros.pro`, `api` y `files`, con «Force SSL». Sin «HSTS Sub-domains» (rompería los subdominios sin certificado) y no en dominios de clientes. Los navegadores lo recuerdan mucho tiempo.

### Cambiar la clave de cifrado

1. `openssl rand -base64 32`, guardada fuera del servidor junto a la maestra.
2. `ENCRYPTION_KEYS=k2:<clave>` y `ENCRYPTION_ACTIVE_KEY=k2`; redesplegar.
3. `node dist/scripts/reencrypt-secrets.js` (cuenta) y después con `--apply`, hasta «0 por cambiar» y «0 sin descifrar».
4. Para deshacerlo: `ENCRYPTION_ACTIVE_KEY=master` (dejando `ENCRYPTION_KEYS`), redesplegar y `--apply`. Antes de volver a una versión anterior, añadir `--for-previous-version`.

No retirar una clave mientras haya algo cifrado con ella: las copias de seguridad antiguas también la necesitan. `LINK_SIGNING_KEYS` (mínimo 32 caracteres) firma los enlaces con una clave aparte; los ya enviados siguen valiendo salvo con `LINK_SIGNING_ACCEPT_MASTER=false`.

**Si la maestra se filtra**, en este orden: clave nueva de cifrado y recifrar; `LINK_SIGNING_KEYS` con `LINK_SIGNING_ACCEPT_MASTER=false`; y solo cuando el recuento dé 0 pendientes, sustituir `MASTER_ENCRYPTION_KEY`.

### Usuario limitado de MinIO

Con `mc` y el usuario raíz: política con `s3:*` solo sobre `arn:aws:s3:::storageos-*` y `arn:aws:s3:::storageos-*/*`, un usuario con ella, y `MINIO_APP_ACCESS_KEY` y `MINIO_APP_SECRET_KEY` en Portainer. Probar una subida y una descarga; para volver atrás, quitar las dos variables.

## §323. Fase 2 de la auditoría: cobros y facturación (2026-12-28)

Cubre de la #1195 a la #1205. Se despliega **junto con lo del §317**: api, worker y web a la vez. Las migraciones se aplican solas y no hay variables nuevas.

### Antes de desplegar

- **Clave de Stripe.** Si `STRIPE_SECRET_KEY` empieza por `rk_` (clave restringida), necesita leer suscripciones y leer y escribir sesiones de Checkout. Si empieza por `sk_`, nada que hacer.

### Después de desplegar

1. **Remesas SEPA** con adeudos «cobrados sin aplicar» (consulta en el §324): «Volver a aplicar» si la factura sigue pendiente, o «Marcar como resuelto» si el dinero se devolvió o el cobro se apuntó a mano. Hasta entonces esa factura no entra en remesas ni se le reclama al inquilino.
2. **Stripe** → Developers → Webhooks: los avisos `customer.subscription.*` responden 200. Mirar también si algún cliente tiene dos suscripciones activas: el aviso solo salta cuando llega un evento de la segunda.
3. **Equipo comercial** → cada comercial → Comisiones. En la primera hora se descuentan las comisiones de pagos anulados antes; lo ya liquidado sale como descuento en la siguiente liquidación. Avisar a quien le afecte.
4. **Asesoría.** Fiscalidad → Retenciones y la exportación pueden dar cifras menores en trimestres con facturas sustituidas, anuladas o abonadas que llevaban retención. Avisarla si ya usó alguna.

## §324. Consultas de comprobación de la fase 2 (2026-12-28)

Todas son de solo lectura. No corregir nada a mano sin revisarlo antes.

**Adeudos SEPA cobrados sin aplicar:**

```sql
SELECT r.name, i.invoice_id, i.amount/100.0 AS importe
  FROM sepa_remittance_items i JOIN sepa_remittances r ON r.id = i.remittance_id
 WHERE i.status = 'unapplied' AND i.unapplied_resolved_at IS NULL;
```

**Pagos de Redsys aprobados y no apuntados.** Pueden salir también cobros de facturas que ya estaban pagadas, de los que se avisó en su día:

```sql
SELECT o."order", o.tenant_id, o.invoice_id, o.amount_cents, o.paid_at
  FROM redsys_orders o
 WHERE o.status = 'paid' AND NOT EXISTS (
   SELECT 1 FROM payments p WHERE p.tenant_id = o.tenant_id
      AND (p.notes = 'Redsys ' || o."order" OR p.gateway_payment_id = o."order"));
```

**Fianzas con dos justificantes vivos.** Deshacer el cobro repetido desde la factura y anular ese justificante:

```sql
SELECT tenant_id, contract_id, count(*) FROM invoices
 WHERE kind = 'deposit_receipt' AND status <> 'cancelled' AND deleted_at IS NULL
 GROUP BY 1, 2 HAVING count(*) > 1;
```

**Facturas con fecha futura.** Bloquean su serie hasta esa fecha; si son un error y no tienen cobros, «Anular por error»:

```sql
SELECT tenant_id, invoice_number, issue_date, status FROM invoices
 WHERE sequence_number > 0 AND voided_at IS NULL AND issue_date > CURRENT_DATE;
```

**NIF repetidos entre empresas y propietarios.** Siguen facturando; se avisa al cambiarlos:

```sql
WITH e AS (
  SELECT upper(regexp_replace(tax_id,'[^A-Za-z0-9]','','g')) nif, 'empresa' tipo, name nombre, id tenant_id
    FROM tenants WHERE deleted_at IS NULL AND tax_id <> ''
  UNION ALL
  SELECT upper(regexp_replace(o.tax_id,'[^A-Za-z0-9]','','g')), 'propietario', o.legal_name, o.tenant_id
    FROM owners o JOIN tenants t ON t.id = o.tenant_id
   WHERE o.is_active AND t.deleted_at IS NULL)
SELECT * FROM e WHERE nif IN (SELECT nif FROM e GROUP BY nif HAVING count(*) > 1) ORDER BY nif;
```

**Facturas de suscripción con una corrección a medias.** Debe dar 0 filas; si sale alguna, no emitir ni anular nada antes de revisarla:

```sql
SELECT s.id AS borrador, s.platform_payment_id, o.invoice_number AS original, o.status, o.amount_paid
  FROM invoices s JOIN invoices o ON o.id = s.rectifies_invoice_id
 WHERE s.status = 'draft' AND s.correction_method = 'by_substitution' AND s.platform_payment_id IS NOT NULL
UNION ALL
SELECT NULL, o.platform_payment_id, o.invoice_number, o.status, o.amount_paid
  FROM invoices o
 WHERE o.platform_payment_id IS NOT NULL AND o.status IN ('issued','overdue') AND o.amount_paid = 0;
```

**Copias de rectificativas de suscripción con los datos antiguos.** La factura real, su PDF y la exportación están bien; solo afecta a lo que se ve en la lista. Es una primera criba por nombre y NIF; el domicilio se mira a mano:

```sql
SELECT p.id, p.full_number,
       p.tenant_name AS copia_nombre, i.customer_name_snapshot AS real_nombre,
       p.tenant_tax_id AS copia_nif, i.customer_tax_id_snapshot AS real_nif
  FROM platform_invoices p
  JOIN invoices i ON i.id = p.invoice_id
  JOIN tenants t ON t.id = p.tenant_id
 WHERE p.rectifies_invoice_id IS NOT NULL AND t.deleted_at IS NULL
   AND i.customer_name_snapshot IS NOT NULL
   AND (p.tenant_name IS DISTINCT FROM i.customer_name_snapshot
     OR p.tenant_tax_id IS DISTINCT FROM i.customer_tax_id_snapshot);
```

## §325. Qué cambia con la fase 2 (2026-12-28)

- **Factura mensual.** El fallo de un contrato no afecta a los demás. Un trabajo `generate-recurring` fallido en Sistema y colas indica contratos sin factura. La primera noche, los negocios con periodos sin facturar de los dos meses anteriores reciben un aviso y los ven en «Hoy»; no se factura nada solo: se hace en Facturas → Cierre del mes. Una reserva sin pagar no recibe la factura del mes siguiente hasta cobrarse.
- **Emisión.** No se emite con fecha futura ni dentro de un trimestre cerrado (hay que reabrirlo). Con el aviso «Cobro recibido sin factura emitida» no hay que volver a cobrar: corregir el motivo y pulsar «Emitir».
- **Redsys.** Un pago cortado a medias se termina solo en unos 15 minutos. Si el importe, la moneda o el comercio no coinciden, no se aplica: queda en revisión y se avisa al equipo.
- **Remesas SEPA.** Un error técnico al registrar la remesa deja el adeudo pendiente y se termina con un botón. Cancelar un mandato con un adeudo enviado al banco pide confirmación. No se puede anonimizar a un inquilino con adeudos sin cerrar, ni un negocio hasta que pase el último cargo de sus inquilinos.
- **Fianzas y caja.** Una fianza usada entera para pagar deuda se ve como «Devuelta parcialmente» con 0 € devueltos. Un cobro en efectivo que coincide con el cierre entra en el recuento o se rechaza.
- **Propietarios.** Un NIF solo puede emitir desde una empresa o un propietario activo.
- **Veri\*Factu.** No hay que volver a subir certificados. Si la AEAT devuelve un lote por su contenido, se parte por la mitad hasta encontrar el registro malo (§326). Mientras dura, `verifactu_emitters.isolating_since` tiene fecha.
- **Facturas de suscripción.** La primera pasada de `platform-invoices.repair` (minuto 25) copia las rectificativas del negocio propio que no llegaron a Facturas emitidas y envía al negocio el correo de cada una.

## §326. Segunda tanda de la fase 2 (2026-12-28)

Cubre de la #1208 a la #1215. Se despliega junto con lo de los §317 y §323: api, worker y web a la vez. Migraciones aditivas que se aplican solas (`20270708100000`, `20270715100000`, `20270720100000`). Sin variables nuevas.

### Qué cambia

- **Avisos (#1208).** Los propietarios que no hayan elegido nada en «Problemas de facturación» reciben en el móvil y Telegram los cobros de Redsys sin colocar (Perfil → Avisos → «Cobros sin colocar»).
- **Comisiones (#1208).** Al devolver un pago entero se retiran también el fijo del extra y el de recuperación. El primer recálculo revisa también las devoluciones anteriores: mirar Equipo comercial → comisiones antes de la siguiente liquidación.
- **Veri\*Factu (#1209, #1213).** Las simplificadas y sus rectificativas se registran sin destinatario, la descripción sale de las líneas (las notas ya no se envían) y al subsanar una factura completa se actualizan los datos del cliente y su PDF. Ante un lote devuelto se parte por la mitad (con 200 registros, como mucho 12 envíos si hay uno malo y 23 si hay dos). Antes de activar el envío real, probar en el entorno de pruebas de la AEAT una F1, una F2 con cliente, su R5 y una subsanación.
- **Devoluciones sin respuesta (#1210).** Si una devolución con tarjeta o domiciliación queda «sin confirmar», repetirla en la factura por el mismo importe: se comprueba en la pasarela antes de pedirla. Para verlas: `SELECT invoice_id, refund_unconfirmed_total, refunded_amount, refund_unconfirmed_at FROM payments WHERE refund_unconfirmed_total > refunded_amount;`
- **Saldos en pausa (#1211).** Los saldos del programa anterior con la reclamación en pausa dejan de entrar en las remesas SEPA. Quien los estuviera domiciliando tiene que activarlos (Facturas → Importar saldos → «Activar cobros y recordatorios»).
- **Adeudos sin aplicar (#1211).** Quedan fuera de la conciliación automática y hay un recordatorio al equipo cada 7 días.
- **Tareas programadas (#1214).** Ya no se paran en un tope. La primera pasada puede tratar de golpe lo pendiente (recordatorios, cortes de acceso, reintentos de cobro, bajas). Una tarea fallida en Sistema y colas con «sin terminar» o «N de M han fallado» tiene el detalle en el registro.
- **Varios cobros por factura (#1215).** El índice `payments_one_live_gateway_charge` pasa a contar solo los cobros en curso. Volver al anterior solo es posible si ninguna factura tiene dos cobros de pasarela confirmados.

## §327. Meses, mes gratis y devoluciones (2026-12-28)

- **Meses (#1212).** Los prepagos que empiezan el 29, 30 o 31 ya no se pasan a marzo.
- **Mes gratis (#1212).** Se aplica al primer mes completo; los días sueltos se cobran. En las altas de autoservicio (web, WhatsApp, chat y área de clientes) el primer pago nunca es gratis: el gratis es el mes completo siguiente. Los contratos con meses gratis pendientes siguen la regla desde su siguiente factura.
- **Devoluciones (#1218).** Restan el día en que se hacen, así que las cifras de meses pasados pueden cambiar. Las liquidaciones de propietario guardadas no cambian: no volver a guardar periodos antiguos. Antes de enviar la siguiente, revisar a mano lo que devuelva:

```sql
SELECT 'varias devoluciones' AS caso, i.tenant_id, i.owner_id, i.invoice_number
  FROM invoice_refunds r JOIN invoices i ON i.id = r.invoice_id
 WHERE r.via <> 'credit' AND i.owner_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM owner_statements s WHERE s.owner_id = i.owner_id)
 GROUP BY i.tenant_id, i.owner_id, i.invoice_number
HAVING count(DISTINCT to_char(r.created_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM')) > 1
UNION ALL
SELECT 'devuelto por el banco', i.tenant_id, i.owner_id, i.invoice_number
  FROM payments p JOIN invoices i ON i.id = p.invoice_id
 WHERE p.returned_at IS NOT NULL AND i.owner_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM owner_statements s WHERE s.owner_id = i.owner_id
     AND (p.paid_at AT TIME ZONE 'Europe/Madrid')::date BETWEEN s.period_start AND s.period_end);
```

## §328. Accesos y automatizaciones (2026-12-28)

Primeras tareas de la fase 3. Sin variables nuevas.

- **Accesos (#1217).** Si una controladora trae un código que TrasterOS ya había quitado, se manda quitar otra vez y se avisa al equipo. Al sustituir o desconectar un equipo, desenchufar el anterior.
- **Gateway.** El cambio de la Raspberry (dejar de escribir si la nube no la reconoce, inventario cada hora) necesita publicar una versión nueva del gateway; hasta entonces sigue igual.
- **Automatizaciones (#1216).** Migración `20270723100000_automation_run_idempotency` (aditiva). Una regla escribe una sola vez por hecho y los envíos con retraso salen como «Programado». El historial de ejecuciones anterior a `RETENTION_COMMUNICATIONS_DAYS` se borra en la primera limpieza. Comprobar si alguna regla tiene condiciones guardadas, que no se aplican: `SELECT count(*) FROM automation_rules WHERE conditions <> '{}'::jsonb;`

## §329. Entorno de staging (2026-12-31)

Rama `develop`, stack propio (`docker-compose.staging.yml`) e imágenes `develop`. Montaje, uso, paso a producción, refresco de datos y vuelta atrás: **`docs/STAGING.md`**.

- **Producción no cambia**: mismo compose, mismas etiquetas (`latest`, `sha-<commit>`) y mismas variables. No definir en ella `APP_ENV`.
- A `main` solo se llega desde `develop` (o una rama `hotfix/…`).
- Los nombres `api-staging`, `files-staging` y `mail-staging` quedan reservados como identificador de negocio. Sin migración.

## §330. Qué se para cuando un negocio no puede actuar (2026-12-31)

Sin migración ni variables. Vale para un negocio **suspendido** (como hasta ahora), **dado de baja** o en **solo lectura** por no pagar la suscripción:

- Sus impagos no avanzan (cada día se aplazan un día), no se cobra solo a sus inquilinos, no se prepara la remesa SEPA y sus correos quedan en espera. Al volver, siguen donde estaban; un correo con más de 30 días en espera se omite.
- En solo lectura sí salen los correos que responden al inquilino (firma, primer pago, pago recibido, reserva caducada, código de acceso).
- Las puertas y los códigos no cambian. La facturación mensual tampoco.
- La primera pasada tras desplegar aplica esto a los negocios que ya estén en esos estados. Un corte de acceso ya hecho **no se deshace solo**: revisarlo en la ficha del inquilino.

## §331. El inquilino conserva su acceso con el negocio parado (2026-12-31)

Sin migración ni variables. Con un negocio **suspendido o dado de baja**, sus inquilinos pueden entrar en el área de clientes, abrir la puerta y ver su código; lo demás responde 403. Antes se cerraba entera. Un acceso cortado por impago sigue cortado. Api y web juntos.

## §332. Cierre ordenado del api y del worker (2026-12-31)

Sin migración. Al parar, esperan hasta 60 s a las tareas programadas en curso, y los compose les dan 90 s (`stop_grace_period`). Un «Update the stack» puede tardar algo más en parar si coincide con una tarea larga.

## §333. Reintentos largos de los mensajes (2026-12-31)

Sin migración. Correo, mensajes y automatizaciones se reintentan durante unas cuatro horas (antes, 15 segundos). Un envío cortado a medias se recupera solo: el correo se reenvía y el WhatsApp queda como fallido. Api y worker juntos.

## §334. Fallos de las tareas programadas a la vista (2026-12-31)

Sin migración. Los fallos que una tarea atrapaba y seguía (un contrato, un negocio, un envío) ahora la marcan como fallida en «Sistema y colas», y a la tercera vez seguida avisa. Al principio pueden salir avisos de cosas que ya fallaban sin verse.

## §335. El API exige ENABLE_WORKERS_IN_API en producción (2026-12-31)

Sin migración. Con `NODE_ENV=production`, el API no arranca si falta `ENABLE_WORKERS_IN_API`. Los compose de Portainer y de staging ya la ponen a `false`. El worker carga además productos y planes de pago, para enterarse de las facturas que cobra o anula.

## §336. Retomar tareas cortadas e informes con margen (2026-12-31)

Migración `20270729100000_cron_run_finished` (dos columnas en `cron_runs`; se aplica sola). Una tarea diaria cortada por una caída se repite ese mismo día pasados 75 minutos, solo en las que no duplican cobros ni correos (`RESUMABLE_CRONS`). El informe mensual, el de posiciones y los resúmenes semanales tienen varios días de margen si el servidor estaba parado. Api, worker y web juntos.

## §337. Repasos de lo que cuelga de un evento (2026-12-31)

Sin migración. Si un reinicio o un fallo se come un evento, ahora se recupera solo: el acceso de quien ya pagó (o su primer código), la puerta del trastero nuevo tras un traslado y el cobro automático de una factura recién emitida. Solo lo reciente. Api y worker juntos.

## §338. Accesos del personal ligados a su usuario (2026-12-31)

Migración `20270730100000_access_credential_user` (una columna; se aplica sola). Al crear un acceso temporal de tipo «Equipo» se puede elegir el usuario; al desactivarlo, el acceso se retira. Los accesos ya creados no tienen usuario: hay que retirarlos a mano. Api, worker y web juntos.

## §339. Gateway perdido o robado (2027-01-01)

Sin migración. En la ficha del negocio → Accesos → gateway, «Equipo perdido o robado» desconecta el equipo, cambia todos los PIN del local y los envía por correo; dice a quién hay que avisar a mano. Después: cambiar la contraseña de las controladoras, desenchufar el equipo si aparece y conectar otro (hasta entonces los PIN antiguos pueden seguir abriendo). Api, worker y web juntos.

## §340. Aviso de intentos de adivinar PIN (2027-01-01)

Sin migración. Con 15 códigos rechazados en 10 minutos en una puerta con gateway, el equipo recibe un aviso (como mucho uno cada seis horas por puerta; se apaga con el interruptor de fallos repetidos). No bloquea la puerta. Api, worker y web juntos.

## §341. Remesas SEPA sin la función (2027-01-01)

Sin migración. Sin SEPA en el plan no se prepara la remesa automática; las ya creadas se pueden consultar, descargar, registrar y cancelar. Api, worker y web juntos.

## §342. Funciones que un negocio deja de tener (2027-01-01)

Sin migración. Sin control de accesos en el plan no se emite el PIN al firmar o pagar, salvo si el negocio tiene alguna puerta activa. Sin accesos, subidas de precio o impagos, lo ya creado se puede consultar y cerrar, pero no crear. El menú sigue ocultando esas secciones: se llega por los avisos o por la dirección. Api, worker y web juntos.

## §343. Dos cambios a la vez en un contrato (2027-01-01)

Sin migración. Firmar, finalizar, cancelar, pedir o anular una baja y aceptar una oferta comprueban, con el contrato bloqueado, que nadie lo ha cambiado; la segunda operación recibe «El contrato acaba de cambiar» y no hace nada. Api y worker juntos.

## §344. Quién puede anular una baja (2027-01-01)

Sin migración. Desde el área de clientes solo se anula o se cambia de fecha la baja que pidió el propio inquilino, y antes de la fecha de salida. Las que registra el equipo, no. Api y web juntos.

## §345. Seguro por extra y candado del trastero (2027-01-01)

Sin migración. El extra «Seguros» ya permite asignar un seguro a un contrato. El aviso de la lista de espera y el cambio manual de estado toman el candado del trastero: un cambio simultáneo recibe «El trastero acaba de cambiar de estado». Api y worker juntos.

## §346. Campañas de WhatsApp sin repetidos (2027-01-01)

Sin migración. Cada destinatario se apunta antes de enviarle, así que dos envíos a la vez o un reinicio no repiten el mensaje; uno cortado a medias queda como fallido. Api y worker juntos.

## §347. Vuelta de Redsys a la reserva (2027-01-01)

Sin migración. Solo web.

## §348. Reabrir cuenta y aviso antes de suspender (2027-01-01)

Sin migración. Api, worker y web juntos. Una cuenta dada de baja vuelve con «Reabrir cuenta», en solo lectura. Una cuenta en solo lectura sin ningún correo de fin de prueba ya no se suspende sola: llega un aviso al super admin. Tras desplegar, mirar en la ficha de cada negocio activo si sale «Activo con la suscripción cancelada».

## §349. Contratos y reservas: plazos, traslados y reservas vencidas (2027-01-01)

Sin migración. Api y worker juntos. La reserva online nace con su plazo de pago; un traslado no deja una cuota menor que el descuento y, con un impago abierto, bloquea el trastero de origen; un cambio de cuota programado que falla avisa al equipo; una reserva vencida no impide firmar; la web no anuncia trasteros con reserva pendiente.

## §350. Fase 4: web, área de clientes y bajas por WhatsApp (2027-01-01)

Sin migración. Api, worker y web juntos.

- Un «BAJA» o «STOP» por WhatsApp anota la baja de las ofertas y el asistente no contesta.
- El panel vuelve al inicio de sesión si la sesión se pierde y avisa en una pantalla sin permiso.
- Las pantallas con importes y el área de clientes dicen cuándo algo no ha cargado.
- Al cerrar sesión en el área de clientes, el dispositivo deja de recibir los avisos.
- Premio por recomendar: solo activar contratos importados libres; no se borra un inquilino con fianza, cesión o impago abiertos.

## §351. Fase 4: reservas, referidos, importaciones y bajas (2027-01-01)

Migración `20270731100000_import_batches` (aditiva). Api, worker y web juntos.

- Reserva web: como mucho dos sin pagar por email, seis por conexión y día desde el formulario, y las reservas sin pagar no pueden retener más de la mitad de un tamaño (mínimo tres). La lista de espera pública solo admite tamaños agotados.
- Si se devuelve todo al recomendado, el premio sin descontar se anula; si ya se descontó, se avisa al equipo.
- El repaso de inventario avisa de reservas por borradores olvidados y de cedidos con contrato.
- Importar: avisa de un fichero repetido, se puede deshacer y los inquilinos importados no disparan las automatizaciones de alta.
- La web de un negocio dado de baja no se sirve; en su ficha ya no se editan país ni divisa.
- Un correo reintentado lleva la misma clave en Resend; WhatsApp añade el 34 a los números sin prefijo.

## §352. Fase 6: rendimiento (2027-01-02)

Migraciones `202708011…` (14 índices, `CONCURRENTLY`, sin bloquear escrituras). Api, worker y web juntos.

- **PostgreSQL** arranca con parámetros para 2 CPU y 8 GB compartidos (`POSTGRES_SHARED_BUFFERS`, `…_EFFECTIVE_CACHE_SIZE`, `…_WORK_MEM`, `…_MAX_CONNECTIONS`): al actualizar el stack, el contenedor de Postgres se recrea (unos segundos sin base de datos).
- **Conexiones**: `DATABASE_POOL_SIZE` (10) por cliente. Sin conexión libre se responde 503.
- **Colas**: `BILLING_CONCURRENCY` (2), `DUNNING_CONCURRENCY` (3), `PAYMENTS_CONCURRENCY` (3).
- Si un índice fallara a medias queda como inválido: borrarlo (`DROP INDEX CONCURRENTLY`), `prisma migrate resolve --rolled-back <migración>` y redesplegar.
- El límite de memoria del contenedor de PostgreSQL sube a 2 GB (`POSTGRES_MEM_LIMIT`). Si esa variable está puesta en Portainer, manda sobre este valor.

## §353. Fase 3: accesos y automatizaciones (2027-01-02)

Sin migración. Api, worker y web juntos.

- Abrir un mantenimiento de gateway, o guardar la clave SSH, pide el código de verificación; sin la verificación en dos pasos, la contraseña.
- La dirección de una controladora tiene que ser `https://`.
- Un gateway que pierde su almacén local (`storeReset`) vuelve a recibir sus códigos. El programa del gateway necesita la versión con ese cambio.
