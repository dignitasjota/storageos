import { NotFoundException } from '@nestjs/common';

import { StripeConnectWebhookController } from '../stripe-connect/stripe-connect-webhook.controller';
import { StripeWebhookController } from '../stripe-webhook.controller';

import type { Request } from 'express';

const req = { header: () => 't=1,v1=firma', body: Buffer.from('{}') } as unknown as Request;
const PLACEHOLDERS = [undefined, '', 'whsec_dummy', 'whsec_connect_dummy', 'whsec_xxx'];

describe('webhooks de Stripe sin secreto real', () => {
  it.each(PLACEHOLDERS)('plataforma: %p responde 404 sin verificar nada', async (secret) => {
    const gateway = { verifyWebhook: jest.fn() };
    const controller = new StripeWebhookController(
      gateway as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { get: () => secret } as never,
    );
    await expect(controller.handle(req)).rejects.toBeInstanceOf(NotFoundException);
    expect(gateway.verifyWebhook).not.toHaveBeenCalled();
  });

  it.each(PLACEHOLDERS)('cuentas conectadas: %p responde 404', async (secret) => {
    const constructEvent = jest.fn();
    const controller = new StripeConnectWebhookController(
      { sdk: { webhooks: { constructEvent } } } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { get: () => secret } as never,
    );
    await expect(controller.handle(req)).rejects.toBeInstanceOf(NotFoundException);
    expect(constructEvent).not.toHaveBeenCalled();
  });
});
