# Migraciones sobre tablas con datos

El servicio `migrate` aplica las migraciones en cada despliegue, **con el API y el
worker anteriores todavía atendiendo**. Cada fichero es una transacción y no hay
migración inversa. Con estas reglas un cambio de esquema no para la aplicación.

## Reglas

1. **Nunca editar una migración ya aplicada.** Se crea otra.
2. **El prefijo es un contador**, no la fecha de hoy: tiene que ser mayor que el de
   la última de `main`.
3. Si toca tablas que ya existen, empieza con `SET lock_timeout = '5s';`. Si la
   tabla está ocupada, la migración falla en vez de dejar en cola todas las
   consultas (se reintenta: §Si falla).
4. **Índices en tablas grandes**: `CREATE INDEX CONCURRENTLY`, solo, en su propia
   migración (con más de una sentencia va en bloque de transacción y falla).
5. **Claves ajenas y `CHECK`** en tablas grandes: `NOT VALID` y, **en otra
   migración**, `VALIDATE CONSTRAINT` (en la misma, el bloqueo dura hasta el final
   y no se gana nada).
6. **Rellenos**: no en la migración, sino por lotes desde una tarea del worker.
7. **Ampliar, migrar, contraer.** Para renombrar o borrar una columna: (a) añadir
   la nueva y escribir en las dos, (b) rellenar y leer de la nueva, (c) en otro
   despliegue, borrar la vieja. Así la imagen anterior sigue funcionando.
8. Tabla nueva: con `tenant_id`, RLS y política; global, `REVOKE ALL … FROM
storageos_app` y apuntarla en `scripts/app-role-privileges.sql`.

Plantilla: `packages/database/prisma/migration-template.sql`.

`packages/database/tests/migration-rules.test.ts` (en la CI) comprueba el nombre,
las marcas repetidas, los índices, las restricciones, los rellenos y
`lock_timeout` de las migraciones nuevas. Las tablas grandes están en
`tests/migration-rules.ts`. Una excepción razonada se declara en el propio fichero:
`-- migracion-segura: <motivo>`.

## Antes de desplegar migraciones

En la consola del contenedor `backup`: `backup-now`. No lanzar el despliegue
mientras haya una copia en marcha: el volcado bloquea los cambios de esquema (con
`lock_timeout` la migración fallaría).

## Si falla una migración

El despliegue se queda en `migrate` en rojo; `api` y `worker` nuevos no arrancan.
Los registros de `migrate` dicen qué sentencia ha fallado. Los siguientes intentos
responden **P3009** («found failed migrations») hasta resolverlo.

1. Entender la causa. Una migración normal se deshace entera (es una transacción).
2. Un índice `CONCURRENTLY` que falla deja un índice inválido; hay que borrarlo:

   ```sql
   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
   DROP INDEX CONCURRENTLY "nombre_del_indice";
   ```

3. Marcarla como deshecha, en la consola de `api` (o de cualquier contenedor con
   su imagen), con el usuario **administrador** de la base:

   ```sh
   cd /app/node_modules/@storageos/database
   DATABASE_URL="$DATABASE_ADMIN_URL" node /app/node_modules/prisma/build/index.js \
     migrate resolve --rolled-back <nombre_de_la_migración>
   ```

   Si `api` no está en marcha, hacerlo desde Portainer con un contenedor suelto de
   la imagen `storageos-api`, en la red `storageos-net` y con esa variable.

4. Si fue por `lock_timeout`, volver a desplegar en un momento tranquilo. Si el
   error está en la migración, corregirla (no llegó a aplicarse) con un commit
   nuevo y desplegar la imagen nueva.

## Volver a la imagen anterior

`IMAGE_TAG=sha-<commit>` en el stack y «Update the stack». El esquema **no**
retrocede: la imagen antigua arranca sobre el esquema nuevo.

- Si la migración solo añadía tablas, columnas o índices, funciona.
- Si borraba, renombraba o endurecía algo (por eso la regla 7), no volver atrás:
  corregir hacia delante. Como último recurso, restaurar la copia previa
  (`docs/RUNBOOK.md`), perdiendo lo escrito desde entonces.
