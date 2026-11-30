/**
 * Nota de estrellas de la web pública (`aggregateRating` del JSON-LD).
 *
 * Decisión del dueño: la nota sale de TODAS las valoraciones enviadas con
 * estrellas (1 a 5), sin escoger ninguna; las que se dejaron sin estrellas no
 * entran. Solo se publica si hay al menos `MIN_AGGREGATE_RATING_COUNT`
 * valoraciones con estrellas (el mínimo cuenta valoraciones, no estrellas).
 */

/** Mínimo de valoraciones con estrellas para publicar la nota. */
export const MIN_AGGREGATE_RATING_COUNT = 5;

export interface PublicAggregateRatingDto {
  /** Media de las estrellas, redondeada a 1 decimal. */
  ratingValue: number;
  /** Número de valoraciones con estrellas que forman la media. */
  ratingCount: number;
}

/**
 * Calcula la nota a partir de las estrellas de las valoraciones. `null` (o
 * valores fuera de 1-5) se ignoran. Devuelve null si hay menos de
 * `MIN_AGGREGATE_RATING_COUNT` valoraciones válidas.
 */
export function aggregateRatingFrom(
  ratings: ReadonlyArray<number | null | undefined>,
): PublicAggregateRatingDto | null {
  const valid = ratings.filter(
    (r): r is number => typeof r === 'number' && Number.isFinite(r) && r >= 1 && r <= 5,
  );
  if (valid.length < MIN_AGGREGATE_RATING_COUNT) return null;
  const avg = valid.reduce((sum, r) => sum + r, 0) / valid.length;
  return {
    ratingValue: Math.round(avg * 10) / 10,
    ratingCount: valid.length,
  };
}
