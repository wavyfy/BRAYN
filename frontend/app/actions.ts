'use server';

import { apiFetch, ApiError } from '@/lib/api';

export async function createWorkspace(name: string) {
  return apiFetch('/api/v1/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
}

export async function renameWorkspace(workspaceId: string, name: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}`, { method: 'PATCH', body: JSON.stringify({ name }) });
}

export async function addMember(workspaceId: string, userId: string, role: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/members`, {
    method: 'POST',
    body: JSON.stringify({ userId, role }),
  });
}

export async function updateMemberRole(workspaceId: string, userId: string, role: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/members/${userId}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });
}

export async function removeMember(workspaceId: string, userId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/members/${userId}`, { method: 'DELETE' });
}

export async function transferOwnership(workspaceId: string, userId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/members/${userId}/ownership-transfer`, { method: 'POST' });
}

export async function recalculateCustomerHealth(workspaceId: string, canonicalCustomerId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/health/recalculate`, {
    method: 'POST',
  });
}

export async function detectRevenueOpportunities(workspaceId: string, canonicalCustomerId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/opportunities/detect`, {
    method: 'POST',
  });
}

export async function generateRecommendations(workspaceId: string, canonicalCustomerId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/recommendations/generate`, {
    method: 'POST',
  });
}

export async function dismissRecommendation(workspaceId: string, canonicalCustomerId: string, recommendationId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/recommendations/${recommendationId}/dismiss`, {
    method: 'POST',
  });
}

export type AnalystSource =
  | { ref: string; kind: 'knowledge_entry'; entryId: string; title: string }
  | { ref: string; kind: 'document'; documentId: string; title: string; chunk: number }
  | { ref: string; kind: 'workspace_analytics'; title: string };

export async function askMerchantBusinessAnalyst(
  workspaceId: string,
  question: string,
  customerId?: string,
): Promise<{ answer: string; sources?: AnalystSource[] }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/merchant-business-analyst/ask`, {
    method: 'POST',
    body: JSON.stringify({ question, customerId }),
  });
}

export async function createKnowledgeEntry(workspaceId: string, type: 'knowledge' | 'policy', title: string, content: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge`, {
    method: 'POST',
    body: JSON.stringify({ type, title, content }),
  });
}

export type KnowledgeDocument = {
  id: string;
  title: string;
  fileName: string;
  fileType: 'pdf' | 'docx' | 'txt' | 'md';
  sizeBytes: number;
  status: 'processing' | 'ready' | 'failed';
  failureReason: string | null;
  characterCount: number | null;
  chunkCount: number | null;
  createdAt: string;
  updatedAt: string;
};

/** Returns the API's refusal reason (400/409) instead of throwing: server actions hide thrown messages in production. */
export async function uploadKnowledgeDocument(
  workspaceId: string,
  formData: FormData,
): Promise<{ ok: true; document: KnowledgeDocument } | { ok: false; message: string }> {
  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) return { ok: false, message: 'Choose a file to upload.' };
  const body = new FormData();
  body.append('file', file, file.name);
  try {
    const document = await apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge-documents`, { method: 'POST', body });
    return { ok: true, document };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function deleteKnowledgeDocument(workspaceId: string, documentId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge-documents/${documentId}`, { method: 'DELETE' });
}

export async function updateKnowledgeEntry(workspaceId: string, entryId: string, input: { title?: string; content?: string }) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge/${entryId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function createAutomation(
  workspaceId: string,
  name: string,
  triggerType?: 'revenue_opportunity.created' | 'customer_health.recalculated' | 'checkout.abandoned',
  conditions?: { priorityIn?: string[]; typeIn?: string[] },
  actionType?: 'generate_recommendations' | 'internal_notification.create',
) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/automations`, {
    method: 'POST',
    body: JSON.stringify({ name, triggerType, actionType, conditions }),
  });
}

/** Returns the API's refusal reason (e.g. a 409) instead of throwing: server actions hide thrown messages in production. */
export async function retryAutomationRun(
  workspaceId: string,
  automationId: string,
  runId: string,
): Promise<{ ok: true; status: 'succeeded' | 'failed'; reason: string | null } | { ok: false; message: string }> {
  try {
    const run = await apiFetch(`/api/v1/workspaces/${workspaceId}/automations/${automationId}/runs/${runId}/retry`, { method: 'POST' });
    return { ok: true, status: run.status, reason: run.reason };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function setAutomationEnabled(workspaceId: string, automationId: string, enabled: boolean) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/automations/${automationId}`, {
    method: 'PATCH',
    body: JSON.stringify({ enabled }),
  });
}

