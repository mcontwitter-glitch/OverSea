// Embeddable mint widget at /embed/mint/<slug>. Hosted on multisea.io and framed only by
// origins registered on the launching partner's API key. Collectors mint with their own wallet.
import { checkApi, onWallet, wallet, openConnect, apiFeatures, API } from './wallet';
import { esc } from './shell';
import { api, getSession, signIn } from './auth';
import { LP_LIVE } from './lpchain';
import { activePhase, countdown, minted, dropState, type Drop } from './launchdata';
import CFG from '../config/collections.json';

const app = document.getElementById('app')!;
const path = location.pathname.replace(/\/+$/, '');
const qs = new URLSearchParams(location.search);
const slug = (path.match(/^\/embed\/mint\/([a-z0-9-]{3,40})$/) || [])[1] || ((qs.get('slug') || '').match(/^[a-z0-9-]{3,40}$/) || [])[0] || '';
const refQ = qs.get('ref') || '';
const chains = CFG.chains as Record<string, { name: string; native: string }>;
const parentOrigin = (() => {
  try { return (location.ancestorOrigins && location.ancestorOrigins[0]) || (document.referrer ? new URL(document.referrer).origin : ''); } catch { return ''; }
})();

let drop: Drop | null = null, raw: any = null, err = '', msg = '', busy = false, qty = 1, allowed = false, origins: string[] = [];

function parentAllowed() {
  if (window.parent === window) return true; // opened directly
  if (!parentOrigin) return false;
  if (parentOrigin === location.origin) return true;
  return origins.includes(parentOrigin.replace(/\/+$/, ''));
}

async function load() {
  err = '';
  try {
    const w = await fetch(API + '/partner/v1/widget/' + slug).then(r => r.json());
    if (w.error) throw new Error(w.error);
    origins = w.embedOrigins || [];
    allowed = parentAllowed();
    const j = await fetch(API + '/launchpad/drops/' + slug).then(r => r.json());
    if (!j?.drop) throw new Error('Drop not found');
    raw = j.drop;
    drop = {
      remote: true, slug: raw.slug, name: raw.name, symbol: raw.symbol, description: raw.description || '', status: raw.status,
      deployed: !!raw.deployed, mode: 'single', maxSupply: raw.maxSupply, royaltyBps: raw.royaltyBps, reveal: raw.reveal,
      addresses: Object.fromEntries((raw.deployments || []).map((x: any) => [x.chain, x.address])),
      chains: (raw.chains || []).map((c: string) => ({ chain: c, supply: raw.allocations?.[c] ?? raw.maxSupply, minted: 0 })),
      phases: (raw.phases || []).map((p: any) => ({ ...p, price: Number(BigInt(p.price)) / 1e18 })),
      img: raw.logo ? API + raw.logo : '/brand/icon-128.webp', art: [], creator: raw.creator || '',
    } as Drop;
  } catch (e: any) { err = e.message || 'Could not load this drop.'; drop = null; }
  render();
}

async function maybeBind() {
  if (!wallet.address) return;
  const stored = localStorage.getItem('multisea-ref');
  let code = refQ;
  try { if (stored) code = JSON.parse(stored).code || code; } catch {}
  if (!code) return;
  if (localStorage.getItem('multisea-ref:done:' + wallet.address.toLowerCase())) return;
  try {
    if (!getSession()) await signIn('Sign in to MultiSea');
    const r: any = await api('/ref/bind', { auth: true, body: { code } });
    localStorage.setItem('multisea-ref:done:' + wallet.address.toLowerCase(), '1');
    if (r?.bound) msg = 'Referral linked.';
  } catch { /* first-touch already set, or user skipped sign-in; never rebind */ }
}

