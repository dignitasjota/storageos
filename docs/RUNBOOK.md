# Copias y recuperación

Qué se copia, cómo recuperarlo y qué revisar antes de volver a funcionar. Todo se
hace desde Portainer (consola de un contenedor), sin SSH ni ficheros `.env`.

## 1. Qué se copia

El servicio `backup` del stack (perfil `backup`) copia al arrancar y cada 24 h:

| Qué                                             | Dónde queda en el depósito             | Cuánto se guarda                                          |
| ----------------------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| Base de datos, cifrada con GPG (AES-256)        | `postgres/db-AAAAMMDD-HHMMSS.dump.gpg` | Lo que diga el depósito (ver §2); en el servidor, 30 días |
| Ficheros de MinIO, cifrados (nombres incluidos) | `files/current/…`                      | Igual que el original                                     |
| Ficheros borrados o cambiados                   | `files/versions/<fecha>/…`             | 90 días (`BACKUP_FILES_VERSION_DAYS`)                     |

Redis no se copia: guarda colas y límites, no datos del negocio.

Las horas de los nombres van en UTC.

**Avisos.** Si pasan 26 h sin una copia correcta, el super admin recibe el aviso de
sistema (panel, móvil, correo y Telegram/Slack). El plazo se cambia con
`BACKUP_MAX_AGE_HOURS` (`0` = sin aviso). Como ese aviso lo da la propia
aplicación, si cae el servidor entero no sale: para eso está `BACKUP_PING_URL`
(un vigilante externo al que se llama tras cada copia; si deja de recibir la
llamada, avisa él).

## 2. Ponerlo en marcha (lo hace el dueño)

1. **Depósito** en Backblaze B2 (u otro compatible con S3), privado, en la UE:
   - **Object Lock** activado al crearlo, con retención por defecto de 30 días.
     Así quien entre en el servidor no puede destruir las copias.
   - Regla de ciclo de vida: borrar las versiones ocultas a los 30 días y los
     objetos de `postgres/` a los 90 días (o el plazo que se decida).
2. **Clave de aplicación** limitada a ese depósito.
3. Variables del stack en Portainer: `COMPOSE_PROFILES` (añadir `backup`),
   `BACKUP_GPG_PASSPHRASE`, `BACKUP_FILES_PASSWORD` (opcional; si no, la
   anterior), `B2_ENDPOINT`, `B2_BUCKET`, `B2_REGION`, `B2_ACCESS_KEY_ID`,
   `B2_SECRET_ACCESS_KEY` y, recomendable, `BACKUP_PING_URL`.
4. «Update the stack» con «Re-pull image».
5. En la consola del contenedor `backup`: `backup-now`. Debe terminar con
   «base de datos copiada» y «ficheros copiados».
6. Hacer un ensayo (§6) antes de darlo por bueno.

### Dónde guardar las claves

En un gestor de contraseñas **fuera del servidor**, con copia impresa en sitio
seguro. Sin ellas las copias no sirven:

- `BACKUP_GPG_PASSPHRASE` y `BACKUP_FILES_PASSWORD`: abren las copias.
- `MASTER_ENCRYPTION_KEY` (y `ENCRYPTION_KEYS`, `ENCRYPTION_ACTIVE_KEY`,
  `LINK_SIGNING_KEYS`): sin ellas se pierden IBAN, certificados de la AEAT,
  claves de pasarelas y verificación en dos pasos.
- **Todas las variables del stack** (exportarlas desde Portainer cada vez que
  cambien): contraseñas de Postgres, Redis y MinIO, secretos JWT,
  `INTERNAL_API_TOKEN`, claves VAPID, Stripe, correo, etc.
- La clave de B2 y el nombre del depósito.
- El acceso a GitHub (imágenes), al DNS y al servidor.

## 3. Modo recuperación (`RECOVERY_MODE`)

Con `RECOVERY_MODE=true` el API y el worker arrancan **sin efectos fuera**:

- No se ejecuta ninguna tarea programada (cobros, recurrente, impagos, avisos,
  renovaciones, caducidades…) y las colas no tienen quien las consuma.
- No sale ninguna conexión salvo a Postgres, Redis, MinIO y la web interna: ni
  correo, ni WhatsApp, ni Telegram, ni pasarelas, ni la AEAT, ni webhooks, ni
  cerraduras HTTP o MQTT.
- Cobrar, preparar un pago con Redsys o crear una remesa SEPA responde 503.
- El gateway no recibe órdenes ni configuración: **sigue abriendo con los
  códigos que ya tiene**. Las puertas que dependen de una orden del servidor no
  se abren desde el panel.
- El panel funciona para consultar y para **registrar a mano** lo cobrado.
- El servicio `backup` no copia (para no subir datos a medio restaurar).

Se ve en `GET /health/ready` (`recoveryMode: true`), en Sistema y colas y en el
registro al arrancar. Apagada por defecto. Un valor que no sea `true`/`false`
impide arrancar.

Lo que **no** frena: quien pregunta al servidor si puede abrir
(`/access/verify`) sigue recibiendo respuesta con los datos restaurados.

## 4. Recuperar

### 4.1 Antes de tocar nada

- Anotar la hora del fallo y cuál es la última copia buena: lo ocurrido entre
  ambas hay que conciliarlo (§5).
- Si el servidor sigue vivo y el problema son los datos: en la consola de
  `backup`, `backup-now` (guarda también el estado estropeado).