export async function connectIntegration(workspaceId: string, provider: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations`, {
    method: 'POST',
    body: JSON.stringify({ provider }),
  });
}

export async function connectIntegrationCredentials(workspaceId: string, provider: string, credentials: Record<string, string>) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/${provider}/credentials`, {
    method: 'POST',
    body: JSON.stringify({ credentials }),
  });
}

/**
 * Orchestrates the two-step backend connect flow (POST /integrations then
 * POST /integrations/:provider/credentials — see integration.service.ts)
 * as one action so the connect form only needs one call. A 409 from the
 * first step just means this provider already has a row (e.g. reconnecting
 * after disconnect) — harmless, continue to verify/store the credentials.
 */
export async function connectProviderWithCredentials(workspaceId: string, provider: string, credentials: Record<string, string>) {
  try {
    await connectIntegration(workspaceId, provider);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 409)) {
      throw error;
    }
  }
  await connectIntegrationCredentials(workspaceId, provider, credentials);
}

export type ShopifyPixelState = {
  enabled: boolean;
  mode: 'legacy' | 'pixel';
  status: 'none' | 'active' | 'failed';
  failureReason: 'missing_scope' | 'not_deployed' | 'shopify_error' | null;
  shopConnected: boolean;
  shopDomain: string | null;
  privacySettingsUrl: string | null;
  customerEventsUrl: string | null;
  legacySnippet: { writeKeyConfigured: boolean; lastEventAt: string | null };
};

/**
 * A 409 "another pixel operation" means a previous turn-on/turn-off is still finishing. Server-action errors are masked
 * before they reach the browser, so it is returned as a value the card can explain instead of thrown.
 */
export async function activateShopifyPixel(workspaceId: string): Promise<ShopifyPixelState | { busy: true }> {
  try {
    return await apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/pixel/activate`, { method: 'POST' });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && /another pixel operation/i.test(error.message)) return { busy: true };
    throw error;
  }
}

export async function deactivateShopifyPixel(workspaceId: string): Promise<ShopifyPixelState> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/pixel/deactivate`, { method: 'POST' });
}

export async function generateWebsiteTrackingWriteKey(workspaceId: string): Promise<{ writeKey: string }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/write-key`, { method: 'POST' });
}

/** Mints (and so rotates) the FlexyPe webhook secret; owner/admin only on the backend. */
export async function generateFlexyPeWebhookSecret(workspaceId: string): Promise<{ webhookSecret: string }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/flexype/webhook-setup/secret`, { method: 'POST' });
}

/** Mints (and so rotates) the WooCommerce webhook signing secret; owner/admin only on the backend. */
export async function generateWooCommerceWebhookSecret(workspaceId: string): Promise<{ webhookSecret: string }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/woocommerce/webhook-setup/secret`, { method: 'POST' });
}

export async function generateWebsiteTrackingIdentitySecret(workspaceId: string): Promise<{ identitySecret: string }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/identity-secret`, { method: 'POST' });
}

export async function setWebsiteTrackingAllowedOrigins(workspaceId: string, origins: string[]): Promise<{ allowedOrigins: string[] }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/website-tracking/allowed-origins`, {
    method: 'PUT',
    body: JSON.stringify({ origins }),
  });
}

export async function startIntegrationImport(workspaceId: string, provider: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/${provider}/import`, { method: 'POST' });
}

