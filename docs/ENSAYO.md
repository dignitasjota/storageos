# Ensayo de un despliegue sobre una copia anonimizada

Antes de actualizar producción con migraciones nuevas, se aplican sobre una copia
de sus datos: así los errores de datos y los tiempos se ven antes.

## Qué hace falta

- Un equipo con Docker **que no sea el servidor de producción** (el del dueño o
  un VPS pequeño aparte), con sitio para la base de datos.
- El repositorio (`scripts/rehearsal.sh`).
- Una copia reciente de la base de datos, descifrada (formato «custom» de
  `pg_dump`). Con las copias del stack (`*.dump.gpg`):

  ```sh
  gpg --decrypt --output copia.dump db-AAAAMMDD-HHMMSS.dump.gpg
  ```

La copia descifrada tiene datos personales reales: guárdala solo mientras dure el
ensayo y bórrala al terminar.

## Cómo

Con la PR fusionada y las imágenes publicadas, **antes** de pulsar «Update the
stack» en Portainer:

```sh
sh scripts/rehearsal.sh copia.dump ghcr.io/dignitasjota/storageos-api:latest
rm copia.dump
```

El script:

1. arranca un PostgreSQL desechable **sin red ni puertos** (no puede tocar otra
   base de datos ni enviar nada);
2. restaura la copia;
3. la anonimiza (`scripts/rehearsal/anonymize.sql`) y se detiene si queda algún
   correo real;
4. aplica las migraciones de la imagen indicada y dice cuántas y cuánto tardan;
5. borra el contenedor y sus datos (`KEEP=1` lo conserva para mirarlo).

Si una migración falla, **no se despliega**: se corrige con otra PR.

## Límites

- Las migraciones ven los datos **anonimizados**: importes, fechas, estados y
  relaciones son los reales; los textos no. Una migración que dependa del
  contenido de un texto (normalizar teléfonos, por ejemplo) no queda probada con
  estos datos.
- En JSON se conservan los valores que parecen técnicos. Una columna conservada
  está en la lista de `anonymize.sql`; todo lo demás se sustituye.
- La copia anonimizada no es para publicar: sigue siendo información del negocio
  (importes, volúmenes).
- No prueba la aplicación contra esos datos, solo las migraciones. Para eso haría
  falta un entorno completo aparte, con las claves de otro entorno y todos los
  envíos y cobros en simulado.
