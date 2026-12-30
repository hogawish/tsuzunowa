import { z } from 'zod/v4';

export const serverOperatorSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  avatar: z.string().nullable(),
  status: z.number().int(),
  isSelf: z.boolean(),
  /** Named in the server's configuration, which is also where that ends. */
  fromConfiguration: z.boolean(),
  /** Null for the configuration, and for whoever was added on the server. */
  addedBy: z.string().nullable(),
  addedAt: z.iso.datetime().nullable(),
  /** When they last opened Server administration. */
  openedAt: z.iso.datetime().nullable(),
  /** Working keys for the whole server that end when they are removed. */
  managementKeys: z.number().int().nonnegative(),
});
export type ServerOperator = z.infer<typeof serverOperatorSchema>;

export const serverOperatorsSchema = z.object({
  operators: z.array(serverOperatorSchema),
  /** How the reader can prove who they are before a change. */
  verification: z.object({ password: z.boolean(), google: z.boolean() }),
});
export type ServerOperators = z.infer<typeof serverOperatorsSchema>;

export const serverOperatorChangeInputSchema = z.strictObject({
  accountId: z.string().min(1).max(30),
  currentPassword: z.string().min(1).optional(),
  googleCode: z.string().min(1).optional(),
});
export type ServerOperatorChangeInput = z.infer<
  typeof serverOperatorChangeInputSchema
>;