export async function disconnectIntegration(workspaceId: string, provider: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/integrations/${provider}`, { method: 'DELETE' });
}

export async function approveAiActionRequest(workspaceId: string, requestId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/ai-actions/${requestId}/approve`, { method: 'POST' });
}

export async function denyAiActionRequest(workspaceId: string, requestId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/ai-actions/${requestId}/deny`, { method: 'POST' });
}

export async function createCustomerMemory(workspaceId: string, canonicalCustomerId: string, content: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/memory`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

export async function updateCustomerMemory(workspaceId: string, canonicalCustomerId: string, memoryEntryId: string, content: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/memory/${memoryEntryId}`, {
    method: 'PATCH',
    body: JSON.stringify({ content }),
  });
}

export async function archiveCustomerMemory(workspaceId: string, canonicalCustomerId: string, memoryEntryId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/memory/${memoryEntryId}/archive`, {
    method: 'POST',
  });
}

export async function createCustomerPreference(workspaceId: string, canonicalCustomerId: string, input: { category: string; content: string }) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/preferences`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateCustomerPreference(workspaceId: string, canonicalCustomerId: string, preferenceId: string, input: { category: string; content: string }) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/preferences/${preferenceId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function archiveCustomerPreference(workspaceId: string, canonicalCustomerId: string, preferenceId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/preferences/${preferenceId}/archive`, {
    method: 'POST',
  });
}

export async function generateCustomerSummary(workspaceId: string, canonicalCustomerId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/summary`, {
    method: 'POST',
  });
}

/**
 * Person-level customer erasure (owner-only backend endpoint, Stage 10). Returns a result instead of throwing so the
 * caller can show a status-specific message (Next.js masks thrown server-action errors in production). Never returns
 * or logs any of the erased customer's data.
 */
export async function eraseCustomer(
  workspaceId: string,
  canonicalCustomerId: string,
  confirmation: string,
): Promise<{ ok: true } | { ok: false; status: number }> {
  try {
    await apiFetch(`/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}/erasure`, {
      method: 'POST',
      body: JSON.stringify({ confirmation }),
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, status: error.status };
    throw error;
  }
}

type AiProviderResult = { ok: true; status: import('@/lib/ai-provider').AiProviderStatus } | { ok: false; message: string };

/** BYOK key management. The key goes straight to the API and is never returned or kept by the frontend. */
async function aiProviderCall(workspaceId: string, method: 'PUT' | 'PATCH', body: object): Promise<AiProviderResult> {
  try {
    const status = await apiFetch(`/api/v1/workspaces/${workspaceId}/ai-provider`, { method, body: JSON.stringify(body) });
    return { ok: true, status };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function saveAiProviderKey(workspaceId: string, apiKey: string, model: string): Promise<AiProviderResult> {
  return aiProviderCall(workspaceId, 'PUT', { apiKey, model });
}

export async function setAiProviderModel(workspaceId: string, model: string): Promise<AiProviderResult> {
  return aiProviderCall(workspaceId, 'PATCH', { model });
}

export async function testAiProviderKey(workspaceId: string, apiKey: string, model: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await apiFetch(`/api/v1/workspaces/${workspaceId}/ai-provider/validate`, { method: 'POST', body: JSON.stringify({ apiKey, model }) });
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function removeAiProviderKey(workspaceId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/ai-provider`, { method: 'DELETE' });
}

export async function startCheckout(workspaceId: string, tier: string, interval: string): Promise<{ checkoutUrl: string }> {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/billing/checkout`, {
    method: 'POST',
    body: JSON.stringify({ tier, interval }),
  });
}

export async function cancelSubscription(workspaceId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/billing/cancel`, { method: 'POST' });
}

export async function refreshBilling(workspaceId: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/billing/sync`, { method: 'POST' });
}

export async function redeemBillingCode(workspaceId: string, code: string) {
  return apiFetch(`/api/v1/workspaces/${workspaceId}/billing/redeem`, { method: 'POST', body: JSON.stringify({ code }) });
}