async function doMint() {
  if (!drop || !raw) return;
  const k = drop.chains[0].chain;
  const addr = (drop as any).addresses?.[k];
  if (!addr || !LP_LIVE) { err = 'This drop is not deployed yet.'; render(); return; }
  if (!wallet.address) { openConnect(); return; }
  const ai = activePhase(drop);
  const ph = raw.phases[ai];
  const unit = BigInt(ph.price);
  busy = true; err = ''; msg = 'Confirm in your wallet…'; render();
  try {
    let proof: `0x${string}`[] = [];
    if (ph.kind === 'allowlist') {
      const r = await fetch(`${API}/launchpad/proof/${drop.slug}/${ai}/${wallet.address.toLowerCase()}`).then(x => x.json());
      if (!r.eligible) throw new Error('This wallet is not on the allowlist.');
      proof = r.proof;
    }
    const m = await import('./lpchain');
    const res = await m.mint(false, k, addr, ai, qty, proof, unit, h => { msg = 'Mint sent…'; render(); });
    msg = 'Minted. Thank you!';
    fetch(API + '/launchpad/report-mint/' + drop.slug, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chain: k, tx: res.hash }) }).catch(() => {});
  } catch (e: any) { err = e?.shortMessage || e?.message || String(e); }
  busy = false; render();
}

function render() {
  document.title = (drop?.name ? drop.name + ' · Mint' : 'Mint') + ' · MultiSea';
  document.body.classList.add('embedbody');
  if (!apiFeatures.includes('launchpad') && apiFeatures.length) {
    app.innerHTML = `<div class="embedcard"><p class="err">Launchpad is not available.</p></div>`; return;
  }
  if (!allowed && drop) {
    app.innerHTML = `<div class="embedcard"><a class="embedbrand" href="https://multisea.io" target="_blank" rel="noopener">MultiSea</a><p class="err">This mint embed is not enabled for this site.</p><p class="mut small">Open the official page: <a href="https://multisea.io/launchpad/${esc(slug)}" target="_blank" rel="noopener">multisea.io/launchpad/${esc(slug)}</a></p></div>`;
    return;
  }
  if (err && !drop) { app.innerHTML = `<div class="embedcard"><a class="embedbrand" href="https://multisea.io" target="_blank" rel="noopener">MultiSea</a><p class="err">${esc(err)}</p></div>`; return; }
  if (!drop) { app.innerHTML = `<div class="embedcard"><div class="spin"></div> Loading…</div>`; return; }
  const k = drop.chains[0].chain;
  const ph = drop.phases[activePhase(drop)] || drop.phases[0];
  const st = dropState(drop);
  const deployed = !!(drop as any).addresses?.[k];
  app.innerHTML = `<div class="embedcard">
    <a class="embedbrand" href="https://multisea.io/launchpad/${esc(drop.slug)}" target="_blank" rel="noopener">MultiSea</a>
    ${drop.img ? `<img class="embedart" src="${esc(drop.img)}" alt="">` : ''}
    <h1>${esc(drop.name)}</h1>
    <p class="mut small">${esc(chains[k]?.name || k)} · ${minted(drop).toLocaleString()} / ${drop.maxSupply.toLocaleString()} minted</p>
    <p class="embedprice"><b>${ph.price ? ph.price + ' ' + esc(chains[k]?.native || '') : 'Free mint'}</b> ${st === 'upcoming' && ph.start ? `<span class="mut">Starts in ${esc(countdown(ph.start).text)}</span>` : ''}</p>
    ${err ? `<p class="err">${esc(err)}</p>` : ''}
    ${msg ? `<p class="ok small">${esc(msg)}</p>` : ''}
    ${!deployed || !LP_LIVE ? '<p class="mut">Minting opens once the creator deploys the contract.</p>'
      : st !== 'live' ? `<p class="mut">This phase is not live.</p>`
      : `<label class="mut small">Quantity <input type="number" min="1" max="${ph.maxPerWallet || 20}" value="${qty}" data-qty></label>
         ${!wallet.address ? '<button class="bbtn" data-act="connect">Connect wallet</button>'
           : `<button class="bbtn" data-act="mint" ${busy ? 'disabled' : ''}>${busy ? 'Minting…' : 'Mint'}</button>`}`}
  </div>`;
}

app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.dataset.act === 'connect') openConnect();
  if (t.dataset.act === 'mint') doMint();
});
app.addEventListener('input', e => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.qty) qty = Math.max(1, Math.min(100, +t.value || 1));
});
onWallet(() => { maybeBind(); render(); });
checkApi().then(load);
