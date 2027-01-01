# Staging y producción

Dos entornos en el mismo servidor, cada uno con su stack en Portainer:

|                        | Staging                            | Producción                     |
| ---------------------- | ---------------------------------- | ------------------------------ |
| Rama                   | `develop`                          | `main`                         |
| Compose                | `docker-compose.staging.yml`       | `docker-compose.portainer.yml` |
| Imágenes               | `:develop` y `:develop-<commit>`   | `:latest` y `:sha-<commit>`    |
| Web                    | https://staging.trasteros.pro      | https://trasteros.pro          |
| Datos                  | copia anonimizada                  | reales                         |
| Correos, cobros, AEAT… | simulados (los correos, a Mailpit) | reales                         |
| Quién despliega        | el dueño, a mano                   | el dueño, a mano               |

Las imágenes las compila GitHub; el servidor solo las descarga. **Nada se despliega solo.**

## 1. El día a día

1. Cada cambio va en su rama y su PR **contra `develop`**. Con la CI en verde se fusiona.
2. GitHub compila y mueve la etiqueta `develop` (unos 15 minutos; pestaña Actions →
   «Imágenes Docker»). Hasta que no acaba en verde, no hay nada nuevo que desplegar.
3. **Staging**: Portainer → stack de staging → «Pull and redeploy» con «Re-pull image».
   Aplica las migraciones solo.
4. Se prueba en staging.
5. **Aprobar**: el dueño dice que está bien y se abre la PR **de `develop` a `main`**, que
   se fusiona con «Create a merge commit» (nunca «squash»: las ramas dejarían de cuadrar).
   A `main` no se puede llegar desde otra rama: lo impide la comprobación «Viene de develop».
6. GitHub compila esa versión para producción y mueve `latest`.
7. **Producción**: Portainer → stack de producción → «Pull and redeploy» con «Re-pull
   image». Si la versión trae migraciones, antes: copia de seguridad (`backup-now`) y
   leer su apartado de `docs/DEPLOYMENT.md`.

**Dependabot**: GitHub lee `dependabot.yml` de `main`, así que hasta el primer paso de
`develop` a `main` abre sus PR contra `main`: se les cambia el destino a `develop`.

La versión aprobada se vuelve a compilar porque la web lleva dentro las direcciones de su
entorno: el código es el mismo, la imagen no.

**Arreglo urgente**: rama `hotfix/…` desde `main`, PR a `main`, y después otra PR de `main`
a `develop` para no perderlo.

**Qué versión hay puesta**: `https://api-staging.trasteros.pro/health/ready` dice el commit
y la última migración. O, desde un equipo con el repositorio:
`sh scripts/check-deploy.sh https://api-staging.trasteros.pro https://staging.trasteros.pro`.

## 2. Montarlo (una vez)

1. **DNS**: `staging`, `api-staging`, `files-staging` y `mail-staging` de `trasteros.pro`,
   a la IP del servidor.
2. **Stack**: Portainer → Stacks → Add stack → Repository. Rama `refs/heads/develop`,
   fichero `docker-compose.staging.yml`. Sin «GitOps updates» ni webhook.
3. **Variables**: `docs/staging.env.template`. Todas las claves, nuevas. `POSTGRES_USER` y
   `POSTGRES_DB` son los que ya tiene el volumen `storageos-staging-postgres-data`.
4. `STAGING_ANONYMIZE` con el nombre de la base autoriza a anonimizar los datos que ya
   están en ese volumen. **Deploy.** Por orden, corren y terminan (`exited (0)`):
   `staging-roles`, `staging-migrate`, `staging-gate` (anonimiza y comprueba) y
   `staging-seed` (usuarios de prueba). Si uno falla, la aplicación no arranca: el motivo
   está en su registro.
