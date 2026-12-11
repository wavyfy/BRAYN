import { apiFetch } from './api';
import type { AiProviderStatus } from './ai-provider';

/** `null` when the status could not be read — callers treat that as "AI unavailable", never as configured. */
export async function loadAiProviderStatus(workspaceId: string): Promise<AiProviderStatus | null> {
  try {
    return (await apiFetch(`/api/v1/workspaces/${workspaceId}/ai-provider`)) as AiProviderStatus;
  } catch {
    return null;
  }
}
