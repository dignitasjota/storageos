'use client';

import {
  INVOICE_TAX_CATEGORY_LABELS,
  isManualPaymentMethod,
  type CorrectionMethodValue,
  type InvoiceCancelPreviewDto,
  type InvoiceDto,
  type InvoiceRefundOptionsDto,
  type InvoiceTaxCategory,
  type ManualPaymentMethodValue,
  type RectificationTypeValue,
  VERIFACTU_SYSTEM,
} from '@storageos/shared';
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  Loader2,
  Mail,
  MoreHorizontal,
  Pencil,
  Plus,
  Receipt,
  Send,
  Trash2,
  Undo2,
} from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { EditDraftDialog } from './edit-draft-dialog';
import { InvoiceActivityCard } from './invoice-activity';
import { LegacyBalanceInfo } from './legacy-balance-info';
import { VerifactuRecords } from './verifactu-records';

import { AskAssistantButton } from '@/components/ai/ask-assistant-button';
import { InvoiceCollectionBadges } from '@/components/billing/invoice-collection-badges';
import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { InvoiceStatusBadge } from '@/components/invoice-status-badge';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { VerifactuBadge } from '@/components/verifactu-badge';
import { useHoldedSettings, useSyncInvoiceHolded } from '@/lib/accounting/hooks';
import { ApiError } from '@/lib/auth/api';
import { useHasPermission } from '@/lib/auth/hooks';
import { PAYMENT_METHOD_LABELS } from '@/lib/billing/activity-labels';
import {
  fetchCancelPreview,
  fetchLateFeePreview,
  fetchRefundOptions,
  useCancelInvoice,
  useChargeInvoice,
  useCustomerPaymentMethods,
  useDuplicateInvoice,
  useGenerateInvoicePdf,
  useInvoice,
  useInvoiceSignedPdfUrl,
  useIssueInvoice,
  useLateFeeInvoice,
  useMarkInvoicePaid,
  useRectifyInvoice,
  useRefundInvoice,
  useSendInvoiceEmail,
  useUpdateInvoice,
  useVoidInvoice,
} from '@/lib/billing/hooks';
import { invoiceNumberLabel, isNumbered } from '@/lib/billing/labels';
import { localDateString } from '@/lib/dates';
import { formatDate, formatDateTime, formatEur } from '@/lib/format';
import { fetchRedsysRedirect, submitRedsysForm, useRedsysSettings } from '@/lib/payments/redsys';
import { DECLARATION_PATH } from '@/lib/verifactu-declaration';

/**
 * Tipos de factura rectificativa (RD 1619/2012 art. 15), con palabras de la
 * calle para el desplegable y el detalle.
 */
const RECTIFICATION_TYPE_LABELS: Record<RectificationTypeValue, string> = {
  R1: 'R1 · Error en la factura (importe, datos, IVA…)',
  R2: 'R2 · El cliente está en concurso de acreedores',
  R3: 'R3 · Deuda incobrable',
  R4: 'R4 · Otras causas (descuento, devolución…)',
  R5: 'R5 · Rectifica una factura simplificada',
};

const RECTIFIABLE_STATUSES = new Set<InvoiceDto['status']>([
  'issued',
  'paid',
  'overdue',
  'refunded',
  'partially_refunded',
]);

const METHOD_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  bank_transfer: 'Transferencia',
  bizum: 'Bizum',
  sepa_debit: 'Domiciliación SEPA',
  card: 'Tarjeta (TPV del local)',
  other: 'Otro (cheque…)',
};

interface RectifyDraftItem {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  /** Tipo fiscal de la línea original (al 0 %: exenta o no sujeta). */
  taxCategory?: InvoiceTaxCategory;
}

/** Líneas de partida: por diferencias, todo en negativo (resta lo facturado). */
function rectifyStart(i: InvoiceDto, method: CorrectionMethodValue): RectifyDraftItem[] {
  return i.items.map((it) => ({
    description: it.description,
    quantity: it.quantity,
    unitPrice: method === 'by_differences' ? -it.unitPrice : it.unitPrice,
    taxRate: it.taxRate,
    taxCategory: it.taxCategory,
  }));
}

function lineTotal(it: { quantity: number; unitPrice: number; taxRate: number }): number {
  const base = Math.round(it.quantity * it.unitPrice * 100);
  return (base + Math.round((base * it.taxRate) / 100)) / 100;
}

/** `YYYY-MM-DD` + `days` días. */
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return localDateString(new Date(y!, m! - 1, d! + days));
}

/** Lo que pasará al anular, en frases. */
function cancelEffects(p: InvoiceCancelPreviewDto): string[] {
  const out: string[] = [];
  if (p.action === 'cancel_legacy') {
    out.push(
      'Un saldo del sistema anterior no es una factura: se anula sin rectificativa y no cuenta en ningún libro.',
    );
    out.push(
      'Si ya tiene cobros, lo cobrado se queda y el resto deja de deberse. El motivo queda en el registro.',
    );
    if (p.accessRestored) {
      out.push('El inquilino recupera el acceso, que estaba cortado por esta deuda.');
    }
    return out;
  }
  if (p.action === 'cancel_receipt') {
    out.push(
      'Un justificante de fianza no es una factura: se anula sin rectificativa y no cuenta en ningún libro.',
    );
    if (!p.deposit) return out;
    out.push(
      p.deposit.customerExempt
        ? `El inquilino está marcado «Sin fianza»: lo normal es quitar también la fianza del contrato ${p.deposit.contractNumber}.`
        : `Si no quitas la fianza del contrato ${p.deposit.contractNumber}, sigue pendiente y puedes cobrarla en el local desde su ficha.`,
    );
    return out;
  }
  if (p.action === 'void') {
    out.push(
      `Se emite una factura rectificativa de ${formatEur(p.creditNoteTotal ?? 0)} que la deja a cero. Queda registrada en Veri*Factu y en la contabilidad.`,
    );
  } else {
    out.push('El borrador no tiene número ni efecto fiscal: simplemente se descarta.');
  }
  if (p.lateFee) {
    out.push(
      `También se anula el recargo ${p.lateFee.invoiceNumber} (${formatEur(p.lateFee.total)}), que está sin cobrar.`,
    );
  }
  if (p.freeMonth) out.push('Vuelve al contrato el mes gratis que se usó en esta factura.');
  if (p.credit > 0) out.push(`Vuelven ${formatEur(p.credit)} de saldo a favor al contrato.`);
  if (p.referralReward) out.push('Vuelve la recompensa por recomendar que se descontó.');
  if (p.accessRestored) {
    out.push('El inquilino recupera el acceso, que estaba cortado por esta factura.');
  }
  if (p.periodic) {
    out.push(
      'Es la cuota de un periodo y no se vuelve a generar sola: si hay que cobrarlo, crea otra factura.',
    );
  }
  return out;
}

/** Cómo vuelve el dinero de una devolución, en una frase. */
/** Cómo se devuelve el dinero de un cobro registrado a mano. */
const REFUND_METHOD_OPTIONS: { value: ManualPaymentMethodValue; label: string }[] = [
  { value: 'cash', label: 'En efectivo' },
  { value: 'bank_transfer', label: 'Por transferencia' },
  { value: 'bizum', label: 'Por Bizum' },
  { value: 'card', label: 'Con el TPV del local' },
  { value: 'other', label: 'De otra forma' },
];

function defaultRefundMethod(o: InvoiceRefundOptionsDto | null): ManualPaymentMethodValue {
  const m = o?.methodType;
  return m && isManualPaymentMethod(m) && m !== 'sepa_debit' ? m : 'bank_transfer';
}

