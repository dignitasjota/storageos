import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';

import { customerScopeWhere } from '../../common/customer-scope';
import { PrismaService } from '../database/prisma.service';

import type { FacilityScope } from '../../common/facility-scope';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Como la bandeja de mensajes: contactos sin ficha e inquilinos de sus locales. */
export function whatsappScopeWhere(
  scope: FacilityScope | undefined,
): Prisma.WhatsappConversationWhereInput {
  if (!scope) return {};
  return { OR: [{ customerId: null }, { customer: customerScopeWhere(scope) }] };
}

/** Una conversación de otro local no existe (404) para quien no la puede ver. */
@Injectable()
export class WhatsappConversationScopeGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      user?: { tenantId: string; facilityScope?: FacilityScope };
      params: Record<string, string | undefined>;
    }>();
    const scope = req.user?.facilityScope;
    const id = req.params.id;
    if (!scope || !req.user || !id || !UUID.test(id)) return true;
    const visible = await this.prisma.withTenant(
      (tx) => tx.whatsappConversation.count({ where: { id, ...whatsappScopeWhere(scope) } }),
      req.user.tenantId,
    );
    if (visible === 0) {
      throw new NotFoundException({
        code: 'conversation_not_found',
        message: 'Conversación no encontrada',
      });
    }
    return true;
  }
}
