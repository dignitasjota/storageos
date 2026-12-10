'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type ChangePasswordInput,
  ChangePasswordSchema,
  type UpdateProfileInput,
  UpdateProfileSchema,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { AppLockPanel } from './app-lock-panel';
import { DailySummaryCard } from './daily-summary-card';
import { EmailChange } from './email-change';
import { EmailNoticesForm } from './email-notices-form';
import { MyTelegramCard } from './my-telegram-card';
import { NoticeDeliveryCard } from './notice-delivery-card';
import { NoticePrefsCard } from './notice-prefs-card';
import { PUSH_DEVICES_KEY, PushDevicesCard } from './push-devices-card';
import { SessionsPanel } from './sessions-panel';
import { TwoFactorPanel } from './two-factor-panel';

import { DevicePushCard } from '@/components/push/device-push-card';
import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { useMe } from '@/lib/auth/hooks';
import { rememberStaffPush } from '@/lib/push/staff-device';
import { useChangePassword, useUpdateProfile } from '@/lib/users/hooks';

export default function ProfileSettingsPage() {
  const t = useTranslations('settings.profile');
  const tCommon = useTranslations('common');
  const me = useMe();
  const queryClient = useQueryClient();
  // `?tab=2fa` (o cualquier otra pestaña) abre directamente esa pestaña.
  const [tab, setTab] = useState('profile');
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    if (
      wanted &&
      ['profile', 'password', '2fa', 'sessions', 'app-lock', 'notices'].includes(wanted)
    )
      setTab(wanted);
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="profile">{t('tabs.profile')}</TabsTrigger>
          <TabsTrigger value="password">{t('tabs.password')}</TabsTrigger>
          <TabsTrigger value="2fa">Verificación en dos pasos</TabsTrigger>
          <TabsTrigger value="sessions">Sesiones</TabsTrigger>
          <TabsTrigger value="app-lock">App del móvil</TabsTrigger>
          <TabsTrigger value="notices">Avisos</TabsTrigger>
        </TabsList>
        <TabsContent value="profile" className="mt-6 max-w-lg">
          {me.data ? (
            <ProfileForm
              defaultValues={{
                fullName: me.data.user.fullName,
                phone: me.data.user.phone ?? '',
              }}
              email={me.data.user.email}
              t={t}
              tCommon={tCommon}
            />
          ) : null}
        </TabsContent>
        <TabsContent value="password" className="mt-6 max-w-lg">
          <PasswordForm t={t} tCommon={tCommon} />
        </TabsContent>
        <TabsContent value="2fa" className="mt-6">
          <TwoFactorPanel />
        </TabsContent>
        <TabsContent value="sessions" className="mt-6 max-w-2xl">
          <SessionsPanel />
        </TabsContent>
        <TabsContent value="app-lock" className="mt-6">
          <AppLockPanel />
        </TabsContent>
        <TabsContent value="notices" className="mt-6 max-w-lg space-y-6">
          <DevicePushCard
            fetcher={apiFetch}
            basePath="/me/push"
            scopeNote="Elige abajo qué avisos quieres. Solo te llegan los de tus locales."
            onSubscribedChange={(on) => {
              rememberStaffPush(on ? (me.data?.user.id ?? null) : null);
              void queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY });
            }}
          />
          <PushDevicesCard />
          <MyTelegramCard />
          <NoticePrefsCard />
          <NoticeDeliveryCard />
          <EmailNoticesForm />
          <DailySummaryCard />
        </TabsContent>
      </Tabs>
    </div>
  );
}

interface ProfileFormProps {
  defaultValues: UpdateProfileInput;
  email: string;
  t: ReturnType<typeof useTranslations<'settings.profile'>>;
  tCommon: ReturnType<typeof useTranslations<'common'>>;
}

function ProfileForm({ defaultValues, email, t, tCommon }: ProfileFormProps) {
  const update = useUpdateProfile();
  const form = useForm<UpdateProfileInput>({
    resolver: zodResolver(UpdateProfileSchema),
    defaultValues,
  });

  useEffect(() => {
    form.reset(defaultValues);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultValues.fullName, defaultValues.phone]);

  async function onSubmit(values: UpdateProfileInput) {
    try {
      await update.mutateAsync(values);
      toast.success(t('success'));
    } catch (err) {
      const msg = err instanceof ApiError ? err.body.message : tCommon('errors.generic');
      toast.error(msg);
    }
  }

  return (
    <Form {...form}>
      <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <FormField
          control={form.control}
          name="fullName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('fullName')}</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="phone"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('phone')}</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <EmailChange email={email} />
        <Button type="submit" disabled={form.formState.isSubmitting}>
          {form.formState.isSubmitting ? tCommon('loading') : t('submit')}
        </Button>
      </form>
    </Form>
  );
}

interface PasswordFormProps {
  t: ReturnType<typeof useTranslations<'settings.profile'>>;
  tCommon: ReturnType<typeof useTranslations<'common'>>;
}

function PasswordForm({ t, tCommon }: PasswordFormProps) {
  const change = useChangePassword();
  const form = useForm<ChangePasswordInput>({
    resolver: zodResolver(ChangePasswordSchema),
    defaultValues: { currentPassword: '', newPassword: '' },
  });

  async function onSubmit(values: ChangePasswordInput) {
    try {
      await change.mutateAsync(values);
      toast.success(t('passwordTab.success'));
      form.reset({ currentPassword: '', newPassword: '' });
    } catch (err) {
      if (err instanceof ApiError) {
        const code = (err.body as { code?: string }).code;
        if (code === 'wrong_current_password' || err.statusCode === 403) {
          toast.error(t('passwordTab.errors.wrongCurrent'));
          form.setValue('currentPassword', '');
          return;
        }
        toast.error(err.body.message || tCommon('errors.generic'));
        return;
      }
      toast.error(tCommon('errors.network'));
    }
  }

  return (
    <Form {...form}>
      <form className="space-y-4" onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <FormField
          control={form.control}
          name="currentPassword"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('passwordTab.currentPassword')}</FormLabel>
              <FormControl>
                <Input {...field} type="password" autoComplete="current-password" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="newPassword"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('passwordTab.newPassword')}</FormLabel>
              <FormControl>
                <Input {...field} type="password" autoComplete="new-password" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type="submit" disabled={form.formState.isSubmitting}>
          {form.formState.isSubmitting ? tCommon('loading') : t('passwordTab.submit')}
        </Button>
      </form>
    </Form>
  );
}