### 4.2 Servidor nuevo

1. Preparar el servidor, Portainer y Nginx Proxy Manager
   (`docs/DEPLOYMENT.md §1-4`). **No apuntar todavía el DNS.**
2. Crear el stack desde el repositorio con las mismas variables, **más
   `RECOVERY_MODE=true`** y `COMPOSE_PROFILES=backup`. Si se conoce el commit que
   funcionaba, `IMAGE_TAG=sha-<commit>`.
3. Desplegar. Postgres crea el rol de la aplicación, `migrate` crea el esquema y
   la aplicación arranca vacía y frenada.
4. Seguir en §4.3.

### 4.3 Restaurar (servidor nuevo o el mismo)

En el mismo servidor, primero `RECOVERY_MODE=true` y «Update the stack».

En la consola del contenedor `backup`:

```sh
restore-db --list        # copias disponibles, con fecha y tamaño
restore-db latest        # ensayo en la base aparte <base>_restore
```

Revisar los recuentos y las fechas que imprime (negocios, facturas, último cobro,
tablas cerradas al rol de la aplicación, que no puede ser 0). Si son correctos:

```sh
restore-db latest --apply    # pide escribir el nombre de la base
```

La base anterior queda como `<base>_before_<fecha>`: borrarla cuando todo esté
comprobado. Después, «Update the stack» (para que `migrate` aplique lo que falte
sobre la base restaurada) y, en la consola de `backup`:

```sh
restore-files            # qué falta en cada almacén; no copia nada
restore-files --apply    # copia (nunca borra)
```

Un fichero borrado por error: `restore-files --versions` y
`restore-files --apply --version <fecha> <almacén>/<ruta>`.

Reiniciar `api` (vuelve a hacer público el almacén de imágenes) y comprobar:
`/health/ready`, entrar al panel, descargar una factura y un contrato.

## 5. Conciliar antes de quitar el modo recuperación

La copia no sabe lo que pasó después de hacerse. Si se encienden las tareas sin
esto, se puede **volver a cobrar** lo ya cobrado, reclamar o cortar el acceso a
quien pagó y repetir números de factura.

1. **Cobros** hechos después de la copia, y registrarlos en el panel:
   - Stripe: panel → Pagos (cuenta de la plataforma y cuentas conectadas); se
     pueden reenviar los avisos de webhook de ese periodo.
   - Redsys: portal del TPV, operaciones desde la fecha de la copia.
   - GoCardless: Payments y Events.
   - Banco: extracto (se importa en Conciliación) y remesas SEPA enviadas.
     **No volver a subir al banco un fichero ya enviado.**
   - Efectivo y TPV físico: recibos y cierre de caja.
2. **Facturas emitidas** después de la copia: comparar el último número de cada
   serie con los correos enviados (Brevo/Resend) y con la sede de la AEAT. No
   emitir ninguna hasta que la asesoría diga cómo recuperarlas.
3. **Accesos**: revisar las credenciales dadas de baja o cortadas después de la
   copia (vuelven a estar activas) y el personal que se desactivó.
4. **Sesiones y enlaces**: en la consola de `postgres`, `psql -U <admin> -d <base>`:

   ```sql
   -- Las sesiones cerradas después de la copia vuelven a valer: se cierran todas.
   UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL;
   UPDATE super_admin_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
   UPDATE customers SET portal_session_version = portal_session_version + 1
    WHERE deleted_at IS NULL;

   -- Qué saldrá al quitar el freno.
   SELECT status, count(*) FROM communications
    WHERE status IN ('pending','processing') GROUP BY 1;
   SELECT count(*) FROM dunning_actions
    WHERE status = 'scheduled' AND scheduled_for <= now();
   SELECT id, gateway, amount, created_at FROM payments
    WHERE status IN ('pending','processing') ORDER BY created_at;

   -- Correos y mensajes de antes del fallo: no enviarlos ahora.
   UPDATE communications SET status = 'skipped' WHERE status IN ('pending','processing');
   ```

5. Comprobar en cada pasarela los pagos `pending`/`processing` de la lista.
6. Revisar claves de API, contraseñas y certificados cambiados después de la copia.
7. Vaciar las colas: consola de `redis`, `redis-cli -a <contraseña de Redis> FLUSHALL`.
8. Apuntar el DNS (servidor nuevo), poner `RECOVERY_MODE` vacío y «Update the
   stack».
9. `backup-now` y comprobar Sistema y colas. Vigilar el primer día los cobros
   automáticos y el escalado de impagos.

## 6. Ensayar

**Cada 3 meses** (15 minutos, en producción, sin tocar nada): en la consola de
`backup`, `restore-db latest`, mirar los recuentos, borrar la base `_restore` con
la orden que indica, y `restore-files`. Apuntar la fecha y lo que tardó.

**Cada 12 meses** (medio día, en un servidor desechable): el procedimiento
completo de §4.2 y §4.3, hecho por alguien que no lo haya escrito. Con
`RECOVERY_MODE=true` **desde el primer despliegue**, sin apuntar el DNS, con una
clave de B2 **de solo lectura** y sin poner nunca `RECOVERY_MODE` vacío. Borrar
el servidor al terminar (lleva datos personales reales).

Qué pérdida cabe esperar hoy: hasta 24 h de datos (una copia diaria). Bajar de
ahí exige archivado continuo de Postgres, que no está montado.
