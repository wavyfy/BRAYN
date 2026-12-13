/**
 * The BYOK interface (dashboard setup card, Settings → AI provider, AI-unavailable notices) needs the workspace
 * AI-credential API, which exists only in the unmerged BYOK backend. Until that backend is merged and accepted this
 * stays off: with the flag unset the pages behave exactly as before BYOK (no setup card, no settings section, and
 * Ask BRAYN / customer AI are not gated on a workspace key). Server-side only; set BRAYN_BYOK_UI=true to turn it on.
 */
export function byokUiEnabled(): boolean {
  return process.env.BRAYN_BYOK_UI === 'true';
}