function refundHowText(o: InvoiceRefundOptionsDto): string {
  const method = o.methodType ? (PAYMENT_METHOD_LABELS[o.methodType] ?? '').toLowerCase() : '';
  if (o.how === 'gateway') {
    return `Se devuelve a la misma ${o.methodType === 'sepa_debit' ? 'cuenta' : 'tarjeta'}${
      o.last4 ? ` (terminada en ${o.last4})` : ''
    }. Le llega en unos días.`;
  }
  if (o.how === 'bank') {
    return 'Se cobró con el TPV del banco y la app no puede devolverlo: devuélvelo en el banco o en el panel del TPV y regístralo aquí.';
  }
  if (o.how === 'manual') {
    return `Se cobró ${method ? `en ${method}` : 'a mano'}: aquí solo se registra; el dinero se lo devuelves tú.`;
  }
  return 'No queda nada por devolver.';
}

/** Notas del negocio: no salen en la factura y se pueden cambiar siempre. */
function InternalNotesCard({ invoice, canManage }: { invoice: InvoiceDto; canManage: boolean }) {
  const update = useUpdateInvoice();
  const [notes, setNotes] = useState(invoice.internalNotes ?? '');
  const changed = notes.trim() !== (invoice.internalNotes ?? '');
  if (!canManage && !invoice.internalNotes) return null;

  async function save(): Promise<void> {
    try {
      await update.mutateAsync({ id: invoice.id, input: { internalNotes: notes.trim() } });
      toast.success('Notas internas guardadas.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Notas internas</CardTitle>
        <CardDescription>No salen en la factura ni las ve el inquilino.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {canManage ? (
          <>
            <Textarea
              aria-label="Notas internas"
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value.slice(0, 2000))}
            />
            <Button size="sm" disabled={!changed || update.isPending} onClick={() => void save()}>
              Guardar
            </Button>
          </>
        ) : (
          <p className="whitespace-pre-line text-sm">{invoice.internalNotes}</p>
        )}
      </CardContent>
    </Card>
  );
}

