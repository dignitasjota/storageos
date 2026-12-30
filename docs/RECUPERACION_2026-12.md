# Recuperación del servidor de producción (diciembre de 2026)

Registro de lo hecho tras el fallo del VPS de producción y de lo que queda para volver a la normalidad.

## Qué pasó

El servidor dejó de responder (CPU al 100 %, después sin arranque ni SSH) por un fallo grave del sistema de archivos. No había copias en el proveedor. Se montó un VPS nuevo y se recuperaron PostgreSQL, MinIO y Redis. El 30-12-2026 el dueño confirmó que la web funciona en el servidor nuevo.

## Versiones

Las imágenes que se pudieron recuperar correspondían al commit `e68635da6` (22-12-2026). Sobre él se creó la rama `recovery/production-2026-12-29`, que está en GitHub **sin fusionar**.

| Etiqueta de la imagen | Commit      | Contenido                                                              |
| --------------------- | ----------- | ---------------------------------------------------------------------- |
| `recovery-2026-12-29` | `3fee2a120` | Solo API: primer arranque sin tareas y sin escrituras                  |
| `recovery-a00fcc235`  | `a00fcc235` | API y worker con colas pausadas; validadas en un stack aislado del VPS |
| `recovery-e3dce8d2a`  | `e3dce8d2a` | API y worker con los bloqueos completos; sin probar en el VPS          |

`latest` no se modificó. Comprobar en Portainer qué etiqueta está en uso antes de cambiar nada.

## Qué hace la rama de recuperación

Se activa con `RECOVERY_WORKER_MODE=true`, **en la API y en el worker**. Bloquea cobros, webhooks entrantes, envíos, escrituras públicas y del área de clientes, acciones físicas sobre accesos y varias acciones manuales destructivas. Mantiene la operativa del personal: clientes, trasteros, reservas, firma sin credenciales, facturas, pagos manuales y PDF. El worker solo procesa los PDF de facturas.

Otras variables: `ENABLE_WORKERS_IN_API=false`, `DISABLE_SCHEDULED_TASKS=true`, `RECOVERY_QUEUE_ALLOWLIST=billing` (worker) y `RECOVERY_READ_ONLY=false`.

La numeración de `docs/DEPLOYMENT.md §308-§309` de esa rama **no coincide** con la de `main`.

## Relación con `main`

`main` tiene su propio modo de recuperación, `RECOVERY_MODE` (ver `docs/RUNBOOK.md`). La rama de emergencia **no se fusiona**: son dos mecanismos parecidos y chocan en más de veinte ficheros. Queda pendiente compararlos y llevar a `main` lo que falte, en PR pequeñas.

## Antes de volver a la versión normal

1. Confirmar que las copias están activas y salen del servidor (`docs/RUNBOOK.md §1-§2`) y ensayar una restauración (§6).
2. Ensayar en un stack aislado, con una copia de la base de datos, la actualización desde `e68635da6` hasta `main`, incluidas sus migraciones y Node 24.
3. Conciliar lo ocurrido durante el corte (`docs/RUNBOOK.md §5`): cobros y suscripciones en las pasarelas, avisos de pago rechazados, envíos fiscales y correos pendientes.
4. Seguir `docs/DEPLOYMENT.md` en orden desde la versión del 22-12.

## Cosas a recordar

- Los correos encolados caducan a las 48 horas; los webhooks salientes no caducan.
- Redsys no reintenta los avisos que se rechazaron: hay que conciliarlos a mano.
- Una revocación de acceso hecha en recuperación no llega a los terminales.
- El gateway de accesos no se ha verificado dentro de la recuperación.
