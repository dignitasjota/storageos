'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type Disable2faInput,
  Disable2faSchema,
  type Regenerate2faRecoveryCodesInput,
  Regenerate2faRecoveryCodesSchema,
  type Verify2faSetupInput,
  Verify2faSetupSchema,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { QRCodeSVG } from 'qrcode.react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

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
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError } from '@/lib/auth/api';
import {
  useDisable2fa,
  useRegenerate2faRecoveryCodes,
  useSetup2fa,
  useTwoFactorStatus,
  useVerify2faSetup,
} from '@/lib/two-factor/hooks';

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/** Tu verificación en dos pasos (personal): activar, códigos de recuperación, desactivar. */
export function TwoFactorPanel() {
  const t = useTranslations('security');
  const tCommon = useTranslations('common');
  const status = useTwoFactorStatus();

  const [setupUri, setSetupUri] = useState<string | null>(null);
  const [setupSecret, setSetupSecret] = useState<string | null>(null);
  const [showCodes, setShowCodes] = useState<string[] | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);

  const setup = useSetup2fa();
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState('');
  const verify = useVerify2faSetup();
  const disable = useDisable2fa();
  const regenerate = useRegenerate2faRecoveryCodes();

  const verifyForm = useForm<Verify2faSetupInput>({
    resolver: zodResolver(Verify2faSetupSchema),
    defaultValues: { code: '' },
  });

  async function handleSetup() {
    try {
      const result = await setup.mutateAsync({ currentPassword: password });
      setAskPassword(false);
      setPassword('');
      setSetupUri(result.otpauthUri);
      setSetupSecret(result.secretBase32);
    } catch (err) {
      const msg = err instanceof ApiError ? err.body.message : tCommon('errors.generic');
      toast.error(msg);
    }
  }

  async function handleVerify(values: Verify2faSetupInput) {
    try {
      const result = await verify.mutateAsync(values);
      setShowCodes(result.recoveryCodes);
      setSetupUri(null);
      setSetupSecret(null);
      verifyForm.reset();
    } catch (err) {
      if (err instanceof ApiError) {
        if ((err.body as { code?: string }).code === 'invalid_code') {
          toast.error(t('enable.errors.invalidCode'));
          verifyForm.setValue('code', '');
          return;
        }
        toast.error(err.body.message || tCommon('errors.generic'));
        return;
      }
      toast.error(tCommon('errors.network'));
    }
  }

  function handleCopy() {
    if (!showCodes) return;
    void navigator.clipboard.writeText(showCodes.join('\n'));
    toast.success(t('copied'));
  }

  function handleDownload() {
    if (!showCodes) return;
    const blob = new Blob([showCodes.join('\n') + '\n'], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'storageos-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  }

  if (status.isLoading || !status.data) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const enabled = status.data.enabled;

  return (
    <div className="max-w-2xl space-y-6">
      <p className="text-sm text-muted-foreground">{t('subtitle')}</p>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle>{enabled ? t('status.enabled') : t('status.disabled')}</CardTitle>
            <Badge variant={enabled ? 'default' : 'outline'}>
              {enabled ? t('status.enabled') : t('status.disabled')}
            </Badge>
          </div>
          {enabled && (
            <CardDescription>
              {t('status.enrolledAt', { date: formatDate(status.data.enrolledAt) })} ·{' '}
              {t('status.recoveryRemaining', {
                count: status.data.recoveryCodesRemaining,
              })}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="flex flex-wrap gap-3">
          {!enabled && !setupUri && !askPassword && (
            <Button onClick={() => setAskPassword(true)}>{t('enable.cta')}</Button>
          )}
          {!enabled && !setupUri && askPassword && (
            <form
              method="post"
              className="w-full max-w-sm space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSetup();
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="setup-password">{t('enable.password')}</Label>
                <Input
                  id="setup-password"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setAskPassword(false);
                    setPassword('');
                  }}
                >
                  {t('enable.cancel')}
                </Button>
                <Button type="submit" disabled={!password || setup.isPending}>
                  {setup.isPending ? tCommon('loading') : t('enable.continue')}
                </Button>
              </div>
            </form>
          )}
          {enabled && (
            <>
              <Button variant="outline" onClick={() => setRegenerateOpen(true)}>
                {t('regenerateCta')}
              </Button>
              <Button variant="destructive" onClick={() => setDisableOpen(true)}>
                {t('disableCta')}
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      {setupUri && setupSecret && (
        <Card>
          <CardHeader>
            <CardTitle>{t('enable.scanTitle')}</CardTitle>
            <CardDescription>{t('enable.scanBody')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="flex justify-center rounded-md border bg-white p-4">
              <QRCodeSVG value={setupUri} size={192} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium">{t('enable.secretLabel')}</p>
              <code className="block break-all rounded bg-muted px-3 py-2 text-xs">
                {setupSecret}
              </code>
            </div>
            <div className="space-y-2 border-t pt-4">
              <h3 className="font-medium">{t('enable.verifyTitle')}</h3>
              <p className="text-sm text-muted-foreground">{t('enable.verifyBody')}</p>
              <Form {...verifyForm}>
                <form
                  className="space-y-4"
                  onSubmit={verifyForm.handleSubmit(handleVerify)}
                  noValidate
                >
                  <FormField
                    control={verifyForm.control}
                    name="code"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t('enable.code')}</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setSetupUri(null);
                        setSetupSecret(null);
                        verifyForm.reset();
                      }}
                    >
                      {t('enable.cancel')}
                    </Button>
                    <Button type="submit" disabled={verifyForm.formState.isSubmitting}>
                      {verifyForm.formState.isSubmitting ? tCommon('loading') : t('enable.submit')}
                    </Button>
                  </div>
                </form>
              </Form>
            </div>
          </CardContent>
        </Card>
      )}

      {showCodes && (
        <Card>
          <CardHeader>
            <CardTitle>{t('codesTitle')}</CardTitle>
            <CardDescription>{t('codesBody')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-md border bg-muted/30 p-4 font-mono text-sm">
              {showCodes.map((code) => (
                <li key={code}>{code}</li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={handleCopy}>
                {t('copy')}
              </Button>
              <Button variant="outline" onClick={handleDownload}>
                {t('download')}
              </Button>
              <Button onClick={() => setShowCodes(null)}>{t('done')}</Button>
            </div>
          </CardContent>
        </Card>
      )}

      <DisableDialog
        open={disableOpen}
        onClose={() => setDisableOpen(false)}
        onSubmit={(input) =>
          disable.mutateAsync(input).then(() => {
            toast.success(t('status.disabled'));
            setDisableOpen(false);
          })
        }
      />

      <RegenerateDialog
        open={regenerateOpen}
        onClose={() => setRegenerateOpen(false)}
        onSubmit={(input) =>
          regenerate.mutateAsync(input).then((res) => {
            setRegenerateOpen(false);
            setShowCodes(res.recoveryCodes);
          })
        }
      />
    </div>
  );
}

interface DisableFormValues {
  currentPassword: string;
  code: string;
}

function DisableDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (input: Disable2faInput) => Promise<unknown>;
}) {
  const t = useTranslations('security');
  const tCommon = useTranslations('common');
  const [method, setMethod] = useState<'totp' | 'recovery'>('totp');
  // Un solo campo de código (de la app o de recuperación): el esquema del API
  // exige que el otro no vaya, así que se valida al enviar según el método.
  const form = useForm<DisableFormValues>({
    defaultValues: { currentPassword: '', code: '' },
  });

  async function handle(values: DisableFormValues) {
    const raw =
      method === 'totp'
        ? { currentPassword: values.currentPassword, code: values.code }
        : { currentPassword: values.currentPassword, recoveryCode: values.code };
    const parsed = Disable2faSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path[0] === 'currentPassword' ? 'currentPassword' : 'code';
        form.setError(field, {
          message:
            field === 'currentPassword'
              ? t('disableDialog.passwordRequired')
              : method === 'totp'
                ? t('disableDialog.codeInvalid')
                : t('disableDialog.recoveryInvalid'),
        });
      }
      return;
    }
    const payload: Disable2faInput = parsed.data;
    try {
      await onSubmit(payload);
      form.reset();
      setMethod('totp');
    } catch (err) {
      if (err instanceof ApiError) {
        const code = (err.body as { code?: string }).code;
        if (code === 'wrong_current_password') {
          toast.error(t('errors.wrongPassword'));
          form.setValue('currentPassword', '');
          return;
        }
        if (code === 'invalid_code') {
          toast.error(t('errors.invalidCode'));
          return;
        }
        if (code === 'two_factor_required_by_policy') {
          toast.error(t('errors.requiredByPolicy'));
          return;
        }
        toast.error(err.body.message || tCommon('errors.generic'));
        return;
      }
      toast.error(tCommon('errors.network'));
    }
  }

  function changeMethod(next: 'totp' | 'recovery') {
    setMethod(next);
    form.setValue('code', '');
    form.clearErrors('code');
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('disableDialog.title')}</DialogTitle>
          <DialogDescription>{t('disableDialog.description')}</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(handle)} noValidate>
            <FormField
              control={form.control}
              name="currentPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('disableDialog.currentPassword')}</FormLabel>
                  <FormControl>
                    <Input {...field} type="password" autoComplete="current-password" />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="space-y-2">
              <Label htmlFor="disable-2fa-method">{t('disableDialog.method')}</Label>
              <Select value={method} onValueChange={(v) => changeMethod(v as 'totp' | 'recovery')}>
                <SelectTrigger id="disable-2fa-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="totp">{t('disableDialog.methodTotp')}</SelectItem>
                  <SelectItem value="recovery">{t('disableDialog.methodRecovery')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <FormField
              control={form.control}
              name="code"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('disableDialog.code')}</FormLabel>
                  <FormControl>
                    {method === 'totp' ? (
                      <Input
                        {...field}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                      />
                    ) : (
                      <Input {...field} autoComplete="off" />
                    )}
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" variant="destructive" disabled={form.formState.isSubmitting}>
                {form.formState.isSubmitting ? tCommon('loading') : t('disableDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function RegenerateDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (input: Regenerate2faRecoveryCodesInput) => Promise<unknown>;
}) {
  const t = useTranslations('security');
  const tCommon = useTranslations('common');
  const form = useForm<Regenerate2faRecoveryCodesInput>({
    resolver: zodResolver(Regenerate2faRecoveryCodesSchema),
    defaultValues: { currentPassword: '', code: '' },
  });

  async function handle(values: Regenerate2faRecoveryCodesInput) {
    try {
      await onSubmit(values);
      form.reset();
    } catch (err) {
      if (err instanceof ApiError) {
        const code = (err.body as { code?: string }).code;
        if (code === 'wrong_current_password') {
          toast.error(t('errors.wrongPassword'));
          form.setValue('currentPassword', '');
          return;
        }
        if (code === 'invalid_code') {
          toast.error(t('errors.invalidCode'));
          form.setValue('code', '');
          return;
        }
        toast.error(err.body.message || tCommon('errors.generic'));
        return;
      }
      toast.error(tCommon('errors.network'));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('regenerateDialog.title')}</DialogTitle>
          <DialogDescription>{t('regenerateDialog.description')}</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form className="space-y-4" onSubmit={form.handleSubmit(handle)} noValidate>
            <FormField
              control={form.control}
              name="currentPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('regenerateDialog.currentPassword')}</FormLabel>
                  <FormControl>
                    <Input {...field} type="password" autoComplete="current-password" />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="code"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('regenerateDialog.code')}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                {form.formState.isSubmitting ? tCommon('loading') : t('regenerateDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
