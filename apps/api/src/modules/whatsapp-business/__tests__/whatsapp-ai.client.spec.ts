import { safePostJson } from '../../../common/security/safe-http-post';
import {
  BOOKING_MARKER_RE,
  HANDOFF_MARKER_RE,
  INTENT_MARKER_RE,
  LANGUAGE_MARKER_RE,
  stripMarkers,
  stripThinking,
} from '../whatsapp-ai-reply';
import { type WhatsappAiConfig, WhatsappAiClient, WhatsappAiError } from '../whatsapp-ai.client';

jest.mock('../../../common/security/safe-http-post', () => ({ safePostJson: jest.fn() }));

const post = safePostJson as jest.Mock;
const answer = (status: number, body: unknown) =>
  post.mockResolvedValueOnce({ status, text: JSON.stringify(body) });
const config = (over: Partial<WhatsappAiConfig> = {}): WhatsappAiConfig => ({
  provider: 'openai',
  model: 'gpt-4o-mini',
  baseUrl: null,
  apiKey: 'sk-clave-de-prueba-000000',
  ...over,
});

describe('cliente de la IA de WhatsApp (sin simulador)', () => {
  const client = new WhatsappAiClient();
  const ask = (c = config()) => client.complete(c, 'sistema', [{ role: 'user', content: 'hola' }]);

  beforeEach(() => {
    post.mockReset();
    jest.spyOn(client, 'stub', 'get').mockReturnValue(false);
  });

  it('no envía el razonamiento, ni siquiera sin cerrar', async () => {
    answer(200, {
      choices: [
        { message: { content: '<think>El usuario pregunta por' }, finish_reason: 'length' },
      ],
    });
    await expect(ask()).resolves.toMatchObject({ text: '', truncated: true });
  });

  it('marca como cortada la respuesta de Anthropic sin tokens', async () => {
    answer(200, { content: [{ type: 'text', text: 'Tenemos tres' }], stop_reason: 'max_tokens' });
    await expect(ask(config({ provider: 'anthropic' }))).resolves.toMatchObject({
      truncated: true,
    });
  });

  it('separa lo que va a la caché de Anthropic (para valorar bien el coste)', async () => {
    answer(200, {
      content: [{ type: 'text', text: 'Hola' }],
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 300,
        output_tokens: 5,
      },
    });
    await expect(ask(config({ provider: 'anthropic' }))).resolves.toMatchObject({
      inputTokens: 330,
      cacheWriteTokens: 20,
      cacheReadTokens: 300,
      outputTokens: 5,
    });
  });

  it('distingue los fallos que no se arreglan solos', async () => {
    answer(401, { error: { message: 'invalid key' } });
    await expect(ask()).rejects.toMatchObject({ permanent: true });
    answer(429, { error: { message: 'slow down' } });
    await expect(ask()).rejects.toMatchObject({ permanent: false });
    post.mockRejectedValueOnce(new Error('timeout'));
    await expect(ask()).rejects.toThrow('tardó demasiado');
    post.mockRejectedValueOnce(new Error('unsafe_destination:private_ip'));
    await expect(ask()).rejects.toBeInstanceOf(WhatsappAiError);
  });

  it('usa el parámetro de tokens que entiende cada proveedor', async () => {
    const ok = { choices: [{ message: { content: 'hola' }, finish_reason: 'stop' }] };
    answer(200, ok);
    await ask(config({ model: 'o3-mini' }));
    expect(JSON.parse(post.mock.calls[0][0].body)).toMatchObject({ max_completion_tokens: 2000 });
    answer(400, { error: { message: "Use 'max_completion_tokens' instead" } });
    answer(200, ok);
    await ask(config({ provider: 'openai_compatible', baseUrl: 'https://ia.ejemplo.es/v1' }));
    expect(JSON.parse(post.mock.calls[1][0].body)).toHaveProperty('max_tokens');
    expect(JSON.parse(post.mock.calls[2][0].body)).toHaveProperty('max_completion_tokens');
  });

  it('respeta los tokens máximos configurados', async () => {
    answer(200, { choices: [{ message: { content: 'hola' }, finish_reason: 'stop' }] });
    await ask(config({ maxOutputTokens: 1500 }));
    expect(JSON.parse(post.mock.calls[0][0].body)).toMatchObject({ max_completion_tokens: 1500 });
    answer(200, { content: [{ type: 'text', text: 'hola' }] });
    await ask(config({ provider: 'anthropic', maxOutputTokens: 300 }));
    expect(JSON.parse(post.mock.calls[1][0].body)).toMatchObject({ max_tokens: 300 });
  });

  it('en producción nunca responde el simulador', () => {
    jest.restoreAllMocks();
    const env = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.WHATSAPP_BUSINESS_MODE = 'stub';
    expect(new WhatsappAiClient().stub).toBe(false);
    process.env = env;
  });
});

describe('limpieza de la respuesta', () => {
  it('quita el razonamiento cerrado, el que solo trae el cierre y el abierto', () => {
    expect(stripThinking('<think>a</think>Hola')).toBe('Hola');
    expect(stripThinking('pensando…</think>Hola')).toBe('Hola');
    expect(stripThinking('Hola <thinking>y ahora')).toBe('Hola ');
  });

  it('reconoce las marcas aunque vengan escritas de otra forma', () => {
    expect(LANGUAGE_MARKER_RE.exec('[[IDIOMA es-ES]]')?.[1]).toBe('es');
    expect(INTENT_MARKER_RE.exec('[[INTENCIÓN precio]]')?.[1]).toBe('precio');
    expect(HANDOFF_MARKER_RE.test('[[ HUMANO ]]')).toBe(true);
    expect(BOOKING_MARKER_RE.exec('[[ RESERVA {"tipo":"L1-T1"} ]]')?.[1]).toBe('{"tipo":"L1-T1"}');
  });

  it('no deja ninguna marca, tampoco una partida', () => {
    expect(stripMarkers('[[IDIOMA es-ES]] [[ALGO raro]] Hola [[ HUMANO ]]')).toBe('Hola');
    expect(stripMarkers('Te lo preparo [[RESERVA {"tipo":"L1-')).toBe('Te lo preparo');
  });
});
