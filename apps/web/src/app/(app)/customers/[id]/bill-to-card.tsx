'use client';

import { isValidSpanishTaxId, type CustomerDto } from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { Can } from '@/components/auth/can';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/auth/api';
import { useSetCustomerBillTo } from '@/lib/customers/hooks';

interface Form {
  name: string;
  taxId: string;
  address: string;
  postalCode: string;
  city: string;
  country: string;
}

/**
 * «Facturar a otros datos»: el inquilino contrata con sus datos, pero sus
 * facturas salen a nombre de otros (normalmente su empresa). Las facturas ya
 * emitidas no cambian.
 */
export function BillToCard({ customer }: { customer: CustomerDto }) {
  const bill = customer.billTo;
  const save = useSetCustomerBillTo();
  const ask = useConfirm();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Form>(blank(customer));

  function edit() {
    setForm(
      bill
        ? {
            name: bill.name,
            taxId: bill.taxId,
            address: bill.address ?? '',
            postalCode: bill.postalCode ?? '',
            city: bill.city ?? '',
            country: bill.country,
          }
        : blank(customer),
    );
    setOpen(true);
  }

  const badTaxId =
    form.country === 'ES' && form.taxId.trim().length > 0 && !isValidSpanishTaxId(form.taxId);
  const ready = form.name.trim().length >= 2 && form.taxId.trim().length >= 3 && !badTaxId;

  async function submit() {
    try {
      await save.mutateAsync({
        id: customer.id,
        input: {
          billTo: {
            name: form.name.trim(),
            taxId: form.taxId.trim(),
            address: form.address.trim(),
            postalCode: form.postalCode.trim(),
            city: form.city.trim(),
            country: form.country.trim().toUpperCase() || 'ES',
          },
        },
      });
      toast.success('Sus facturas nuevas saldrán con estos datos.');
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function remove() {
    const ok = await ask({
      title: '¿Facturar otra vez con sus datos de contacto?',
      description: 'Sus facturas nuevas saldrán a su nombre. Las ya emitidas no cambian.',
      confirmLabel: 'Quitar los datos de facturación',
    });
    if (!ok) return;
    try {
      await save.mutateAsync({ id: customer.id, input: { billTo: null } });
      toast.success('Sus facturas nuevas saldrán con sus datos de contacto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  const set = (key: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Card className="mt-4">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Datos de facturación</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-start justify-between gap-3 text-sm">
        {bill ? (
          <div>
            <p className="font-medium">{bill.name}</p>
            <p className="text-muted-foreground">NIF {bill.taxId}</p>
            {(bill.address || bill.city) && (
              <p className="text-muted-foreground">
                {[bill.address, [bill.postalCode, bill.city].filter(Boolean).join(' ')]
                  .filter(Boolean)
                  .join(', ')}
              </p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              Sus facturas salen con estos datos, no con los de contacto.
            </p>
          </div>
        ) : (
          <p className="text-muted-foreground">
            Sus facturas salen con sus datos de contacto. Si las quiere a nombre de su empresa, pon
            aquí sus datos.
          </p>
        )}
        <Can permission="customers:write">
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={edit} disabled={save.isPending}>
              {bill ? 'Cambiar' : 'Facturar a otros datos'}
            </Button>
            {bill && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void remove()}
                disabled={save.isPending}
              >
                Quitar
              </Button>
            )}
          </div>
        </Can>
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Facturar a otros datos</DialogTitle>
            <DialogDescription>
              Sus facturas nuevas saldrán a nombre de estos datos. El contrato, el área de clientes
              y los avisos siguen con sus datos de contacto.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="bill-name">Razón social o nombre</Label>
              <Input id="bill-name" value={form.name} onChange={set('name')} maxLength={200} />
            </div>
            <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
              <div className="space-y-1">
                <Label htmlFor="bill-tax">NIF o CIF</Label>
                <Input id="bill-tax" value={form.taxId} onChange={set('taxId')} maxLength={40} />
                {badTaxId && <p className="text-xs text-destructive">El NIF o CIF no es válido.</p>}
              </div>
              <div className="space-y-1">
                <Label htmlFor="bill-country">País</Label>
                <Input
                  id="bill-country"
                  value={form.country}
                  maxLength={2}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, country: e.target.value.toUpperCase() }))
                  }
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="bill-address">Dirección fiscal</Label>
              <Input
                id="bill-address"
                value={form.address}
                onChange={set('address')}
                maxLength={300}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-[8rem_1fr]">
              <div className="space-y-1">
                <Label htmlFor="bill-cp">Código postal</Label>
                <Input
                  id="bill-cp"
                  value={form.postalCode}
                  onChange={set('postalCode')}
                  maxLength={20}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="bill-city">Ciudad</Label>
                <Input id="bill-city" value={form.city} onChange={set('city')} maxLength={120} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={() => void submit()} disabled={!ready || save.isPending}>
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function blank(c: CustomerDto): Form {
  return { name: '', taxId: '', address: '', postalCode: '', city: '', country: c.country || 'ES' };
}
