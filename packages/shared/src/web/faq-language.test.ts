import { describe, expect, it } from 'vitest';

import { faqQuestionLooksEnglish } from './faq-language';

describe('faqQuestionLooksEnglish', () => {
  it('detecta una pregunta en inglés', () => {
    expect(faqQuestionLooksEnglish('What are your opening hours?')).toBe(true);
    expect(faqQuestionLooksEnglish('how much does a unit cost')).toBe(true);
    expect(faqQuestionLooksEnglish('Do you offer insurance?')).toBe(true);
  });
  it('no confunde preguntas en español', () => {
    expect(faqQuestionLooksEnglish('¿Qué horario tenéis?')).toBe(false);
    expect(faqQuestionLooksEnglish('Cómo reservo un trastero')).toBe(false);
    expect(faqQuestionLooksEnglish('Dónde estáis')).toBe(false);
    expect(faqQuestionLooksEnglish('')).toBe(false);
    expect(faqQuestionLooksEnglish(null)).toBe(false);
  });
});
