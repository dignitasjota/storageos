import {
  WHATSAPP_UNCERTAIN_MESSAGE,
  WhatsappUncertainError,
} from '../../src/common/whatsapp-uncertain';
import { MetaWabaProvider } from '../../src/modules/communications/providers/meta-waba.provider';
import {
  WHATSAPP_MEDIA_MAX_BYTES,
  WhatsappCloudClient,
  WhatsappCloudError,
} from '../../src/modules/whatsapp-business/whatsapp-cloud.client';
import { FakeGateway, HTML_ERROR, type GatewayReply } from '../helpers/fake-payment-gateway';

const GRAPH = 'graph.facebook.com';
const MEDIA = 'lookaside.fbsbx.com';
const gateway = new FakeGateway([GRAPH, MEDIA]);
const client = new WhatsappCloudClient();
const auth = { phoneNumberId: '1001', accessToken: 'token-prueba' };

const sendText = () => client.sendText({ ...auth, to: '34600111222', body: 'Hola' });
const metaDown: GatewayReply = {
  status: 500,
  json: { error: { message: 'Something went wrong', code: 131000 } },
};
const accepted: GatewayReply = { status: 200, json: { messages: [{ id: 'wamid.1' }] } };
const rejected: GatewayReply = {
  status: 400,
  json: { error: { message: 'Recipient not in allowed list', code: 131030 } },
};