5. **Nginx Proxy Manager**: conectarlo a la red `storageos-staging-proxy` (Portainer →
   contenedor de NPM → «Join a network»). Si se recrea ese contenedor, hay que repetirlo.
   Proxy Hosts, con esquema `http`, SSL y «Force SSL»:

   | Dominio                       | Destino                | Advanced                    |
   | ----------------------------- | ---------------------- | --------------------------- |
   | `staging.trasteros.pro`       | `staging-web:3000`     |                             |
   | `api-staging.trasteros.pro`   | `staging-api:3001`     | `client_max_body_size 13m;` |
   | `files-staging.trasteros.pro` | `staging-minio:9000`   | `client_max_body_size 50m;` |
   | `mail-staging.trasteros.pro`  | `staging-mailpit:8025` | (con «Websockets Support»)  |

6. Quitar `STAGING_ANONYMIZE` de las variables.

**Memoria.** Los topes suman unos 3,5 GB (el uso normal es bastante menor). En un servidor
compartido, mirar antes la libre; se bajan con las variables `*_MEM_LIMIT`. Con poco margen,
parar el stack de staging cuando no se use. Si falta procesador, producción va delante.

**Disco.** Cada actualización deja las imágenes anteriores: Portainer → Images → borrar las
«Unused».

## 3. Entrar

| Dónde                                     | Usuario                               | Contraseña               |
| ----------------------------------------- | ------------------------------------- | ------------------------ |
| Panel admin (`/admin`)                    | `STAGING_ADMIN_EMAIL`                 | `STAGING_ADMIN_PASSWORD` |
| Panel de cualquier negocio                | `propietario@example.invalid`         | `STAGING_USER_PASSWORD`  |
| — con otros permisos                      | `gestor@…`, `empleado@…`, `lectura@…` | la misma                 |
| Área de clientes (`/portal/login?slug=…`) | `cliente@example.invalid`             | la misma                 |
| Correos (`mail-staging`)                  | el de `MAILPIT_UI_AUTH`               | el de `MAILPIT_UI_AUTH`  |

El identificador de cada negocio: `guardalo` conserva el suyo; los demás son `negocio-01`,
`negocio-02`… (los lista el registro de `staging-seed`). Cambiar las contraseñas = cambiar
la variable y desplegar.

La web lleva el distintivo «STAGING · datos de prueba» y no se indexa.

## 4. Qué funciona y qué se simula

Todo corre de verdad (tareas programadas, colas, facturación, escalado de impagos, PDF),
menos lo que sale fuera:

- **Correo**: todo a Mailpit, también lo que iría por el dominio de un negocio.
  El bloqueo de salida admite destinos por nombre: el SMTP abre la conexión por
  nombre, así que no hace falta apuntar la IP del contenedor.
- **Cobros, AEAT, WhatsApp, Holded, Google, Meta, SISTRIX**: simuladores, o sin configurar.
- **Puertas**: siempre simuladas; un gateway, un lector o una cámara de verdad recibe 503.
- **IA**: respuestas de demostración. Para usar la real, las cuatro variables del final de
  la plantilla, con una clave creada para staging y con límite de gasto.

Lo impiden tres barreras independientes:

1. **Configuración**: con `APP_ENV=staging` la aplicación no arranca si encuentra una clave
   de un proveedor o una dirección (base de datos, Redis, ficheros, web…) sin «staging».
2. **Aplicación**: un cortafuegos corta cualquier conexión que no sea a sus servicios.
3. **Red**: las redes del API y del worker no tienen salida a internet. Solo la web la
   tiene (para redimensionar las fotos), y no lleva claves ni ve la base de datos.

**Sesiones.** Las cookies del panel de producción valen para todo `.trasteros.pro`, así que
el navegador las manda también a staging. No se mezclan: las de staging se llaman distinto,
las claves son otras y staging no lee las de producción. Aun así, para un aislamiento total
haría falta otro dominio.

**Límites conocidos**: sin salida a internet no hay subdominios ni dominios propios de los
negocios (sus webs están en `/s/<identificador>`), los avisos al móvil no llegan, las fotos
y documentos originales no están y los cambios en una web tardan hasta 60 s en verse.

## 5. Refrescar los datos

