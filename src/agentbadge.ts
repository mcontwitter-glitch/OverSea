// ERC-8004 agent badge for the item card. A bridged copy has no agent of its own: it points at the original token's agent
// (GET /agent8004/<slug>/<id>, worker/src/agent8004.js). Pure HTML builder so it can be tested without a DOM.
export type AgentInfo = {
  agent: null | { agentId: number; agentRegistry: string; agentURI?: string | null; chain: string; explorer?: string | null };
  original?: { chain: string; explorer?: string | null; locked?: boolean };
} | null;
const e = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const safeUrl = (u?: string | null) => (u && /^https:\/\//i.test(u) ? e(u) : '');

/** `chainName` is the agent's chain (e.g. Robinhood); `isMirror` is true on a bridged-copy chain; `chainOf` names a chain key. */
export function agentBadgeHtml(info: AgentInfo, isMirror: boolean, chainOf: (k: string) => string): string {
  const a = info?.agent; if (!a) return '';
  const cn = e(chainOf(a.chain));
  const label = isMirror ? `ERC-8004 agent (${cn} #${a.agentId})` : `ERC-8004 agent #${a.agentId}`;
  const href = safeUrl(a.explorer);
  const main = href ? `<a class="ulink" href="${href}" target="_blank" rel="noopener" title="${e(a.agentRegistry)}">${label}</a>` : `<span title="${e(a.agentRegistry)}">${label}</span>`;
  const orig = isMirror && safeUrl(info?.original?.explorer) ? ` · <a class="ulink" href="${safeUrl(info!.original!.explorer)}" target="_blank" rel="noopener">Original on ${cn}</a>` : '';
  const card = safeUrl(a.agentURI) ? ` · <a class="ulink" href="${safeUrl(a.agentURI)}" target="_blank" rel="noopener">Agent card</a>` : '';
  const note = isMirror && info?.original?.locked ? `<div class="mut small">This copy points at the original's agent. The original is locked in the MultiSea escrow while the copy exists.</div>` : isMirror ? `<div class="mut small">This copy points at the original's agent on ${cn}; it has no agent of its own.</div>` : '';
  return `<div class="agent8004">${main}${orig}${card}${note}</div>`;
}
