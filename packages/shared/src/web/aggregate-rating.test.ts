import { describe, expect, it } from 'vitest';

import {
  aggregateRatingFrom,
  aggregateRatingLd,
  MIN_AGGREGATE_RATING_COUNT,
} from './aggregate-rating';

describe('aggregateRatingFrom', () => {
  it('no publica nada con menos de 5 valoraciones con estrellas', () => {
    expect(MIN_AGGREGATE_RATING_COUNT).toBe(5);
    expect(aggregateRatingFrom([5, 5, 4, 4])).toBeNull();
  });

  it('no publica si las valoraciones sin estrellas completan el número', () => {
    expect(aggregateRatingFrom([5, 4, 4, null, null, null])).toBeNull();
    expect(aggregateRatingFrom([])).toBeNull();
  });

  it('calcula la media con 5 valoraciones y redondea a 1 decimal', () => {
    // (5+5+4+4+4)/5 = 4.4
    expect(aggregateRatingFrom([5, 5, 4, 4, 4])).toEqual({ ratingValue: 4.4, ratingCount: 5 });
    // (5+4+4+4+3+3)/6 = 3.833… → 3.8
    expect(aggregateRatingFrom([5, 4, 4, 4, 3, 3])).toEqual({ ratingValue: 3.8, ratingCount: 6 });
  });

  it('ignora las valoraciones sin estrellas al contar y al promediar', () => {
    const res = aggregateRatingFrom([5, 5, 5, 5, 5, null, null, undefined]);
    expect(res).toEqual({ ratingValue: 5, ratingCount: 5 });
  });

  it('ignora valores fuera de 1-5', () => {
    expect(aggregateRatingFrom([5, 5, 5, 5, 5, 0, 6])).toEqual({ ratingValue: 5, ratingCount: 5 });
  });
});

describe('aggregateRatingLd (solo donde se ve la nota)', () => {
  it('sin nota o con menos de 5, nada', () => {
    expect(aggregateRatingLd(null)).toEqual({});
    expect(aggregateRatingLd({ ratingValue: 5, ratingCount: 4 })).toEqual({});
  });

  it('con nota, AggregateRating con ratingCount (no reviewCount)', () => {
    expect(aggregateRatingLd({ ratingValue: 4.6, ratingCount: 23 })).toEqual({
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: 4.6,
        ratingCount: 23,
        bestRating: 5,
        worstRating: 1,
      },
    });
  });
});
