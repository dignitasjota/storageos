import { WebhooksService } from '../webhooks.service';

/**
 * El repaso de envíos atascados y «Reintentar» de «Sistema y colas» comparten
 * cola: no puede quedar un trabajo antiguo que se relance junto al nuevo.
 */
describe('WebhooksService.requeueStuck con trabajos fallidos en la cola', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  function build(rows: { id: string; tenantId: string; scheduledFor: Date }[]) {
    const failed = ['recent', 'old', 'other'].map((id) => ({
      data: { deliveryId: id, tenantId: 't' },
      finishedOn: hoursAgo(1).getTime(),
      remove: jest.fn(async () => undefined),
    }));
    const queue = {
      getJobs: jest.fn(async () => []),
      getFailed: jest.fn(async (start: number) => (start === 0 ? failed : [])),
      add: jest.fn(),
    };
    const admin = {
      webhookDelivery: {
        findMany: jest.fn(async () => rows),
        updateMany: jest.fn(async ({ where }: { where: { id: unknown } }) => ({
          count: typeof where.id === 'string' ? 1 : (where.id as { in: string[] }).in.length,
        })),
      },
    };
    const service = new WebhooksService(
      {} as never,
      admin as never,
      {} as never,
      {} as never,
      queue as never,
      {} as never,
    );
    return { service, queue, failed };
  }

  it('al reencolar o dar por fallido un envío, quita su trabajo fallido y no toca los demás', async () => {
    const { service, queue, failed } = build([
      { id: 'recent', tenantId: 't', scheduledFor: hoursAgo(2) },
      { id: 'old', tenantId: 't', scheduledFor: hoursAgo(30) },
    ]);
    await expect(service.requeueStuck(now)).resolves.toEqual({ requeued: 1, expired: 1 });
    expect(failed[0]!.remove).toHaveBeenCalledTimes(1);
    expect(failed[1]!.remove).toHaveBeenCalledTimes(1);
    expect(failed[2]!.remove).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});
