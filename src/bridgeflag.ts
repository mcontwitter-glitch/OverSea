// Feature flag for the Bridge UI. Enabled when /bridge.json lists real (non-fork) deployments (mainnet factories count,
// so collection owners can list before the first collection is live),
// or on a local/tunnel preview host. Kept tiny so the main bundle never pulls in the bridge code.
let p: Promise<boolean> | null = null;
let cfgJ: Promise<any> | null = null;
export const cfgJson = () => (cfgJ ??= fetch('/bridge.json', { cache: 'no-cache' })
  .then(r => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null)).catch(() => null));
/** Collections whose bridge is switched off in /bridge.json (`bridgeDisabled: [slug]`); reversible by editing that list. */
export function bridgeOffFor(slug: string): Promise<boolean> {
  return cfgJson().then((c: any) => !!slug && Array.isArray(c?.bridgeDisabled) && c.bridgeDisabled.includes(slug));
}
const previewHost = () => /^(localhost|127\.0\.0\.1)$|\.trycloudflare\.com$/.test(location.hostname);
export function bridgeEnabled(): Promise<boolean> {
  return (p ??= cfgJson()
    .then((c: any) => !!c && Array.isArray(c.collections) && (c.collections.length > 0 || (c.network === 'mainnet' && Object.values(c.chains || {}).some((x: any) => x.factory))) && (c.mode !== 'fork' || previewHost()))
    .catch(() => false));
}
/** Reveal any [data-bridge-flag] elements once the flag resolves true. */
export function applyBridgeFlag(root: ParentNode = document) {
  bridgeEnabled().then(on => { if (on) root.querySelectorAll<HTMLElement>('[data-bridge-flag]').forEach(e => { e.hidden = false; }); });
}

/** Per-chain pause map from /bridge.json `pausedChains`. Re-enable a chain by deleting its key. */
export function pausedChains(cfg: any): Record<string, string> {
  const m = cfg?.pausedChains;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    if (k && typeof v === 'string' && v) out[k] = v;
  }
  return out;
}
/** Pause label for `chain`, or '' if that chain is live. */
export function chainPaused(chain: string, cfg: any): string {
  return pausedChains(cfg)[chain] || '';
}
