import { sanitizeUrl } from '../../../common/logging/sanitize';
import { aiSpendLevels } from '../ai-spend-watch.service';
import { escapeSlack, oneLine, truncateForTelegram } from '../chat-alerts.service';
import { isDailyAlertHour } from '../platform-alerts.cron';
import { SystemWatchService } from '../system-watch.service';

describe('Avisos al administrador: utilidades', () => {
  it('el aviso diario sale a su hora y se recupera hasta cuatro horas después', () => {
    expect([6, 7, 9, 11, 12].map((h) => isDailyAlertHour(h, 7))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    // La noche del cambio de hora las 02:00 no existen: sale a las 03:00.
    expect(isDailyAlertHour(3, 2)).toBe(true);
  });

  it('Slack no recibe menciones ni enlaces escondidos', () => {
    expect(escapeSlack('<!channel> a & b')).toBe('&lt;!channel&gt; a &amp; b');
  });

  it('Telegram: el mensaje se recorta antes del tope', () => {
    expect(truncateForTelegram('a'.repeat(10_000)).length).toBeLessThan(4096);
    expect(truncateForTelegram('corto')).toBe('corto');
  });

  it('un texto de fuera queda en una línea', () => {
    expect(oneLine('Acme\n- Stripe:  paga ')).toBe('Acme - Stripe: paga');
  });

  it('el webhook de Slack no llega a los registros', () => {
    expect(sanitizeUrl('https://hooks.slack.com/services/T0/B0/secreto')).toBe(
      'https://hooks.slack.com/services/[REDACTED]',
    );
  });

  it('gasto de IA: 80 %, superado y previsión; sin umbral, nada', () => {
    const at = (costUsd: number, projectedUsd: number, dayOfMonth = 10) =>
      aiSpendLevels({ costUsd, projectedUsd, alertUsd: 10, dayOfMonth });
    expect(at(1, 3)).toEqual([]);
    expect(at(4, 12)).toEqual(['projected']);
    expect(at(8, 9)).toEqual(['near']);
    expect(at(11, 30)).toEqual(['reached', 'near', 'projected']);
    // Los primeros días la previsión no vale.
    expect(at(4, 60, 2)).toEqual([]);
    expect(aiSpendLevels({ costUsd: 5, projectedUsd: 9, alertUsd: 0, dayOfMonth: 10 })).toEqual([]);
  });

  it('con Redis caído la vigilancia del sistema avisa igual', async () => {
    const created = jest.fn().mockResolvedValue({});
    const admin = {
      $queryRaw: jest.fn().mockResolvedValue([{ kind: 'system' }]),
      superAdminNotification: { create: created },
      platformAlertSettings: { findFirst: jest.fn().mockResolvedValue(null) },
      platformAlertIncident: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const chat = {
      send: jest.fn().mockResolvedValue({}),
      panelUrl: (p: string) => `https://panel${p}`,
    };
    const emailAdmins = jest.fn().mockResolvedValue(1);
    const sendPending = jest.fn().mockResolvedValue({});
    const queue = {
      get client() {
        return Promise.reject(new Error('ECONNREFUSED'));
      },
    };
    const watch = new SystemWatchService(
      admin as never,
      { crons: jest.fn().mockResolvedValue([]) } as never,
      chat as never,
      { emailAdmins } as never,
      { sendPending } as never,
      { resolve: jest.fn() } as never,
      queue as never,
      { queues: [], memory: jest.fn() } as never,
      { ping: jest.fn().mockResolvedValue(undefined) } as never,
      { state: jest.fn().mockResolvedValue({ active: false, until: null }) } as never,
      { read: jest.fn().mockResolvedValue({ diskPct: 85, memoryPct: 50 }) } as never,
    );

    const { problems } = await watch.check();

    expect(problems).toEqual([
      expect.stringContaining('Redis no responde'),
      expect.stringContaining('disco del servidor está al 85 %'),
    ]);
    expect(sendPending).toHaveBeenCalled();
    expect(emailAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ fallbackToSuperadmins: true }),
    );
  });
});