describe('WhatsApp Cloud contra un servidor simulado', () => {
  beforeAll(() => gateway.start());
  afterAll(() => gateway.stop());
  afterEach(() => jest.restoreAllMocks());

  describe('número del negocio: enviar un texto', () => {
    it('aceptado: devuelve el id de Meta', async () => {
      gateway.reply(accepted);
      expect(await sendText()).toEqual({ messageId: 'wamid.1' });
      const [req] = gateway.requests;
      expect(req).toMatchObject({ method: 'POST', host: GRAPH, path: '/v21.0/1001/messages' });
      expect(req!.headers.authorization).toBe('Bearer token-prueba');
      expect(JSON.parse(req!.body)).toEqual({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '34600111222',
        type: 'text',
        text: { preview_url: true, body: 'Hola' },
      });
    });

    it.each<[string, GatewayReply, number, string]>([
      ['rechazado por Meta', rejected, 400, 'Recipient not in allowed list'],
      ['token caducado', { status: 401, json: { error: { message: 'Expired' } } }, 401, 'Expired'],
      ['5xx con el error de Meta', metaDown, 500, 'Something went wrong'],
    ])('%s: no enviado, con su motivo', async (_n, reply, status, message) => {
      gateway.reply(reply);
      const err = await sendText().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WhatsappCloudError);
      expect(err).toMatchObject({ status, message, uncertain: false });
      expect(gateway.requests).toHaveLength(1);
    });

    it.each<[string, GatewayReply]>([
      ['5xx de un intermediario', { status: 503, text: HTML_ERROR }],
      ['conexión cortada', 'cut'],
      ['respuesta cortada a medias', 'cutBody'],
      ['200 ilegible', { status: 200, text: HTML_ERROR }],
      ['200 con null', { status: 200, json: null }],
      ['200 sin mensaje', { status: 200, json: { messages: [] } }],
    ])('%s: avisa de que pudo llegar y no repite solo', async (_n, reply) => {
      gateway.reply(reply);
      const err = await sendText().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WhatsappCloudError);
      expect(err).toMatchObject({ uncertain: true, message: WHATSAPP_UNCERTAIN_MESSAGE });
      // Meta no tiene clave de idempotencia: repetir duplicaría el mensaje.
      expect(gateway.requests).toHaveLength(1);
    });

    it('sin llegar a conectar: no enviado', async () => {
      const refused = Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      });
      jest.spyOn(global, 'fetch').mockRejectedValue(refused);
      await expect(sendText()).rejects.toMatchObject({
        uncertain: false,
        message: expect.stringContaining('No se pudo conectar'),
      });
    });

    it('sin respuesta en 10 s: avisa de que pudo llegar', async () => {
      gateway.shortTimeouts();
      gateway.reply('hang');
      await expect(sendText()).rejects.toMatchObject({ uncertain: true });
      expect(gateway.askedTimeouts).toEqual([10_000]);
    });
  });

  describe('número del negocio: lo demás', () => {
    it('plantilla: nombre, idioma y variables en orden', async () => {
      gateway.reply(accepted);
      await client.sendTemplate({
        ...auth,
        to: '34600111222',
        name: 'recordatorio',
        language: 'es',
        params: ['Ana', 'https://x.example'],
      });
      expect(JSON.parse(gateway.requests[0]!.body)).toMatchObject({
        type: 'template',
        template: {
          name: 'recordatorio',
          language: { code: 'es' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Ana' },
                { type: 'text', text: 'https://x.example' },
              ],
            },
          ],
        },
      });
    });

    it('archivo: lo sube y luego envía su id; si la subida falla, no envía nada', async () => {
      const send = () =>
        client.sendMedia({
          ...auth,
          to: '34600111222',
          type: 'document',
          bytes: Buffer.from('%PDF-1.4'),
          mime: 'application/pdf',
          filename: 'contrato.pdf',
        });
      gateway.replyInOrder({ status: 200, json: { id: 'media-1' } }, accepted);
      expect(await send()).toEqual({ messageId: 'wamid.1' });
      const [upload, message] = gateway.requests;
      expect(upload!.path).toBe('/v21.0/1001/media');
      expect(upload!.headers['content-type']).toMatch(/^multipart\/form-data/);
      expect(upload!.body).toContain('contrato.pdf');
      expect(JSON.parse(message!.body)).toMatchObject({
        type: 'document',
        document: { id: 'media-1', filename: 'contrato.pdf' },
      });

      for (const reply of [rejected, 'cut', { status: 200, json: {} }] as GatewayReply[]) {
        gateway.reply(reply);
        await expect(send()).rejects.toBeInstanceOf(WhatsappCloudError);
        expect(gateway.requests).toHaveLength(1);
      }
    });

    it('plantillas: solo las aprobadas, con sus páginas y sin salir de Meta', async () => {
      const template = (name: string, status: string) => ({
        name,
        status,
        language: 'es',
        category: 'UTILITY',
        components: [{ type: 'BODY', text: 'Hola {{1}}' }],
      });
      gateway.replyInOrder(
        {
          status: 200,
          json: {
            data: [template('b', 'APPROVED'), template('x', 'REJECTED')],
            paging: { next: `https://${GRAPH}/v21.0/waba/message_templates?after=2` },
          },
        },
        {
          status: 200,
          json: {
            data: [template('a', 'APPROVED')],
            paging: { next: 'https://otro.example/robar' },
          },
        },
      );
      const list = await client.listTemplates('waba', auth.accessToken);
      expect(list.map((t) => [t.name, t.paramCount])).toEqual([
        ['a', 1],
        ['b', 1],
      ]);
      expect(gateway.requests).toHaveLength(2);
    });

    it('archivo recibido: lo descarga con el token, solo de los dominios de Meta', async () => {
      gateway.reply((req) =>
        req.host === GRAPH
          ? { status: 200, json: { url: `https://${MEDIA}/f/1`, mime_type: 'image/png' } }
          : { status: 200, text: 'bytes' },
      );
      const file = await client.downloadMedia('m1', auth.accessToken);
      expect(file).toEqual({ bytes: Buffer.from('bytes'), mime: 'image/png' });
      expect(gateway.requests[1]!.headers.authorization).toBe('Bearer token-prueba');

      gateway.reply({ status: 200, json: { url: 'https://otro.example/f/1' } });
      await expect(client.downloadMedia('m1', auth.accessToken)).rejects.toMatchObject({
        message: 'URL de archivo fuera de Meta',
      });
      expect(gateway.requests).toHaveLength(1);

      gateway.reply({
        status: 200,
        json: { url: `https://${MEDIA}/f/1`, file_size: WHATSAPP_MEDIA_MAX_BYTES + 1 },
      });
      await expect(client.downloadMedia('m1', auth.accessToken)).rejects.toMatchObject({
        status: 413,
      });
    });

    it('comprobar el número: un token rechazado o un corte nunca dan el número por bueno', async () => {
      gateway.reply({
        status: 200,
        json: { display_phone_number: '+34 600 111 222', verified_name: 'Trasteros' },
      });
      expect(await client.getPhoneInfo('1001', auth.accessToken)).toEqual({
        displayPhone: '+34 600 111 222',
        verifiedName: 'Trasteros',
      });
      for (const reply of [rejected, { status: 500, text: '' }, 'cut'] as GatewayReply[]) {
        gateway.reply(reply);
        await expect(client.getPhoneInfo('1001', auth.accessToken)).rejects.toBeInstanceOf(
          WhatsappCloudError,
        );
      }
    });
  });

  describe('número de la plataforma (avisos)', () => {
    const provider = new MetaWabaProvider({
      get: (name: string) => (name === 'WHATSAPP_FROM_PHONE_ID' ? '2002' : 'token-plataforma'),
    } as never);
    const send = () => provider.send({ to: '+34 600 111 222', body: 'Hola' });

    it('aceptado: devuelve el id y manda el teléfono solo con cifras', async () => {
      gateway.reply(accepted);
      expect(await send()).toEqual({ providerMessageId: 'wamid.1' });
      const [req] = gateway.requests;
      expect(req!.path).toBe('/v21.0/2002/messages');
      expect(req!.headers.authorization).toBe('Bearer token-plataforma');
      expect(JSON.parse(req!.body)).toMatchObject({ to: '34600111222', text: { body: 'Hola' } });
    });

    it.each<[string, GatewayReply, string]>([
      ['rechazado', rejected, 'Recipient not in allowed list'],
      ['5xx con el error de Meta', metaDown, 'Something went wrong'],
    ])('%s: lanza, y el aviso queda como fallido', async (_name, reply, message) => {
      gateway.reply(reply);
      await expect(send()).rejects.toThrow(message);
      expect(gateway.requests).toHaveLength(1);
    });

    it.each<GatewayReply>(['cut', { status: 503, text: HTML_ERROR }])(
      'sin respuesta clara (%j): pudo llegar',
      async (reply) => {
        gateway.reply(reply);
        await expect(send()).rejects.toBeInstanceOf(WhatsappUncertainError);
        expect(gateway.requests).toHaveLength(1);
      },
    );

    it('200 sin id: aceptado, pero sin poder seguir su entrega', async () => {
      gateway.reply({ status: 200, text: HTML_ERROR });
      expect(await send()).toEqual({ providerMessageId: null });
    });

    it('sin respuesta en 10 s: se corta, y pudo llegar', async () => {
      gateway.shortTimeouts();
      gateway.reply('hang');
      await expect(send()).rejects.toBeInstanceOf(WhatsappUncertainError);
      expect(gateway.askedTimeouts).toEqual([10_000]);
    });
  });
});
