import { describe, expect, it } from 'vitest';

import { SecurityEventTypeEnum } from './schemas';
import { SECURITY_EVENT_LABELS, securityReasonLabel } from './security-labels';

describe('etiquetas de seguridad', () => {
  it('todos los tipos de evento tienen nombre', () => {
    for (const type of SecurityEventTypeEnum.options) {
      expect(SECURITY_EVENT_LABELS[type]).toBeTruthy();
    }
  });

  it('un motivo conocido sale en palabras y uno desconocido, tal cual', () => {
    expect(securityReasonLabel('wrong_password')).toBe('Contraseña incorrecta');
    expect(securityReasonLabel('otra_cosa')).toBe('otra_cosa');
    expect(securityReasonLabel(null)).toBe('—');
  });
});