La copia lleva datos reales hasta que se anonimiza: que esté en el servidor lo mínimo.

1. Una copia reciente de producción: `*.dump.gpg` del depósito (sin descifrarla), o un
   `pg_dump -Fc`.
2. Parar `staging-api` y `staging-worker` en Portainer.
3. Llevarla a la carpeta `/import` de `storageos-staging-tools`:
   `docker cp db-….dump.gpg storageos-staging-tools:/import/`.
4. Consola de ese contenedor (`/bin/sh`): `staging-db refresh /import/db-….dump.gpg`. Pide
   la contraseña de la copia y la carga aparte; si algo falla, los datos de antes siguen.
5. En la misma consola: `rm /import/*`.
6. Parar el stack y borrar el volumen `storageos-staging-redis-data` (colas de los datos
   anteriores). **Comprobar que el nombre lleva `staging`.**
7. «Update the stack»: aplica las migraciones pendientes, anonimiza, comprueba y crea los
   usuarios de prueba. Mientras no termine bien, la aplicación no arranca.

La base anterior queda como `<nombre>_old` hasta el siguiente refresco.

## 6. La anonimización

`scripts/staging/anonymize.sql`, repetible. Conserva identificadores, importes, fechas,
estados, números de contrato y factura, códigos de trastero y todas las relaciones.

- **Se borra**: sesiones, claves de API, webhooks, tarjetas, certificados, conexiones con
  proveedores, gateways, controladoras, cámaras, passkeys, avisos push y las referencias a
  documentos y fotos.
- **Se inventa**: nombres, DNI/CIF (válidos), teléfonos (con un prefijo que no existe),
  correos (`@example.invalid`), negocios, locales y tipos de trastero.
- **Se genera después**: usuarios de prueba, un PIN nuevo por acceso y un IBAN de ejemplo
  por mandato.
- **Todo el texto restante** se sustituye por `anon-…`, también el de columnas nuevas.
- **De GUÁRDALO** se conservan nombre, identificador, locales y ciudad; nada de sus
  inquilinos. Otro negocio, o ninguno: `STAGING_KEEP_SLUG`.

Al terminar comprueba que no queden secretos ni IBAN, que ninguna relación esté rota y que
no falte ni una fila; si algo no cuadra, la base no se da por anonimizada.

**No puede tocar producción**: exige `APP_ENV=staging`, un servidor PostgreSQL con
«staging» en el nombre, la marca que solo pone este stack y que va atada a ese servidor, y
que nadie esté conectado ni la haya usado en los últimos 10 minutos.

Los datos siguen teniendo importes y volúmenes reales: no son para publicar. La CI prueba
la anonimización en cada PR (`scripts/staging/test.sh`).

**Al añadir código**: un proveedor nuevo necesita su simulador en `FORCED` y sus claves en
`FORBIDDEN` (`apps/api/src/common/staging/staging.ts`); una tabla con claves obligatorias
(`NOT NULL`), su sitio en la lista de borrado de `anonymize.sql`.

## 7. Volver atrás

**Solo el código** (la versión no traía migraciones, o eran compatibles): variable
`IMAGE_TAG` del stack y desplegar.

- Staging: `develop-<commit>` · Producción: `sha-<commit>`
- Los commits están en Actions → «Imágenes Docker», o en Packages.
- **Quitar `IMAGE_TAG` después**: con ella puesta, las versiones nuevas no llegan.

Prisma no deshace migraciones: la versión anterior corre sobre la base ya migrada. Las
migraciones siguen las reglas de `docs/MIGRACIONES.md` para que eso funcione; si una no lo
permite, lo dice su apartado de `docs/DEPLOYMENT.md`.

**También los datos**: en staging, refrescar (§5). En producción, restaurar la copia hecha
antes de desplegar (`docs/RUNBOOK.md`); se pierde lo posterior.

En los dos casos hay que revertir también el cambio en `develop` (`git revert` en una PR), o
volverá en el siguiente despliegue.
