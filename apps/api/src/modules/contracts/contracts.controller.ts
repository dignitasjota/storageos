import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  AddContractNoteSchema,
  ChangeUnitSchema,
  RenewContractSchema,
  RequestContractEndSchema,
  SettleDepositSchema,
  SetDepositPaymentMethodSchema,
  CollectDepositSchema,
  ActivateImportedContractsSchema,
  AssignInsuranceSchema,
  SetIrpfRetentionSchema,
  CancelContractSchema,
  ChangeContractPriceSchema,
  type ActivateImportedContractsResultDto,
  type ContractChecklistDto,
  type ContractDto,
  type ContractEventDto,
  ContractStatusEnum,
  CreateContractSchema,
  SignContractSchema,
  type SignedDownloadDto,
  UpdateContractSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { assertUuid, parsePageRequest, toPage } from '../../common/pagination';
import { GeneralTermsService } from '../landing/general-terms.service';

import { ContractsService } from './contracts.service';

import type { RequestMeta } from '../auth/auth.service';
import type {
  ContractAccountDto,
  ContractMoveOutDto,
  GeneralTermsToAcceptDto,
  PageDto,
} from '@storageos/shared';
import type { Request } from 'express';

class CreateContractDto extends createZodDto(CreateContractSchema) {}
class UpdateContractDto extends createZodDto(UpdateContractSchema) {}
class ChangeContractPriceDto extends createZodDto(ChangeContractPriceSchema) {}
class SignContractDto extends createZodDto(SignContractSchema) {}
class AddContractNoteDto extends createZodDto(AddContractNoteSchema) {}
class CancelContractDto extends createZodDto(CancelContractSchema) {}
class SettleDepositDto extends createZodDto(SettleDepositSchema) {}
class SetDepositPaymentMethodDto extends createZodDto(SetDepositPaymentMethodSchema) {}
class CollectDepositDto extends createZodDto(CollectDepositSchema) {}
class RenewContractDto extends createZodDto(RenewContractSchema) {}
class ChangeUnitDto extends createZodDto(ChangeUnitSchema) {}
class AssignInsuranceDto extends createZodDto(AssignInsuranceSchema) {}
class ActivateImportedContractsDto extends createZodDto(ActivateImportedContractsSchema) {}
class SetIrpfRetentionDto extends createZodDto(SetIrpfRetentionSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

@Controller('contracts')
export class ContractsController {
  constructor(
    private readonly contracts: ContractsService,
    private readonly generalTerms: GeneralTermsService,
  ) {}

  /** Página de la lista (cursor + búsqueda) para el panel. Antes de `:id`. */
  @RequirePermission('contracts:read')
  @Get('page')
  async page(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('facilityId') facilityId?: string,
    @Query('unitId') unitId?: string,
    @Query('view') view?: string,
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<PageDto<ContractDto>> {
    const parsedStatus = status ? ContractStatusEnum.parse(status) : undefined;
    const page = parsePageRequest(cursor, limit);
    const rows = await this.contracts.list(user.tenantId, {
      ...(search ? { search } : {}),
      ...(view === 'unsigned' ||
      view === 'first_payment' ||
      view === 'ending' ||
      view === 'expiring'
        ? { view }
        : {}),
      page,
      ...(parsedStatus ? { status: parsedStatus } : {}),
      ...(customerId ? { customerId } : {}),
      ...(facilityId ? { facilityId } : {}),
      ...(unitId ? { unitId } : {}),
      facilityScope: user.facilityScope ?? null,
    });
    return toPage(rows, page);
  }

  @RequirePermission('contracts:read')
  @Get()
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('facilityId') facilityId?: string,
    @Query('unitId') unitId?: string,
  ): Promise<ContractDto[]> {
    const parsedStatus = status ? ContractStatusEnum.parse(status) : undefined;
    return this.contracts.list(user.tenantId, {
      ...(parsedStatus ? { status: parsedStatus } : {}),
      ...(customerId ? { customerId } : {}),
      ...(facilityId ? { facilityId } : {}),
      ...(unitId ? { unitId } : {}),
      facilityScope: user.facilityScope ?? null,
    });
  }

  /** Contratos que vencen pronto (renovación) — declarado antes de @Get(':id'). */
  @RequirePermission('contracts:read')
  @Get('renewals')
  async renewals(
    @CurrentUser() user: AuthenticatedUser,
    @Query('facilityId') facilityId?: string,
  ): Promise<ContractDto[]> {
    assertUuid(facilityId);
    return this.contracts.listRenewals(user.tenantId, {
      ...(facilityId ? { facilityId } : {}),
      facilityScope: user.facilityScope ?? null,
    });
  }

  @RequirePermission('contracts:read')
  @Get(':id')
  async detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractDto> {
    return this.contracts.detail(user.tenantId, id, user.facilityScope ?? null);
  }

  /** URL firmada de corta duración para descargar el PDF firmado (bucket privado). */
  @RequirePermission('contracts:read')
  @Get(':id/account')
  account(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractAccountDto> {
    return this.contracts.account(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('contracts:read')
  @Get(':id/move-out')
  moveOut(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractMoveOutDto> {
    return this.contracts.moveOutSummary(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('contracts:read')
  @Get(':id/signed-pdf')
  async signedPdf(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<SignedDownloadDto> {
    return this.contracts.getSignedPdfUrl(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('contracts:read')
  @Get(':id/checklist')
  checklist(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractChecklistDto> {
    return this.contracts.checklist(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('contracts:read')
  @Get(':id/events')
  async events(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractEventDto[]> {
    return this.contracts.events(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('contracts:write')
  @Post()
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: CreateContractDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.create({
      tenantId: user.tenantId,
      userId: user.sub,
      input,
      meta: extractMeta(req),
      facilityScope: user.facilityScope ?? null,
    });
  }

  /** Activa en bloque contratos migrados (importados como borradores). */
  @RequirePermission('contracts:manage')
  @Post('activate-imported')
  @HttpCode(HttpStatus.OK)
  async activateImported(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: ActivateImportedContractsDto,
    @Req() req: Request,
  ): Promise<ActivateImportedContractsResultDto> {
    return this.contracts.activateImported({
      tenantId: user.tenantId,
      userId: user.sub,
      facilityScope: user.facilityScope ?? null,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:write')
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateContractDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.update({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:write')
  @Post(':id/sign')
  @HttpCode(HttpStatus.OK)
  async sign(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SignContractDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    const meta = extractMeta(req);
    // Firma del inquilino en el local: antes acepta las condiciones generales.
    // Se guarda ANTES de firmar (si la firma falla, el contrato sigue en
    // borrador y al reintentar ya está aceptada; nunca firmado sin ella).
    if (body.method) {
      if (!body.generalTermsHash) {
        throw new BadRequestException({
          code: 'general_terms_required',
          message: 'El inquilino debe aceptar las condiciones generales de contratación',
        });
      }
      const draft = await this.contracts.detail(user.tenantId, id, user.facilityScope ?? null);
      if (draft.status === 'draft') {
        await this.generalTerms.acceptOnce({
          tenantId: user.tenantId,
          customerId: draft.customerId,
          contractId: id,
          hash: body.generalTermsHash,
          channel: 'in_person',
          ipAddress: meta.ipAddress ?? null,
          userAgent: meta.userAgent ?? null,
        });
      }
    }
    return this.contracts.sign({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      meta,
      // Firma asistida en el local (opcional): si el staff captura la firma.
      ...(body.method
        ? {
            signature: {
              signerName: body.signerName?.trim() || 'Firma en el local',
              method: body.method,
              signatureImage: body.method === 'drawn' ? (body.signatureImage ?? null) : null,
              typedSignature: body.method === 'typed' ? (body.typedSignature ?? null) : null,
              channel: 'in_person',
            },
          }
        : {}),
    });
  }

  /** Condiciones generales vigentes, para la casilla de la firma en el local. */
  @RequirePermission('contracts:read')
  @Get(':id/general-terms')
  generalTermsToAccept(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<GeneralTermsToAcceptDto> {
    return this.generalTerms.toAccept(user.tenantId, id);
  }

  @RequirePermission('contracts:manage')
  @Post(':id/request-end')
  @HttpCode(HttpStatus.OK)
  async requestEnd(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ContractDto> {
    // Cuerpo opcional (las llamadas antiguas no lo envían).
    const parsed = RequestContractEndSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_end_date', message: 'Fecha no válida' });
    }
    return this.contracts.requestEnd({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      ...(parsed.data.endDate ? { endDate: parsed.data.endDate } : {}),
      ...(parsed.data.noticeReceivedOn ? { noticeReceivedOn: parsed.data.noticeReceivedOn } : {}),
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/end')
  @HttpCode(HttpStatus.OK)
  async end(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.end({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  /** Fianza en efectivo u online (solo antes de firmar). */
  @RequirePermission('contracts:write')
  @Put(':id/deposit-payment-method')
  async setDepositPaymentMethod(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetDepositPaymentMethodDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.setDepositPaymentMethod({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      method: body.method,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  /** Registra el cobro de la fianza en el local (efectivo por defecto). */
  @RequirePermission('payments:charge')
  @Post(':id/deposit/collect')
  @HttpCode(HttpStatus.OK)
  async collectDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CollectDepositDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.collectDeposit({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      methodType: body.methodType,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/settle-deposit')
  @HttpCode(HttpStatus.OK)
  async settleDeposit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SettleDepositDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.settleDeposit({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      input: body,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/renew')
  @HttpCode(HttpStatus.OK)
  async renew(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RenewContractDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.renew({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      months: body.months,
      ...(body.newPrice != null ? { newPrice: body.newPrice } : {}),
      ...(body.expectedEndDate !== undefined ? { expectedEndDate: body.expectedEndDate } : {}),
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/change-unit')
  @HttpCode(HttpStatus.OK)
  async changeUnit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ChangeUnitDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.changeUnit({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      newUnitId: body.newUnitId,
      ...(body.newPrice != null ? { newPrice: body.newPrice } : {}),
      ...(body.effectiveDate ? { effectiveDate: body.effectiveDate } : {}),
      ...(body.prorate ? { prorate: true } : {}),
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: CancelContractDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.cancel({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Delete(':id/scheduled-price')
  cancelScheduledPrice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.cancelScheduledPrice({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Delete(':id/scheduled-move')
  cancelScheduledMove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.cancelScheduledMove({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:manage')
  @Post(':id/change-price')
  @HttpCode(HttpStatus.OK)
  async changePrice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ChangeContractPriceDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.changePrice({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      input,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:write')
  @Put(':id/insurance')
  @HttpCode(HttpStatus.OK)
  async setInsurance(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AssignInsuranceDto,
  ): Promise<ContractDto> {
    return this.contracts.setInsurance({
      tenantId: user.tenantId,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      planId: input.planId,
    });
  }

  /** Retención de IRPF del contrato (inquilino empresa o profesional). */
  @RequirePermission('contracts:manage')
  @Put(':id/irpf-retention')
  @HttpCode(HttpStatus.OK)
  async setIrpfRetention(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetIrpfRetentionDto,
    @Req() req: Request,
  ): Promise<ContractDto> {
    return this.contracts.setIrpfRetention({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      pct: input.pct,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('contracts:write')
  @Post(':id/notes')
  async addNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AddContractNoteDto,
    @Req() req: Request,
  ): Promise<ContractEventDto> {
    return this.contracts.addNote({
      tenantId: user.tenantId,
      userId: user.sub,
      contractId: id,
      facilityScope: user.facilityScope ?? null,
      input,
      meta: extractMeta(req),
    });
  }
}
