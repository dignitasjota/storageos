import { whatsappId } from '../whatsapp-number';

describe('whatsappId', () => {
  it('añade el prefijo a un número español sin él y respeta el que ya lo trae', () => {
    expect(whatsappId('600 555 444')).toBe('34600555444');
    expect(whatsappId('+34 600-555-444')).toBe('34600555444');
    expect(whatsappId('+351 912 345 678')).toBe('351912345678');
    expect(whatsappId('123')).toBeNull();
  });
});
