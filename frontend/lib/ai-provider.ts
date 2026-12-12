/** Client-safe types and helpers; the server-only loader is in `ai-provider-status.ts`. Mirrors the backend `GET /workspaces/:id/ai-provider` response (BYOK). `keyHint`/`usage` only for owners/admins. */
export type AiProviderStatus = {
  configured: boolean;
  provider: 'openai';
  model: string | null;
  status: 'not_configured' | 'active' | 'invalid';
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  validatedAt: string | null;
  updatedAt: string | null;
  keyHint?: string | null;
  supportedModels: string[];
  usage?: { day: string; requests: number; inputTokens: number; outputTokens: number; dailyRequestLimit: number };
};

export function isAiAvailable(status: AiProviderStatus | null): boolean {
  return Boolean(status?.configured && status.status === 'active');
}

export const AI_ERROR_TEXT: Record<string, string> = {
  invalid_key: 'OpenAI rejected the saved key (it may have been revoked or expired). Replace it to turn AI back on.',
  permission_denied: 'The saved key is not allowed to use the selected model. Replace the key or choose another model.',
  quota_exceeded: 'The last AI request failed because the OpenAI account is out of quota. Add billing credit with OpenAI.',
};
