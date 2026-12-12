# Billing enforcement points

Where `EntitlementService` will be called once plans exist. **None of these calls exist yet.** Paths are under `backend/src`.

## Rules

- Check in the service method that writes, not in the controller, so every caller is covered (HTTP, OAuth callback, automation).
- Scope every count by the server-resolved `workspaceId`.
- A count check followed by an insert races. Use one transaction with a per-workspace lock, or a guarded counter update.
- Over a limit, block only the new addition. Never delete, hide or disconnect what already exists.
- Never block: webhook ingestion and replay, reconciliation, customer erasure, shop redaction, data requests, disconnect, member removal, ownership transfer, or reading existing data.

## Members (`members`)

- `domains/workspace/workspace-membership.service.ts`, `addMember`.
- Not the owner membership inserted when a workspace is created, and not role changes.
- Count: `workspace_memberships` rows for the workspace.

## Integrations (`integrations`)

- `domains/integration/integration.service.ts`, `connect` (`POST :workspaceId/integrations`).
- Same file, `connectStore` (Shopify OAuth callback, via `providers/shopify/shopify-oauth.service.ts`).
- Only a new or re-activated connection counts. Re-authorising a connected store and refreshing credentials must pass.
- Count: connected `integrations` rows for the workspace.

## Customers (`customers`)

- Only insert: `domains/identity-resolution/identity-resolution.service.ts`, `resolveOne` (`insert(canonicalCustomers)`), reached from imports, webhooks and website tracking.
- **Do not block here.** Refusing would drop merchant data. Count and report instead; what an over-limit workspace loses (for example insights for extra customers) is a founder decision.
- Count: canonical customers that are not merged away.

## AI usage (`ai_requests`)

- `domains/ai-agents/merchant-business-analyst.service.ts`, `ask`.
- `domains/customer-intelligence/customer-summary.service.ts`, `generate`.
- `domains/ai-agents/agent-shared.ts`, the other `aiGateway.generate` caller: any agent added on it needs the same check.
- One user request counts once, even when tool rounds call the gateway several times. `domains/ai/ai-gateway.service.ts` has no workspace id, so it is not the place.
- Needs a per-period counter table (not created).

## Gated features (undecided)

| Feature key | Call site |
| --- | --- |
| `ask_brayn` | `merchant-business-analyst.service.ts`, `ask` |
| `customer_summary` | `customer-summary.service.ts`, `generate` |
| `automations` | `domains/automation/automation.service.ts`, `create`; also check where runs execute, so existing automations obey the plan |
| `knowledge_uploads` | Upload backend is not on `main`; add when it merges |

BYOK (workspace AI keys) is also not on `main`; revisit AI limits when it merges.
