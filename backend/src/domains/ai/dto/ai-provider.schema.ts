import { z } from 'zod';

/** The key is trimmed and length-bounded here; its shape and validity are checked by WorkspaceAiCredentialService. */
export const saveAiCredentialSchema = z.object({
  apiKey: z.string().trim().min(1).max(300),
  model: z.string().trim().min(1).max(100),
});
export type SaveAiCredentialInput = z.infer<typeof saveAiCredentialSchema>;

export const setAiModelSchema = z.object({ model: z.string().trim().min(1).max(100) });
export type SetAiModelInput = z.infer<typeof setAiModelSchema>;
