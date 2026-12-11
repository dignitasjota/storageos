-- Estado del servicio: un solo registro y una sola incidencia abierta.
--
-- Sin esto, dos publicaciones a la vez podían crear dos incidencias; al volver
-- a «todo funciona» solo se cerraba una y la otra quedaba con su banner puesto.

-- 1. Si hubiera varias filas de estado, se queda la última publicada.
DELETE FROM platform_service_status
 WHERE id NOT IN (
   SELECT id FROM platform_service_status ORDER BY updated_at DESC, id DESC LIMIT 1
 );

-- 2. Incidencias abiertas de más: se conserva la más reciente solo si el estado
--    publicado no es «todo funciona»; las demás se cierran.
UPDATE platform_service_incidents
   SET resolved_at = now()
 WHERE resolved_at IS NULL
   AND id NOT IN (
     SELECT i.id FROM platform_service_incidents i
      WHERE i.resolved_at IS NULL
        AND EXISTS (SELECT 1 FROM platform_service_status s WHERE s.status <> 'ok')
      ORDER BY i.started_at DESC, i.id DESC
      LIMIT 1
   );

-- 3. El banner de una incidencia cerrada deja de verse.
UPDATE platform_banners b
   SET ends_at = now(), updated_at = now()
  FROM platform_service_incidents i
 WHERE b.service_incident_id = i.id
   AND i.resolved_at IS NOT NULL
   AND (b.ends_at IS NULL OR b.ends_at > now());

CREATE UNIQUE INDEX platform_service_status_single_row
  ON platform_service_status ((true));
CREATE UNIQUE INDEX platform_service_incidents_one_open
  ON platform_service_incidents ((true)) WHERE resolved_at IS NULL;
