import { aiCostUsd, aiModelPrice, aiPriceSource, setCustomAiPrices } from '../ai-pricing';

const FALLBACK = { inputPerMTokUsd: 3, outputPerMTokUsd: 15 };

describe('precios escritos a mano', () => {
  afterEach(() => setCustomAiPrices([]));

  it('valen para un modelo sin precio conocido, sin distinguir mayúsculas', () => {
    expect(aiPriceSource('Mi-Modelo')).toBe('estimate');
    setCustomAiPrices([{ model: 'mi-modelo', inputPerMTokUsd: 1, outputPerMTokUsd: 2 }]);
    expect(aiPriceSource('Mi-Modelo')).toBe('custom');
    expect(aiCostUsd('Mi-Modelo', 1_000_000, 1_000_000, FALLBACK)).toBe(3);
  });

  it('no pisan el precio de un modelo conocido', () => {
    setCustomAiPrices([{ model: 'gpt-4o-mini', inputPerMTokUsd: 99, outputPerMTokUsd: 99 }]);
    expect(aiPriceSource('gpt-4o-mini')).toBe('known');
    expect(aiModelPrice('gpt-4o-mini', FALLBACK).inputPerMTokUsd).toBe(0.15);
  });
});
