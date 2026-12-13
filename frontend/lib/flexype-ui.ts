/**
 * FlexyPe connect/setup controls. Off until FlexyPe passes real-provider acceptance.
 * Server-side only; set BRAYN_FLEXYPE_UI=true to turn it on.
 */
export function flexypeUiEnabled(): boolean {
  return process.env.BRAYN_FLEXYPE_UI === 'true';
}