export default function InvoiceDetailPage() {
  const ask = useConfirm();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id;
  const invoice = useInvoice(id);

  const issue = useIssueInvoice();
  const cancel = useCancelInvoice();
  const refund = useRefundInvoice();
  const markPaid = useMarkInvoicePaid();
  const charge = useChargeInvoice();
  const generatePdf = useGenerateInvoicePdf();
  const signedPdfUrl = useInvoiceSignedPdfUrl();
  const holdedSync = useSyncInvoiceHolded();
  const rectify = useRectifyInvoice();
  const lateFee = useLateFeeInvoice();
  const updateInvoice = useUpdateInvoice();
  const duplicate = useDuplicateInvoice();
  const sendEmail = useSendInvoiceEmail();
  const voidInvoice = useVoidInvoice();
  const canRefund = useHasPermission('invoices:refund');
  const canSend = useHasPermission('communications:send');
  const canManageInv = useHasPermission('invoices:manage');
  const canWriteInv = useHasPermission('invoices:write');
  const canCharge = useHasPermission('payments:charge');
  // «Pagar con tarjeta» solo si el negocio lo tiene activo (sin permiso para
  // leer los ajustes no se sabe: se muestra y el API responde).
  const canReadSettings = useHasPermission('settings:read');
  const redsys = useRedsysSettings(canReadSettings);
  const redsysAvailable = !canReadSettings || !!redsys.data?.enabled;
  const holded = useHoldedSettings(canReadSettings && canManageInv);
  const methods = useCustomerPaymentMethods(
    canCharge ? (invoice.data?.customerId ?? undefined) : undefined,
  );
  const chargeable = (methods.data ?? []).some((m) => m.type === 'card' || m.type === 'sepa_debit');

  // Vuelta del TPV de Redsys tras cobrar desde aquí (`?redsys=ok|ko`): se
  // avisa y se quita de la dirección.
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get('redsys');
    if (result !== 'ok' && result !== 'ko') return;
    if (result === 'ok') {
      toast.success(
        'Pago con tarjeta hecho. La factura se marcará como pagada al confirmarlo el banco.',
      );
    } else {
      toast.error('El pago con tarjeta no se ha completado. No se ha hecho ningún cargo.');
    }
    url.searchParams.delete('redsys');
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);

  const [paidOpen, setPaidOpen] = useState(false);
  const [paidAmount, setPaidAmount] = useState(0);
  const [paidMethod, setPaidMethod] = useState<
    'cash' | 'bank_transfer' | 'card' | 'sepa_debit' | 'other'
  >('cash');
  const [paidOverride, setPaidOverride] = useState(false);
  // Primer pago: registrar también la fianza que va con la factura (un solo cobro).
  const [paidDeposit, setPaidDeposit] = useState(true);
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundAmount, setRefundAmount] = useState(0);
  const [refundReason, setRefundReason] = useState('');
  const [refundOptions, setRefundOptions] = useState<InvoiceRefundOptionsDto | null>(null);
  const [refundAsCredit, setRefundAsCredit] = useState(false);
  const [refundMethod, setRefundMethod] = useState<ManualPaymentMethodValue>('bank_transfer');
  const [refundBankDone, setRefundBankDone] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [rectifyOpen, setRectifyOpen] = useState(false);
  const [rectifyType, setRectifyType] = useState<RectificationTypeValue>('R1');
  const [rectifyMethod, setRectifyMethod] = useState<CorrectionMethodValue>('by_differences');
  const [rectifyReason, setRectifyReason] = useState('');
  const [rectifyItems, setRectifyItems] = useState<RectifyDraftItem[]>([]);
  const [dueOpen, setDueOpen] = useState(false);
  const [dueDate, setDueDate] = useState<string | undefined>();
  const [dueReason, setDueReason] = useState('');
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');

  if (invoice.isError) {
    const missing = invoice.error instanceof ApiError && invoice.error.statusCode === 404;
    return (
      <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
        <Button variant="ghost" size="sm" asChild className="-ml-2">
          <Link href="/invoices">
            <ArrowLeft className="mr-1 h-4 w-4" /> Facturas
          </Link>
        </Button>
        {missing ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Esta factura no existe o ya no está disponible.
          </p>
        ) : (
          <SectionError onRetry={() => void invoice.refetch()} />
        )}
      </div>
    );
  }

  if (invoice.isLoading || !invoice.data) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const i = invoice.data;
  const isDraft = i.status === 'draft';
  // Primer pago de un contrato firmado por enlace: se emite al registrar su cobro.
  const awaitingPayment = isDraft && i.issueOnPayment;
  // Fianza pendiente que se paga con esta factura (primer pago de un contrato).
  const depositPending =
    i.kind === 'invoice' && i.bundledDeposit ? i.bundledDeposit.amountPending : 0;
  // Una rectificativa que se quedó en borrador cancelado no rectifica nada.
  const rectifiedBy = i.rectifiedBy.filter((r) => r.status !== 'cancelled');
  const isRectification = i.invoiceType.startsWith('R');
  const pendingStatus = i.status === 'issued' || i.status === 'overdue';
  // Dinero que de verdad entró: sin la retención de IRPF ni lo saldado con un abono.
  const collected = Math.max(
    0,
    Math.round((i.amountPaid - i.withholdingAmount - i.amountCompensated) * 100) / 100,
  );
  const refundable = Math.max(0, Math.round((collected - i.amountRefunded) * 100) / 100);
  const canRectify =
    canManageInv &&
    (i.invoiceType === 'F1' || i.invoiceType === 'F2') &&
    i.kind === 'invoice' &&
    RECTIFIABLE_STATUSES.has(i.status);
  function openRectify(method: CorrectionMethodValue) {
    setRectifyType(i.invoiceType === 'F2' ? 'R5' : 'R1');
    setRectifyMethod(method);
    setRectifyReason('');
    setRectifyItems(rectifyStart(i, method));
    setRectifyOpen(true);
  }
  // Anular por error: solo una factura sin cobros, sin rectificar y que no sea
  // rectificativa (lo demás se rectifica).
  const showVoid =
    canManageInv &&
    i.kind === 'invoice' &&
    (i.invoiceType === 'F1' || i.invoiceType === 'F2') &&
    pendingStatus &&
    collected === 0 &&
    rectifiedBy.length === 0 &&
    i.issuedBy !== 'holded';
  // Acciones del menú «Más».
  const showPdfAction = !isDraft && i.status !== 'cancelled' && canManageInv;
  const showDuplicate =
    canWriteInv && i.kind === 'invoice' && (i.invoiceType === 'F1' || i.invoiceType === 'F2');
  const holdedEligible =
    canManageInv &&
    !!holded.data?.ready &&
    i.issuedBy !== 'holded' &&
    i.kind === 'invoice' &&
    (i.status === 'issued' || i.status === 'paid' || i.status === 'overdue') &&
    !!i.customerId;

  async function safe<T>(fn: () => Promise<T>, ok: string): Promise<void> {
    try {
      await fn();
      toast.success(ok);
    } catch (err) {
      // Sin los datos fiscales del emisor no se puede emitir ni anular: se lleva a completarlos.
      if (err instanceof ApiError && err.body.code === 'issuer_fiscal_data_required') {
        const ownerId = (err.body.details as { ownerId?: string } | undefined)?.ownerId;
        toast.error(err.body.message, {
          duration: 12_000,
          action: {
            label: 'Completar',
            onClick: () => router.push(ownerId ? '/owners' : '/settings/company'),
          },
        });
        return;
      }
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido hacer.');
    }
  }

  async function handleCharge(): Promise<void> {
    if (
      !(await ask({
        title: `¿Cobrar ${formatEur(i.amountPending)} con la forma de pago del inquilino?`,
        description: 'Se cobra con su tarjeta o su domiciliación guardada.',
      }))
    )
      return;
    try {
      const payment = await charge.mutateAsync({ invoiceId: i.id, input: {} });
      if (payment.status === 'processing') {
        // SEPA: el banco liquida en 2-5 días hábiles; la factura se marca
        // pagada sola al confirmarse.
        toast.info('Cobro por domiciliación iniciado: el banco lo confirma en 2-5 días hábiles.');
      } else if (payment.status === 'succeeded') {
        toast.success('Cobro realizado.');
      } else {
        toast.error(
          payment.failureReason
            ? `El cobro no se completó: ${payment.failureReason}`
            : 'El cobro no se completó.',
        );
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido cobrar.');
    }
  }

  async function onDownloadPdf(): Promise<void> {
    try {
      const { url } = await signedPdfUrl.mutateAsync(i.id);
      window.open(url, '_blank', 'noopener');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo descargar el PDF');
    }
  }

  async function handleLateFee(): Promise<void> {
    let amount: number;
    try {
      amount = (await fetchLateFeePreview(i.id)).amount;
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se puede aplicar el recargo.');
      return;
    }
    if (
      !(await ask({
        title: `¿Emitir un recargo por mora de ${formatEur(amount)}?`,
        description: 'Se emite como una factura aparte, sin IVA, vinculada a esta.',
      }))
    )
      return;
    try {
      const fee = await lateFee.mutateAsync({ id: i.id });
      toast.success(`Recargo emitido: ${fee.invoiceNumber} (${formatEur(fee.total)}).`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido emitir.');
    }
  }

  async function openRefund(): Promise<void> {
    setRefundAmount(i.amountOverpaid > 0 ? i.amountOverpaid : refundable);
    setRefundReason('');
    setRefundAsCredit(false);
    setRefundBankDone(false);
    setRefundOptions(null);
    setRefundOpen(true);
    try {
      const options = await fetchRefundOptions(i.id);
      setRefundOptions(options);
      // Con una devolución sin confirmar solo se puede repetir por ese importe.
      setRefundAmount(options.unconfirmed?.amount ?? options.refundable);
      setRefundMethod(defaultRefundMethod(options));
    } catch {
      // Sin las opciones se puede devolver igual: el API elige la vía.
    }
  }

  async function submitRefund(
    registeredExternally = false,
    ignoreUnconfirmed = false,
  ): Promise<void> {
    try {
      await refund.mutateAsync({
        id: i.id,
        body: {
          amount: refundAmount,
          reason: refundReason,
          ...(refundAsCredit ? { method: 'credit' as const } : {}),
          ...(refundOptions && refundOptions.excess > 0 ? { excess: true } : {}),
          ...(ignoreUnconfirmed ? { ignoreUnconfirmed: true } : {}),
          ...(!refundAsCredit && registeredExternally ? { registeredExternally: true } : {}),
          ...(!refundAsCredit && refundOptions?.how === 'manual' ? { refundMethod } : {}),
        },
      });
      setRefundOpen(false);
      toast.success(
        refundAsCredit
          ? `Saldo a favor de ${formatEur(refundAmount)}: se descontará de su próxima factura.`
          : registeredExternally
            ? 'Devolución registrada.'
            : 'Devolución hecha.',
      );
    } catch (err) {
      // Cobro con el TPV del banco: la app no puede devolverlo; se registra la
      // devolución hecha allí.
      if (err instanceof ApiError && err.body.code === 'refund_needs_bank') {
        if (
          await ask({
            title: '¿Ya lo has devuelto en el banco?',
            description:
              'Este cobro se hizo con el TPV del banco y la app no puede devolverlo. Devuélvelo en el banco o en el panel del TPV y confirma aquí para registrarlo.',
            confirmLabel: 'Ya está devuelto',
          })
        ) {
          await submitRefund(true);
        }
        return;
      }
      // Hay otra devolución que puede haberse hecho ya: dejarlo como saldo sería
      // dárselo dos veces.
      if (
        refundAsCredit &&
        err instanceof ApiError &&
        err.body.code === 'refund_unconfirmed_pending'
      ) {
        if (
          await ask({
            title: 'Puede que ya se le haya devuelto',
            description: `${err.body.message} Si lo dejas como saldo a favor y aquella se hizo, lo recibirá dos veces.`,
            confirmLabel: 'Dejarlo como saldo igualmente',
            destructive: true,
          })
        ) {
          await submitRefund(false, true);
        }
        return;
      }
      // No se sabe si se hizo: se vuelve a leer para enseñar el aviso.
      if (err instanceof ApiError && err.body.code === 'refund_unconfirmed') {
        await openRefund();
      }
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido devolver.');
    }
  }

  async function handleCancel(): Promise<void> {
    let preview: InvoiceCancelPreviewDto;
    try {
      preview = await fetchCancelPreview(i.id);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido comprobar.');
      return;
    }
    if (preview.action === 'blocked') {
      toast.error(preview.blockedReason ?? 'Esta factura no se puede anular.', {
        duration: 10_000,
      });
      return;
    }
    const receipt = preview.action === 'cancel_receipt';
    const legacy = preview.action === 'cancel_legacy';
    if (legacy) {
      const answer = await ask({
        title: '¿Anular el saldo del sistema anterior?',
        description: cancelEffects(preview).map((line) => (
          <span key={line} className="mt-1 block">
            • {line}
          </span>
        )),
        confirmLabel: 'Anular el saldo',
        destructive: true,
        input: {
          label: 'Motivo',
          placeholder: 'Lo pagó en el sistema anterior',
          required: true,
        },
      });
      if (!answer) return;
      if (answer.value.length < 3) {
        toast.error('Indica el motivo para anular el saldo.');
        return;
      }
      await safe(
        () => cancel.mutateAsync({ id: i.id, body: { reason: answer.value } }),
        'Saldo anulado.',
      );
      return;
    }
    const confirmed = await ask({
      title: receipt
        ? '¿Anular el justificante de fianza?'
        : isDraft
          ? '¿Cancelar este borrador?'
          : '¿Anular la factura?',
      description: cancelEffects(preview).map((line) => (
        <span key={line} className="mt-1 block">
          • {line}
        </span>
      )),
      confirmLabel: receipt
        ? 'Anular el justificante'
        : isDraft
          ? 'Cancelar el borrador'
          : 'Anular la factura',
      destructive: true,
      ...(isDraft && !receipt
        ? {}
        : {
            input: {
              label: 'Motivo (opcional)',
              placeholder: receipt ? 'No pagó la reserva' : 'Se facturó por error',
            },
          }),
      ...(receipt && preview.deposit
        ? {
            checkbox: {
              label: `Quitar también la fianza del contrato (${formatEur(preview.deposit.amount)})`,
              hint: 'El inquilino no la pagará. Queda anotado en el historial del contrato.',
              defaultChecked: preview.deposit.customerExempt,
            },
          }
        : {}),
    });
    if (!confirmed) return;
    const reason =
      confirmed.value ||
      (receipt ? 'Fianza sin cobrar' : isDraft ? 'Borrador descartado' : 'Anulación manual');
    await safe(
      () =>
        cancel.mutateAsync({
          id: i.id,
          body: { reason, ...(receipt && confirmed.checked ? { waiveDeposit: true } : {}) },
        }),
      receipt
        ? confirmed.checked
          ? 'Justificante anulado y contrato sin fianza.'
          : 'Justificante anulado.'
        : isDraft
          ? 'Borrador cancelado.'
          : 'Factura anulada.',
    );
  }

  async function exportToHolded(): Promise<void> {
    try {
      await holdedSync.mutateAsync(i.id);
      toast.success('Factura exportada a Holded.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido.');
    }
  }

  async function handleDuplicate(): Promise<void> {
    try {
      const copy = await duplicate.mutateAsync(i.id);
      toast.success('Copia creada como borrador: revísala antes de emitirla.');
      router.push(`/invoices/${copy.id}`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido duplicar.');
    }
  }

  async function handleSend(): Promise<void> {
    const legacy = i.kind === 'legacy_balance';
    const res = await ask({
      title: awaitingPayment
        ? '¿Reenviarle el primer pago?'
        : legacy
          ? '¿Enviar el recibo pendiente por correo?'
          : '¿Enviar la factura por correo?',
      description: awaitingPayment
        ? 'Le llega lo que tiene que pagar (desglose, fianza, total y plazo), el detalle en PDF sin número y el botón «Pagar ahora». El enlace para pagar del correo anterior deja de valer.'
        : legacy
          ? 'Le llega «Recibo pendiente del sistema anterior»: lo que queda por pagar de la factura original, el recibo en PDF («Esto no es una factura») y el botón para pagar.'
          : 'Le llega un correo con el importe y un enlace para descargar el PDF.',
      confirmLabel: 'Enviar',
      // El email del inquilino ya escrito (el de facturación si lo tiene); se puede cambiar.
      input: {
        label: 'Enviar a',
        type: 'email',
        placeholder: 'contabilidad@empresa.com',
        defaultValue: i.customerEmail ?? '',
        required: true,
      },
    });
    if (!res) return;
    try {
      const sent = await sendEmail.mutateAsync({
        id: i.id,
        input: { email: res.value },
      });
      toast.success(
        awaitingPayment
          ? `Primer pago reenviado a ${sent.recipient}.`
          : legacy
            ? `Recibo pendiente enviado a ${sent.recipient}.`
            : `Factura enviada a ${sent.recipient}.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido enviar.');
    }
  }

  const rectifyTotal = rectifyItems.reduce((sum, it) => sum + lineTotal(it), 0);
  const rectifyValid =
    rectifyReason.trim().length > 0 &&
    rectifyItems.length > 0 &&
    rectifyItems.every((it) => it.description.trim() && it.quantity > 0 && it.unitPrice !== 0);

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <Button variant="ghost" size="sm" asChild className="-ml-2">
          <Link href="/invoices">
            <ArrowLeft className="mr-1 h-4 w-4" /> Facturas
          </Link>
        </Button>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="font-mono text-2xl font-semibold tracking-tight">
                {invoiceNumberLabel(i)}
              </h1>
              <InvoiceStatusBadge
                status={i.status}
                total={i.total}
                voided={!!i.voidedAt}
                awaitingPayment={i.issueOnPayment}
              />
              <InvoiceCollectionBadges invoice={i} />
              <AskAssistantButton type="invoice" id={i.id} label={invoiceNumberLabel(i)} />
              {i.issuedBy === 'holded' && isDraft ? (
                <Badge
                  variant="outline"
                  className="border-amber-400 text-amber-700 dark:text-amber-300"
                  title="Créala en Holded desde la factura original y enlázala en Ajustes → Facturación → Holded"
                >
                  Pendiente de hacer en Holded
                </Badge>
              ) : i.issuedBy === 'holded' ? (
                <Badge variant="outline" title="Holded la numeró y la registra en Veri*Factu">
                  Emitida en Holded
                </Badge>
              ) : (
                i.kind === 'invoice' && (
                  <VerifactuBadge
                    invoice={i}
                    onRectify={canRectify ? () => openRectify('by_substitution') : undefined}
                  />
                )
              )}
              {i.kind === 'deposit_receipt' && (
                <Badge variant="outline" title="Garantía reembolsable: sin IVA ni Veri*Factu">
                  Justificante de fianza
                </Badge>
              )}
              {i.kind === 'legacy_balance' && (
                <Badge
                  variant="outline"
                  title="Deuda de una factura del sistema anterior: se cobra aquí, pero no es una factura"
                >
                  Saldo anterior
                </Badge>
              )}
              {i.kind === 'invoice' && i.invoiceType === 'F2' && (
                <Badge variant="outline">Simplificada</Badge>
              )}
              {i.lateFeeForInvoiceId && <Badge variant="outline">Recargo por mora</Badge>}
              {isRectification && (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Badge variant="secondary" className="gap-1">
                        <Receipt className="size-3" />
                        Rectificativa {i.invoiceType}
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent>
                      <div className="space-y-1 text-xs">
                        <p>
                          {RECTIFICATION_TYPE_LABELS[i.invoiceType as RectificationTypeValue] ??
                            i.invoiceType}
                        </p>
                        {i.rectificationReason && <p>Motivo: {i.rectificationReason}</p>}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              )}
            </div>
            {isRectification && i.rectifiesInvoiceId && (
              <p className="text-sm text-muted-foreground">
                Rectifica la factura{' '}
                <Link href={`/invoices/${i.rectifiesInvoiceId}`} className="underline">
                  {i.rectifiesInvoiceNumber}
                </Link>
                {i.rectificationReason && <> · {i.rectificationReason}</>}
              </p>
            )}
            {rectifiedBy.length > 0 && (
              <p className="text-sm text-muted-foreground">
                {i.status === 'rectified' ? 'Anulada con la rectificativa ' : 'Rectificada por '}
                {rectifiedBy.map((r, idx) => (
                  <span key={r.id}>
                    {idx > 0 && ', '}
                    <Link href={`/invoices/${r.id}`} className="underline">
                      {r.invoiceNumber ?? 'una rectificativa en borrador'}
                    </Link>
                  </span>
                ))}
              </p>
            )}
            <p className="text-sm text-muted-foreground">
              {i.customerId ? (
                <Link href={`/customers/${i.customerId}`} className="hover:underline">
                  {i.customerName ?? 'Cliente'}
                </Link>
              ) : (
                <span className="italic">Cliente no identificado</span>
              )}
              {i.contractNumber && i.contractId && (
                <>
                  {' · contrato '}
                  <Link href={`/contracts/${i.contractId}`} className="hover:underline">
                    {i.contractNumber}
                  </Link>
                </>
              )}
              {i.unitCode && (
                <>
                  {' · trastero '}
                  {i.unitId ? (
                    <Link href={`/units/${i.unitId}`} className="hover:underline">
                      {i.unitCode}
                    </Link>
                  ) : (
                    i.unitCode
                  )}
                  {i.facilityName && ` (${i.facilityName})`}
                </>
              )}
              {i.ownerName && <> · emitida por {i.ownerName}</>}
            </p>
            {i.kind === 'legacy_balance' && (
              <LegacyBalanceInfo invoice={i} canManage={canManageInv} />
            )}
            {i.voidedAt && i.kind === 'legacy_balance' && (
              <p className="text-sm text-amber-700 dark:text-amber-300">
                Saldo anulado el {formatDateTime(i.voidedAt)}
                {i.voidReason ? `: ${i.voidReason}` : ''}.
              </p>
            )}
            {i.voidedAt && i.kind !== 'legacy_balance' && (
              <p className="text-sm text-amber-700 dark:text-amber-300">
                Anulada el {formatDateTime(i.voidedAt)} por haberse emitido por error
                {i.voidReason ? `: ${i.voidReason}` : ''}. No cuenta en los libros ni en los
                informes.
              </p>
            )}
            {awaitingPayment && i.kind === 'deposit_receipt' && (
              <p className="max-w-2xl text-sm text-muted-foreground">
                Fianza de una reserva online: se cobra en el mismo pago que la primera factura y el
                justificante queda hecho al entrar ese pago. Si no se paga en plazo, la reserva
                caduca y se anula sin más.
              </p>
            )}
            {awaitingPayment && i.kind === 'invoice' && (
              <p className="max-w-2xl text-sm text-muted-foreground">
                {i.amountPaid > 0
                  ? 'El cobro ya entró, pero la factura no se pudo emitir. Corrige el problema y pulsa «Emitir»: quedará pagada.'
                  : 'Primer pago de un contrato firmado por enlace (reserva online o contrato enviado a firmar): entra en vigor al pagarse. La factura se emite, con su número, al cobrarse (tarjeta, Bizum o «Registrar cobro»). Si no se paga en plazo, la reserva caduca y esto se anula sin factura. Con «Enviar por correo» le reenvías lo que tiene que pagar, con el PDF.'}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {isDraft &&
              canManageInv &&
              i.issuedBy !== 'holded' &&
              // El primer pago de una reserva se emite al cobrarse (salvo si el
              // cobro ya entró y la emisión falló: entonces sí, a mano).
              (!awaitingPayment || i.amountPaid > 0 || i.total === 0) && (
                <Button
                  disabled={issue.isPending}
                  onClick={async () => {
                    const ok = await ask({
                      title: '¿Emitir esta factura?',
                      description: 'Se numera y ya no se puede borrar ni editar.',
                      confirmLabel: 'Emitir',
                    });
                    if (ok) await safe(() => issue.mutateAsync({ id: i.id }), 'Factura emitida.');
                  }}
                >
                  {issue.isPending ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="mr-1 h-4 w-4" />
                  )}
                  Emitir
                </Button>
              )}
            {isDraft && !awaitingPayment && canWriteInv && i.issuedBy !== 'holded' && (
              <Button variant="outline" onClick={() => setEditOpen(true)}>
                <Pencil className="mr-1 h-4 w-4" /> Editar
              </Button>
            )}
            {(pendingStatus || awaitingPayment) && i.amountPending > 0 && (
              <>
                {canCharge && i.customerId && chargeable && (
                  <Button
                    variant="outline"
                    onClick={() => void handleCharge()}
                    disabled={charge.isPending}
                  >
                    Cobrar con su forma de pago
                  </Button>
                )}
                {canWriteInv && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setPaidAmount(i.amountPending);
                      // Si el inquilino dijo cómo iba a pagar, se propone esa forma.
                      setPaidMethod(i.offlinePaymentMethod ?? 'cash');
                      setPaidOverride(false);
                      setPaidOpen(true);
                    }}
                  >
                    <CheckCircle2 className="mr-1 h-4 w-4" /> Registrar cobro
                  </Button>
                )}
                {canManageInv &&
                  i.status === 'overdue' &&
                  i.kind === 'invoice' &&
                  !i.lateFeeInvoiceId &&
                  !i.lateFeeForInvoiceId && (
                    <Button
                      variant="outline"
                      onClick={() => void handleLateFee()}
                      disabled={lateFee.isPending}
                    >
                      Aplicar recargo
                    </Button>
                  )}
              </>
            )}
            {i.lateFeeInvoiceId && (
              <Button variant="outline" asChild>
                <Link href={`/invoices/${i.lateFeeInvoiceId}`}>Ver recargo</Link>
              </Button>
            )}
            {i.lateFeeForInvoiceId && (
              <Button variant="outline" asChild>
                <Link href={`/invoices/${i.lateFeeForInvoiceId}`}>Ver factura vencida</Link>
              </Button>
            )}
            {canRefund && i.amountOverpaid > 0 && (
              <Button variant="outline" onClick={() => void openRefund()}>
                <Undo2 className="mr-1 h-4 w-4" /> Devolver lo cobrado de más
              </Button>
            )}
            {canRefund &&
              i.amountOverpaid <= 0 &&
              i.kind !== 'legacy_balance' &&
              i.total > 0 &&
              (i.status === 'paid' || i.status === 'partially_refunded') &&
              refundable > 0 && (
                <Button variant="outline" onClick={() => void openRefund()}>
                  <Undo2 className="mr-1 h-4 w-4" /> Devolver
                </Button>
              )}
            {canManageInv &&
              (isDraft || pendingStatus) &&
              (i.invoiceType === 'F1' || i.invoiceType === 'F2' || isDraft) && (
                <Button
                  variant="destructive"
                  disabled={cancel.isPending}
                  onClick={() => void handleCancel()}
                >
                  <Ban className="mr-1 h-4 w-4" />{' '}
                  {isDraft ? 'Cancelar' : i.kind === 'legacy_balance' ? 'Anular saldo' : 'Anular'}
                </Button>
              )}
            {canRectify && (
              <Button variant="outline" onClick={() => openRectify('by_differences')}>
                <Receipt className="mr-1 h-4 w-4" /> Rectificar
              </Button>
            )}
            {(i.hasPdf || awaitingPayment) && (
              <Button variant="outline" onClick={onDownloadPdf} disabled={signedPdfUrl.isPending}>
                {signedPdfUrl.isPending ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                ) : (
                  <Download className="mr-1 h-4 w-4" />
                )}
                Descargar
              </Button>
            )}
            {canSend && (!isDraft || awaitingPayment) && i.status !== 'cancelled' && (
              <Button
                variant="outline"
                disabled={sendEmail.isPending}
                onClick={() => void handleSend()}
              >
                {sendEmail.isPending ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                ) : (
                  <Mail className="mr-1 h-4 w-4" />
                )}
                Enviar por correo
              </Button>
            )}
            {canCharge && redsysAvailable && pendingStatus && i.amountPending > 0 && (
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    submitRedsysForm(await fetchRedsysRedirect(i.id));
                  } catch (err) {
                    toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido.');
                  }
                }}
              >
                Pagar con tarjeta
              </Button>
            )}
            {holdedEligible && i.holdedDocumentId && (
              <span className="self-center text-xs text-muted-foreground">Exportada a Holded</span>
            )}
            {(showPdfAction ||
              showDuplicate ||
              showVoid ||
              (holdedEligible && !i.holdedDocumentId)) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" aria-label="Más acciones">
                    {generatePdf.isPending || duplicate.isPending || holdedSync.isPending ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <MoreHorizontal className="mr-1 h-4 w-4" />
                    )}
                    Más
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {showPdfAction && (
                    <DropdownMenuItem
                      disabled={generatePdf.isPending}
                      onSelect={() =>
                        void safe(() => generatePdf.mutateAsync(i.id), 'PDF generado.')
                      }
                    >
                      <FileText className="mr-2 h-4 w-4" />
                      {i.hasPdf ? 'Volver a generar el PDF' : 'Generar el PDF'}
                    </DropdownMenuItem>
                  )}
                  {showDuplicate && (
                    <DropdownMenuItem
                      disabled={duplicate.isPending}
                      onSelect={() => void handleDuplicate()}
                    >
                      <Copy className="mr-2 h-4 w-4" /> Duplicar
                    </DropdownMenuItem>
                  )}
                  {holdedEligible && !i.holdedDocumentId && (
                    <DropdownMenuItem
                      disabled={holdedSync.isPending}
                      onSelect={() => void exportToHolded()}
                    >
                      <Send className="mr-2 h-4 w-4" /> Exportar a Holded
                    </DropdownMenuItem>
                  )}
                  {showVoid && (
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      onSelect={() => {
                        setVoidReason('');
                        setVoidOpen(true);
                      }}
                    >
                      <Ban className="mr-2 h-4 w-4" /> Anular: se emitió por error
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">Total</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xl font-semibold tabular-nums">{formatEur(i.total)}</p>
            <p className="text-xs text-muted-foreground">IVA {formatEur(i.taxAmount)}</p>
            {i.withholdingAmount > 0 && (
              <p className="text-xs text-muted-foreground">
                Retención IRPF ({i.withholdingPct} %) −{formatEur(i.withholdingAmount)} · a pagar{' '}
                {formatEur(i.amountDue)}
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">Cobrado</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xl font-semibold tabular-nums">{formatEur(collected)}</p>
            {i.amountCompensated > 0 && (
              <p className="text-xs text-muted-foreground">
                {i.kind === 'legacy_balance' ? 'Anulado' : 'Saldado con un abono'}{' '}
                {formatEur(i.amountCompensated)}
              </p>
            )}
            {i.amountRefunded > 0 && (
              <p className="text-xs text-muted-foreground">
                Devuelto {formatEur(i.amountRefunded)}
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">Pendiente</CardTitle>
          </CardHeader>
          <CardContent>
            <p
              className={`text-xl font-semibold tabular-nums ${
                i.amountPending > 0 ? 'text-destructive' : ''
              }`}
            >
              {formatEur(i.amountPending)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">Fechas</CardTitle>
          </CardHeader>
          <CardContent className="space-y-0.5 text-sm">
            {isNumbered(i) ? (
              <p>Emitida: {formatDate(i.issueDate)}</p>
            ) : (
              <p>Creada: {formatDate(i.createdAt)}</p>
            )}
            {/* Anulada por error: ya no vence (el PDF tampoco lo pone). */}
            {i.dueDate && i.total > 0 && !i.voidedAt && (
              <p className="flex flex-wrap items-center gap-x-2">
                Vence: {formatDate(i.dueDate)}
                {canWriteInv && pendingStatus && (
                  <button
                    type="button"
                    aria-label="Cambiar el vencimiento"
                    className="text-xs text-primary underline-offset-2 hover:underline"
                    onClick={() => {
                      setDueDate(i.dueDate ?? undefined);
                      setDueReason('');
                      setDueOpen(true);
                    }}
                  >
                    Cambiar
                  </button>
                )}
              </p>
            )}
            {i.periodStart && i.periodEnd && (
              <p className="text-xs text-muted-foreground">
                Periodo: {formatDate(i.periodStart)} – {formatDate(i.periodEnd)}
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Líneas</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="divide-y md:hidden">
            {i.items.map((item) => (
              <li key={item.id} className="space-y-1 py-3 text-sm">
                <p className="font-medium">{item.description}</p>
                {item.periodStart && item.periodEnd && (
                  <p className="text-xs text-muted-foreground">
                    {formatDate(item.periodStart)} – {formatDate(item.periodEnd)}
                  </p>
                )}
                <div className="flex justify-between text-muted-foreground">
                  <span>
                    {item.quantity} × {formatEur(item.unitPrice)} ·{' '}
                    {item.taxCategory === 'S1'
                      ? `IVA ${item.taxRate} %`
                      : INVOICE_TAX_CATEGORY_LABELS[item.taxCategory]}
                  </span>
                  <span className="font-medium tabular-nums text-foreground">
                    {formatEur(item.total)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase text-muted-foreground">
                  <th className="py-2">Concepto</th>
                  <th className="py-2 text-right">Cant.</th>
                  <th className="py-2 text-right">Precio</th>
                  <th className="py-2 text-right">IVA</th>
                  <th className="py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {i.items.map((item) => (
                  <tr key={item.id} className="border-b last:border-0">
                    <td className="py-2">
                      {item.description}
                      {item.periodStart && item.periodEnd && (
                        <div className="text-xs text-muted-foreground">
                          {formatDate(item.periodStart)} – {formatDate(item.periodEnd)}
                        </div>
                      )}
                    </td>
                    <td className="py-2 text-right">{item.quantity}</td>
                    <td className="py-2 text-right">{formatEur(item.unitPrice)}</td>
                    <td className="py-2 text-right">
                      {item.taxCategory === 'S1'
                        ? `${item.taxRate} %`
                        : INVOICE_TAX_CATEGORY_LABELS[item.taxCategory]}
                    </td>
                    <td className="py-2 text-right tabular-nums">{formatEur(item.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {i.notes && (
            <p className="mt-3 whitespace-pre-line text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Notas: </span>
              {i.notes.replace(/^\[F2:[a-z_]+\]\s*/, '')}
            </p>
          )}
        </CardContent>
      </Card>

      <InternalNotesCard key={i.id} invoice={i} canManage={canManageInv} />

      <InvoiceActivityCard invoice={i} />

      {i.hash && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Veri*Factu</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              {i.qrCodeUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={i.qrCodeUrl} alt="QR Veri*Factu" className="size-32 rounded border" />
              )}
              <div className="min-w-0 space-y-1 text-xs">
                <p className="text-muted-foreground">Huella</p>
                <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[10px]">
                  {i.hash}
                </code>
                {i.previousHash && (
                  <>
                    <p className="text-muted-foreground">Huella anterior</p>
                    <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[10px]">
                      {i.previousHash}
                    </code>
                  </>
                )}
                {i.aeatCsv &&
                  (i.aeatCsv.startsWith('STUB-') ? (
                    <p className="text-muted-foreground">
                      Envío simulado (la plataforma está en modo de pruebas): no hay CSV de la AEAT.
                    </p>
                  ) : (
                    <p>CSV de la AEAT: {i.aeatCsv}</p>
                  ))}
              </div>
            </div>
            <VerifactuRecords invoiceId={i.id} />
            <p className="text-xs text-muted-foreground">
              Sistema de facturación: {VERIFACTU_SYSTEM.name} {VERIFACTU_SYSTEM.version} ·{' '}
              <a href={DECLARATION_PATH} target="_blank" rel="noreferrer" className="underline">
                declaración responsable
              </a>
            </p>
          </CardContent>
        </Card>
      )}

      {editOpen && <EditDraftDialog invoice={i} onClose={() => setEditOpen(false)} />}

      <Dialog open={dueOpen} onOpenChange={setDueOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cambiar el vencimiento</DialogTitle>
            <DialogDescription>
              Por ejemplo, si el inquilino ha pedido unos días más. Si la nueva fecha es de hoy en
              adelante, la factura deja de estar vencida y se paran los recordatorios.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Nueva fecha</Label>
              <DateSelect value={dueDate} onChange={setDueDate} future />
              <div className="flex flex-wrap gap-2 pt-1">
                {[7, 15, 30].map((days) => (
                  <Button
                    key={days}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      // Desde el vencimiento actual o, si ya pasó, desde hoy.
                      const today = localDateString();
                      const base = i.dueDate && i.dueDate >= today ? i.dueDate : today;
                      setDueDate(addDays(base, days));
                      if (!dueReason.trim()) setDueReason(`Prórroga de ${days} días`);
                    }}
                  >
                    +{days} días
                  </Button>
                ))}
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="due-reason">Motivo</Label>
              <Input
                id="due-reason"
                value={dueReason}
                onChange={(e) => setDueReason(e.target.value.slice(0, 300))}
                placeholder="Ha pedido pagar a final de mes"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDueOpen(false)}>
              Cancelar
            </Button>
            <Button
              disabled={!dueDate || !dueReason.trim() || updateInvoice.isPending}
              onClick={() => {
                const next = dueDate;
                if (!next) return;
                void safe(async () => {
                  await updateInvoice.mutateAsync({
                    id: i.id,
                    input: { dueDate: next, dueDateReason: dueReason.trim() },
                  });
                  setDueOpen(false);
                }, 'Vencimiento cambiado.');
              }}
            >
              {updateInvoice.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={paidOpen} onOpenChange={setPaidOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Registrar cobro</DialogTitle>
            <DialogDescription>
              Pendiente: {formatEur(i.amountPending)}. Para dinero que ya has recibido.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="paid-amount">Importe (€)</Label>
              <Input
                id="paid-amount"
                type="number"
                step="0.01"
                inputMode="decimal"
                value={paidAmount}
                onChange={(e) => setPaidAmount(Number(e.target.value))}
              />
            </div>
            <div className="space-y-1">
              <Label>Forma de pago</Label>
              <Select
                value={paidMethod}
                onValueChange={(v) => setPaidMethod(v as typeof paidMethod)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(METHOD_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {i.offlinePaymentMethod && (
              <p className="text-xs text-muted-foreground">
                El inquilino eligió pagar{' '}
                {i.offlinePaymentMethod === 'bank_transfer'
                  ? 'por transferencia'
                  : i.offlinePaymentMethod === 'cash'
                    ? 'en el local'
                    : 'por domiciliación'}
                .
              </p>
            )}
            {paidMethod !== 'cash' && paidAmount > 0 && paidAmount < i.amountPending && (
              <p className="text-xs text-destructive">
                Solo en efectivo se admite pagar una parte. Por otra vía se registra todo lo
                pendiente.
              </p>
            )}
            {depositPending > 0 && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={paidDeposit && paidAmount === i.amountPending}
                  disabled={paidAmount !== i.amountPending}
                  onChange={(e) => setPaidDeposit(e.target.checked)}
                />
                <span>
                  Incluye la fianza ({i.bundledDeposit!.invoiceNumber}, {formatEur(depositPending)}
                  ): se registra también, con la misma forma de pago. Total{' '}
                  {formatEur(i.amountPending + depositPending)}.
                  {paidAmount !== i.amountPending && (
                    <span className="block text-xs text-muted-foreground">
                      Solo al registrar la factura entera.
                    </span>
                  )}
                </span>
              </label>
            )}
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={paidOverride}
                onChange={(e) => setPaidOverride(e.target.checked)}
              />
              <span>
                Registrarlo aunque haya un cobro con tarjeta o domiciliación en curso (solo si sabes
                que ese cobro no va a entrar).
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPaidOpen(false)}>
              Cancelar
            </Button>
            <Button
              onClick={() =>
                safe(async () => {
                  await markPaid.mutateAsync({
                    id: i.id,
                    body: {
                      amount: paidAmount,
                      methodType: paidMethod,
                      ...(paidOverride ? { overridePaymentInFlight: true } : {}),
                      ...(depositPending > 0 && paidDeposit && paidAmount === i.amountPending
                        ? { includeBundledDeposit: true }
                        : {}),
                    },
                  });
                  setPaidOpen(false);
                  setPaidOverride(false);
                  setPaidDeposit(true);
                }, 'Cobro registrado.')
              }
              disabled={paidAmount <= 0 || paidAmount > i.amountPending || markPaid.isPending}
            >
              {markPaid.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Registrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={voidOpen} onOpenChange={setVoidOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Anular la factura emitida por error</DialogTitle>
            <DialogDescription>
              Solo si no debía existir: una factura de prueba, duplicada o de una operación que no
              se hizo. Deja de contar en los libros y en los informes
              {i.hash ? ', y se envía a la AEAT su registro de anulación' : ''}. Si la operación
              existió y cambia el importe o algún dato, lo correcto es rectificarla.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="void-reason">Por qué se emitió por error</Label>
            <Input
              id="void-reason"
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              maxLength={500}
              placeholder="Por ejemplo: factura duplicada de la FA/2026/00012"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setVoidOpen(false)}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              disabled={voidInvoice.isPending || voidReason.trim().length < 5}
              onClick={() =>
                void safe(async () => {
                  await voidInvoice.mutateAsync({
                    id: i.id,
                    body: { reason: voidReason.trim() },
                  });
                  setVoidOpen(false);
                }, 'Factura anulada.')
              }
            >
              {voidInvoice.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Anular la factura
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rectifyOpen} onOpenChange={setRectifyOpen}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="pr-6">Rectificar la factura {i.invoiceNumber}</DialogTitle>
            <DialogDescription>
              Se crea una factura rectificativa en borrador. Al emitirla se envía a la AEAT.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="space-y-1">
                <Label>Por qué se rectifica</Label>
                <Select
                  value={rectifyType}
                  onValueChange={(v) => setRectifyType(v as RectificationTypeValue)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(RECTIFICATION_TYPE_LABELS) as RectificationTypeValue[]).map(
                      (key) => (
                        <SelectItem key={key} value={key}>
                          {RECTIFICATION_TYPE_LABELS[key]}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="rect-reason">Qué se corrige</Label>
                <Input
                  id="rect-reason"
                  value={rectifyReason}
                  onChange={(e) => setRectifyReason(e.target.value.slice(0, 500))}
                  placeholder="NIF equivocado, importe mal puesto…"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Cómo se corrige</Label>
              <div className="space-y-2 rounded border p-3 text-sm">
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="correctionMethod"
                    className="mt-1"
                    checked={rectifyMethod === 'by_differences'}
                    onChange={() => {
                      setRectifyMethod('by_differences');
                      setRectifyItems(rectifyStart(i, 'by_differences'));
                    }}
                  />
                  <span>
                    <span className="font-medium">Por diferencias</span>
                    <span className="block text-xs text-muted-foreground">
                      Solo lo que cambia: en negativo lo que se resta. De entrada viene todo en
                      negativo (deja la factura a cero); quita o cambia las líneas que no toquen.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="correctionMethod"
                    className="mt-1"
                    checked={rectifyMethod === 'by_substitution'}
                    onChange={() => {
                      setRectifyMethod('by_substitution');
                      setRectifyItems(rectifyStart(i, 'by_substitution'));
                    }}
                  />
                  <span>
                    <span className="font-medium">Por sustitución</span>
                    <span className="block text-xs text-muted-foreground">
                      La factura entera con los importes correctos: sustituye a la original. Solo si
                      aún no se ha cobrado nada.
                    </span>
                  </span>
                </label>
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Líneas</Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setRectifyItems((curr) => [
                      ...curr,
                      { description: '', quantity: 1, unitPrice: 0, taxRate: 21 },
                    ])
                  }
                >
                  <Plus className="mr-1 h-3 w-3" /> Añadir línea
                </Button>
              </div>
              <ul className="space-y-3">
                {rectifyItems.map((it, idx) => (
                  <li key={idx} className="space-y-2 rounded border p-2">
                    <div className="flex gap-2">
                      <Input
                        aria-label="Concepto"
                        placeholder="Concepto"
                        value={it.description}
                        onChange={(e) =>
                          setRectifyItems((curr) =>
                            curr.map((row, n) =>
                              n === idx ? { ...row, description: e.target.value } : row,
                            ),
                          )
                        }
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Quitar línea"
                        disabled={rectifyItems.length === 1}
                        onClick={() =>
                          setRectifyItems((curr) => curr.filter((_row, n) => n !== idx))
                        }
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">Cantidad</Label>
                        <Input
                          type="number"
                          step="1"
                          min="1"
                          inputMode="numeric"
                          value={it.quantity}
                          onChange={(e) =>
                            setRectifyItems((curr) =>
                              curr.map((row, n) =>
                                n === idx ? { ...row, quantity: Number(e.target.value) } : row,
                              ),
                            )
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">Precio (€)</Label>
                        <Input
                          type="number"
                          step="0.01"
                          inputMode="decimal"
                          value={it.unitPrice}
                          onChange={(e) =>
                            setRectifyItems((curr) =>
                              curr.map((row, n) =>
                                n === idx ? { ...row, unitPrice: Number(e.target.value) } : row,
                              ),
                            )
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">IVA (%)</Label>
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          max="100"
                          inputMode="decimal"
                          value={it.taxRate}
                          onChange={(e) =>
                            setRectifyItems((curr) =>
                              curr.map((row, n) =>
                                n === idx ? { ...row, taxRate: Number(e.target.value) } : row,
                              ),
                            )
                          }
                        />
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="text-right text-sm tabular-nums">
                Total de la rectificativa:{' '}
                <span className="font-semibold">{formatEur(rectifyTotal)}</span>
              </p>
            </div>
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">Qué pasará</p>
              <p className="mt-1">
                {rectifyMethod === 'by_differences'
                  ? `Se crea una rectificativa en borrador por ${formatEur(rectifyTotal)}, que se suma a la factura ${i.invoiceNumber} (en negativo, resta).`
                  : `Se crea en borrador una factura nueva por ${formatEur(rectifyTotal)} que sustituye entera a la ${i.invoiceNumber}.`}{' '}
                Mientras sea borrador no cuenta: al emitirla recibe su número, se registra en
                Veri*Factu y ya no se puede borrar.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRectifyOpen(false)}>
              Cancelar
            </Button>
            <Button
              onClick={() =>
                safe(async () => {
                  const created = await rectify.mutateAsync({
                    id: i.id,
                    input: {
                      rectificationType: rectifyType,
                      correctionMethod: rectifyMethod,
                      reason: rectifyReason.trim(),
                      items: rectifyItems.map((it) => ({
                        description: it.description,
                        quantity: it.quantity,
                        unitPrice: it.unitPrice,
                        taxRate: it.taxRate,
                        taxCategory:
                          it.taxRate === 0
                            ? it.taxCategory && it.taxCategory !== 'S1'
                              ? it.taxCategory
                              : 'N1'
                            : 'S1',
                      })),
                    },
                  });
                  setRectifyOpen(false);
                  router.push(`/invoices/${created.id}`);
                }, 'Rectificativa creada en borrador.')
              }
              disabled={rectify.isPending || !rectifyValid}
            >
              {rectify.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Crear rectificativa
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={refundOpen} onOpenChange={setRefundOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {i.amountOverpaid > 0 ? 'Devolver lo cobrado de más' : 'Devolver dinero'}
            </DialogTitle>
            <DialogDescription>
              {i.amountOverpaid > 0
                ? `Se han cobrado ${formatEur(i.amountOverpaid)} de más. Al devolverlos, la factura se queda como está y no se emite rectificativa.`
                : 'Se emite una rectificativa por lo devuelto, que queda en la contabilidad.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {refundOptions?.unconfirmed && (
              <p
                role="alert"
                className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
              >
                El {formatDateTime(refundOptions.unconfirmed.since)} se pidió devolver{' '}
                {formatEur(refundOptions.unconfirmed.amount)} y la pasarela no contestó: no sabemos
                si se hizo. No lo devuelvas por otra vía. Repítelo por ese importe y lo
                comprobaremos: si ya estaba hecho, no se devolverá dos veces.
              </p>
            )}
            {!refundOptions ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Comprobando cómo se cobró…
              </p>
            ) : refundOptions.creditAvailable && refundOptions.excess <= 0 ? (
              <div className="space-y-2 rounded border p-3 text-sm">
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="refundMethod"
                    className="mt-1"
                    checked={!refundAsCredit}
                    onChange={() => setRefundAsCredit(false)}
                  />
                  <span>
                    <span className="font-medium">Devolver el dinero</span>
                    <span className="block text-xs text-muted-foreground">
                      {refundHowText(refundOptions)}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="refundMethod"
                    className="mt-1"
                    checked={refundAsCredit}
                    onChange={() => setRefundAsCredit(true)}
                  />
                  <span>
                    <span className="font-medium">Dejarlo como saldo a favor</span>
                    <span className="block text-xs text-muted-foreground">
                      No sale dinero: se descuenta de su próxima factura.
                    </span>
                  </span>
                </label>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{refundHowText(refundOptions)}</p>
            )}
            {!refundAsCredit && refundOptions?.how === 'manual' && (
              <div className="space-y-1">
                <Label>¿Cómo se lo devuelves?</Label>
                <Select
                  value={refundMethod}
                  onValueChange={(v) => setRefundMethod(v as ManualPaymentMethodValue)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {REFUND_METHOD_OPTIONS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {refundMethod === 'cash' && (
                  <p className="text-xs text-muted-foreground">
                    Sale de la caja de hoy: el arqueo lo descuenta.
                  </p>
                )}
              </div>
            )}
            {!refundAsCredit && refundOptions?.how === 'bank' && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={refundBankDone}
                  onChange={(e) => setRefundBankDone(e.target.checked)}
                />
                <span>Ya lo he devuelto en el banco o en el panel del TPV</span>
              </label>
            )}
            <div className="space-y-1">
              <Label htmlFor="refund-amount">Importe (€)</Label>
              <Input
                id="refund-amount"
                type="number"
                step="0.01"
                inputMode="decimal"
                value={refundAmount}
                onChange={(e) => setRefundAmount(Number(e.target.value))}
              />
              <p className="text-xs text-muted-foreground">
                Como mucho {formatEur(refundOptions?.refundable ?? refundable)}{' '}
                {i.amountOverpaid > 0
                  ? '(lo cobrado de más).'
                  : '(lo cobrado menos lo ya devuelto).'}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="refund-reason">Motivo</Label>
              <Input
                id="refund-reason"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRefundOpen(false)}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              disabled={
                refund.isPending ||
                !refundOptions ||
                refundAmount <= 0 ||
                refundAmount > refundOptions.refundable ||
                (!refundAsCredit && refundOptions.how === 'bank' && !refundBankDone)
              }
              onClick={() => void submitRefund(!refundAsCredit && refundOptions?.how === 'bank')}
            >
              {refund.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {refundAsCredit
                ? 'Dejar como saldo a favor'
                : refundOptions?.how === 'gateway'
                  ? 'Devolver'
                  : 'Registrar la devolución'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
