import { z } from 'zod';

/** Avisos sobre la cuenta del super admin. */
export const UpdateAccountNoticePrefsSchema = z.object({
  /** Avisar cuando otra persona del panel hace una acción delicada. */
  delicateActions: z.boolean(),
});
export type UpdateAccountNoticePrefsInput = z.infer<typeof UpdateAccountNoticePrefsSchema>;

export interface AccountNoticePrefsDto {
  delicateActions: boolean;
}
