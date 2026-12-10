import { isInQuietHours, parseAlertChannelsOff, quietHoursEnd } from '@storageos/shared';

import { AiProvider, AiProviderError } from '../../ai/ai-provider';
import { MonitoredAiProvider } from '../../ai/monitored-ai-provider';
import { decideDelivery, reminderMinutes, type AlertDeliveryPrefs } from '../alert-delivery';
import { durationText } from '../alert-incidents';

import type { AiCompletion } from '../../ai/ai-provider';
import type { AiHealthRecorder } from '../../ai/monitored-ai-provider';

const quiet = { enabled: true, start: '22:00', end: '08:00' };
const prefs = (over: Partial<AlertDeliveryPrefs> = {}): AlertDeliveryPrefs => ({
  channelsOff: {},
  quiet,
  reminderHours: null,
  resolvedNotices: false,
  ...over,
});

describe('Centro de alertas: canales y horas de silencio', () => {
  it('el silencio cruza la medianoche y va en hora de España', () => {
    // 23:30, 07:59, 08:00 y 12:00 en Madrid (invierno, UTC+1).
    const at = ['22:30', '06:59', '07:00', '11:00'].map((t) =>
      isInQuietHours(new Date(`2027-01-15T${t}:00Z`), quiet),
    );
    expect(at).toEqual([true, true, false, false]);
    expect(isInQuietHours(new Date('2027-01-15T22:30:00Z'), { ...quiet, enabled: false })).toBe(
      false,
    );
  });

  it('termina a la hora elegida del mismo día o del siguiente, también al cambiar la hora', () => {
    expect(quietHoursEnd(new Date('2027-01-15T22:30:00Z'), quiet).toISOString()).toBe(
      '2027-01-16T07:00:00.000Z',
    );
    expect(quietHoursEnd(new Date('2027-01-16T02:00:00Z'), quiet).toISOString()).toBe(
      '2027-01-16T07:00:00.000Z',
    );
    // La noche del 27 al 28 de marzo de 2027 se adelanta el reloj: las 08:00 son las 06:00 UTC.
    expect(quietHoursEnd(new Date('2027-03-27T22:00:00Z'), quiet).toISOString()).toBe(
      '2027-03-28T06:00:00.000Z',
    );
  });

  it('lo crítico ni se desmarca ni se calla', () => {
    const off = parseAlertChannelsOff({
      system: ['email'],
      daily: ['slack', 'push', 'cualquiera'],
      inventado: ['email'],
    });
    expect(off).toEqual({ daily: ['slack'] });
    const night = new Date('2027-01-15T23:30:00Z');
    expect(decideDelivery(prefs(), 'system', 'telegram', night).action).toBe('send');
    expect(decideDelivery(prefs(), 'security', 'email', night).action).toBe('send');
    expect(decideDelivery(prefs(), 'daily', 'email', night).action).toBe('hold');
    expect(decideDelivery(prefs({ channelsOff: off }), 'daily', 'slack', night).action).toBe('off');
    // Una prueba no está en la tabla: sale siempre.
    expect(decideDelivery(prefs(), 'test', 'slack', night).action).toBe('send');
  });

  it('recordatorios: el ritmo del aviso, el elegido o ninguno', () => {
    expect(reminderMinutes(null, 24)).toBe(1440);
    expect(reminderMinutes(6, 24)).toBe(360);
    expect(reminderMinutes(0, 24)).toBe(0);
  });

  it('cuánto ha durado, en palabras', () => {
    expect(durationText(45 * 60_000)).toBe('45 min');
    expect(durationText(200 * 60_000)).toBe('3 h 20 min');
    expect(durationText(52 * 3_600_000)).toBe('2 días y 4 h');
  });
});

describe('IA de la plataforma vigilada', () => {
  class Fake extends AiProvider {
    readonly available = true;
    readonly modelName = 'm';
    error: Error | null = null;
    createMessage(): Promise<AiCompletion> {
      return this.error
        ? Promise.reject(this.error)
        : Promise.resolve({ stopReason: 'end_turn', content: [] });
    }
  }
  const request = { system: '', messages: [], tools: [] };

  it('anota éxitos y fallos, también con otro modelo, sin tocar el error', async () => {
    const health = { succeeded: jest.fn(), failed: jest.fn() };
    const inner = new Fake();
    const provider = new MonitoredAiProvider(inner, health as unknown as AiHealthRecorder);
    await provider.createMessage(request);
    expect(health.succeeded).toHaveBeenCalledTimes(1);

    inner.error = new AiProviderError('failed', { status: 401 });
    await expect(provider.forModel('otro').createMessage(request)).rejects.toBe(inner.error);
    expect(health.failed).toHaveBeenCalledWith(inner.error);
  });

  it('la clave propia de un tenant no se vigila', async () => {
    const health = { succeeded: jest.fn(), failed: jest.fn() };
    const provider = new MonitoredAiProvider(new Fake(), health as unknown as AiHealthRecorder);
    await provider.forKey('sk-propia', 'm').createMessage(request);
    expect(health.succeeded).not.toHaveBeenCalled();
  });
});
