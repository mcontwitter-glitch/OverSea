import CFG from '../config/collections.json';
import { checkApi, onWallet, wallet, apiReady, openConnect } from './wallet';
import { navHtml, bindNav, esc, soon, media } from './shell';
import { api, signIn, getSession } from './auth';
import { feesHtml, loadFees, claim } from './fees';
import { apiFeatures } from './wallet';
import { localDrops, saveLocal, isLocalHost } from './launchdata';
import LPC from '../config/launchpad.json';
import { LP_LIVE } from './lpchain';
import { loadFlush, flushHtml, doFlush } from './flushadmin';
import { loadFeeAdmin, feeAdminHtml, doFeeSet, feeOwner } from './feeadmin';
import { loadBridgeAdmin, bridgeAdminHtml, bridgeAdminAct } from './bridgeadmin';
import { loadVaultFund, vaultFundHtml, doVaultFund, bindVaultFundInputs } from './rsvfund';
// Mainnet deploy approvals: the factory approver wallet signs EIP-712 approvals here (signature only, never a transaction).
const APPROVER = String((LPC as any).approver || '').toLowerCase();
let appr: any[] | null = null; let apprLog = '';
const isApprover = () => !!wallet.address && wallet.address.toLowerCase() === APPROVER;
let aa: any = null; let aaMsg = '';
function apprHtml() {
  const s = getSession(); if (!s?.isAdmin || !aa) return '';
  const on = (v: string) => v !== 'off';
  const bl: string[] = aa.blocklist || [];
  return `<div class="fcard admin"><div class="gh">Auto-approve</div>
    <p class="mut small">When on, new launchpad drops and marketplace submissions that pass the automatic checks go live without review. Anything flagged still lands in the review queue above. Limit: ${esc(aa.dailyCap ?? 3)} automatic approvals per wallet per day.</p>
    ${aaMsg ? `<p class="ok small">${esc(aaMsg)}</p>` : ''}
    <div class="frow"><span>Launchpad drops: <b>${on(aa.launchpad) ? 'auto-approve ON' : 'manual review'}</b></span><button class="bbtn sm ${on(aa.launchpad) ? 'ghost' : ''}" data-aa="launchpad" data-v="${on(aa.launchpad) ? 'off' : 'on'}">${on(aa.launchpad) ? 'Turn off' : 'Turn on'}</button></div>
    <div class="frow"><span>Marketplace submissions: <b>${on(aa.submissions) ? 'auto-approve ON' : 'manual review'}</b></span><button class="bbtn sm ${on(aa.submissions) ? 'ghost' : ''}" data-aa="submissions" data-v="${on(aa.submissions) ? 'off' : 'on'}">${on(aa.submissions) ? 'Turn off' : 'Turn on'}</button></div>
    <div class="gh pad">Blocked wallets</div>
    ${bl.length ? bl.map(w => `<div class="frow"><span class="mono small">${esc(w)}</span><button class="obtn sm" data-aaunblock="${esc(w)}">Unblock</button></div>`).join('') : '<p class="mut small">None.</p>'}
    <div class="two"><label>Wallet<input data-pk="aawallet" placeholder="0x… or Solana wallet"></label><button class="bbtn sm ghost" data-act="aa-block" style="align-self:end">Block</button></div>
    <div class="gh pad">Delist a collection or drop</div>
    <p class="mut small">Hides it from MultiSea (launchpad drops and plain marketplace collections). Nothing changes on-chain.</p>
    <div class="two"><label>Slug<input data-pk="aadelslug" placeholder="collection-slug"></label><button class="bbtn sm ghost" data-act="aa-delist" style="align-self:end">Delist</button></div>
  </div>`;
}
async function loadAA() { const s = getSession(); if (!s?.isAdmin) { aa = null; return; } try { aa = await api('/admin/autoapprove', { auth: true }); } catch { aa = null; } render(); }
async function loadAppr() { if (!LP_LIVE || !apiFeatures.includes('launchpad')) return; const s = getSession(); if (!s || !(s.isAdmin || isApprover())) return;
  try { appr = (await api('/admin/launchpad/approvals', { auth: true })).drops; } catch (e: any) { appr = null; err = e.message; } render(); }
const app = document.getElementById('app')!; document.title = 'Admin · MultiSea';
const chains = CFG.chains as Record<string, { name: string; explorer: string }>;
let pending: any[] | null = null; let err = ''; let drops: any[] | null = null;
let partners: any = null, partnerSecret = '', partnerMsg = '';
// Launchpad drop submissions share this review queue. Worker drops: wei prices + allowlistCounts; local preview drops (localhost only,
// saved by /launchpad/create while the Worker endpoints are undeployed): native prices + allowlist arrays.
const wei = (v: any) => (typeof v === 'string' && /^\d+$/.test(v) ? +v / 1e18 : +v);
function dropCard(d: any, local: boolean) {
  const ch = (d.chains || []).map((c: any) => typeof c === 'string' ? { chain: c } : c);
  const ph = (d.phases || []).map((p: any, i: number) => `<div>${i + 1}. <b>${esc(p.name)}</b> · ${esc(p.kind)} · ${wei(p.price) || 'no price'} · ${p.maxPerWallet ? 'max ' + p.maxPerWallet : 'no limit'} · ${new Date(p.start * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC${p.kind === 'allowlist' ? ` · ${(d.allowlistCounts?.[i] ?? p.allowCount ?? p.allowlist?.length ?? 0)} wallets` : ''}</div>`).join('');
  return `<div class="qcard lqcard"><div class="qh">${d.img ? `<img src="${esc(d.img)}" alt="">` : d.logo ? `<img src="${esc(media(d.logo))}" alt="">` : ''}<div><b>${esc(d.name)}</b> <span class="ldtag drop">🚀 Drop</span>${d.mode === 'multichain' ? ' <span class="ldtag mc">Multichain</span>' : ''}${local ? ' <span class="ldtag demo">Local preview</span>' : ''} <span class="mut">/launchpad/${esc(d.slug)}</span><div class="mut small">by ${esc(d.submitter || d.creator || 'no wallet connected (preview)')} · ${esc(d.submittedAt)}</div>${d.flagReason ? `<div class="err small">Flagged: ${esc(d.flagReason)}</div>` : ''}</div></div>
    ${d.description ? `<p>${esc(d.description)}</p>` : ''}
    <div class="kv small"><span>Drop type</span><b>${d.mode === 'multichain' ? 'Multichain (escrow): shared supply via the Base hub, escrow copies minted on every chain' : 'Single chain per contract'}</b><span>Chains${d.mode === 'multichain' ? '' : ' / supply'}</span><b>${ch.map((c: any) => `<img class="cl" src="/logos/${c.chain}.svg" alt=""> ${esc(chains[c.chain]?.name || c.chain)}${c.supply && d.mode !== 'multichain' ? ' ' + c.supply.toLocaleString() : ''}`).join(' · ')}</b><span>Total supply</span><b>${(+d.maxSupply).toLocaleString()} (reserve ${d.creatorReserve || 0})</b><span>Royalty</span><b>${(d.royaltyBps || 0) / 100}%</b><span>Reveal</span><b>${esc(d.reveal)}</b><span>Metadata</span><b class="mono">${esc(d.baseURI || d.preRevealURI || '-')}</b><span>Payout</span><b class="mono">${esc(d.payout || 'creator wallet')}</b></div>
    <div class="small ldrev">${ph}</div>
    <div class="qa"><button class="bbtn sm" data-dapprove="${esc(d.slug)}" data-local="${local ? 1 : ''}">Approve drop</button><button class="bbtn sm ghost" data-dreject="${esc(d.slug)}" data-local="${local ? 1 : ''}">Reject</button></div></div>`;
}
function dropsHtml(admin: boolean) {
  const loc = isLocalHost() ? localDrops().filter(d => d.status === 'pending') : [];
  if (!admin && !loc.length) return '';
  const remote = admin ? drops || [] : [];
  return `<div class="gh pad">Launchpad drops</div>${loc.length ? '<p class="mut small">Local preview submissions (this browser, localhost only; not from the Worker).</p>' : ''}
   ${remote.map(d => dropCard(d, false)).join('')}${loc.map(d => dropCard(d, true)).join('')}${!remote.length && !loc.length ? '<p class="mut">No pending drops.</p>' : ''}`;
}

function partnersHtml() {
  if (!partners) return '<div class="fcard admin"><div class="gh">Partner launch API</div><p class="mut small">Loading…</p></div>';
  const list = partners.partners || [];
  const secretBox = partnerSecret ? `<div class="fcard"><p class="ok">Copy this API key now. MultiSea cannot show it again.</p><div class="reflink"><input readonly value="${esc(partnerSecret)}"><button class="bbtn sm" data-act="copykey">Copy</button></div></div>` : '';
  return `<div class="fcard admin"><div class="gh">Partner launch API</div>
    <p class="mut small">You issue every key. Partners get no admin or operator role. Creators sign and pay list, prepay, and createDrop themselves. Auto-approve signatures: ${partners.autoSign ? '<b class="ok">worker is configured to sign</b>' : '<b>not configured</b> — set the <span class="mono">LAUNCHPAD_APPROVER_KEY</span> worker secret (the factory approver key) so partner drops can be deployed. Do not paste it here.'}</p>
    ${partnerMsg ? `<p class="ok small">${esc(partnerMsg)}</p>` : ''}
    ${secretBox}
    <div class="gh pad">Issue a key</div>
    <div class="two"><label>Name<input data-pk="name" placeholder="Partner name"></label><label>Contact<input data-pk="contact" placeholder="email or URL"></label></div>
    <label>Referral wallet (earnings go here)<input data-pk="wallet" placeholder="0x…"></label>
    <label>Allowed origins (one https:// URL per line)<textarea data-pk="origins" rows="3" placeholder="https://partner.example"></textarea></label>
    <label>Moderation webhook (optional)<input data-pk="webhook" placeholder="https://"></label>
    <button class="bbtn sm" data-act="issue-partner">Issue key</button>
    <div class="gh pad">Keys</div>
    ${list.length ? list.map((x: any) => `<div class="frow"><span><b>${esc(x.name)}</b> <span class="mono">${esc(x.id)}</span> · ${esc(x.status)}${x.wallet ? ' · ' + esc(x.wallet.slice(0, 6) + '…' + x.wallet.slice(-4)) : ''}<em>${(x.origins || []).map((o: string) => esc(o)).join(', ') || 'no origins'}</em></span>${x.status === 'active' ? `<span><button class="obtn sm" data-rotate="${esc(x.id)}">Rotate</button> <button class="bbtn sm ghost" data-revoke="${esc(x.id)}">Revoke</button></span>` : ''}</div>`).join('') : '<p class="mut small">No partners yet.</p>'}
    <div class="gh pad">Delist a drop or collection</div>
    <div class="two"><label>Slug<input data-pk="delslug" placeholder="collection-slug"></label><button class="bbtn sm ghost" data-act="delist-partner" style="align-self:end">Delist</button></div>
    <div class="gh pad">Moderation inbox</div>
    ${(partners.inbox || []).length ? partners.inbox.slice(0, 15).map((e: any) => `<div class="frow"><span><b>${esc(e.slug)}</b> · ${esc(e.partner || e.partnerId)} · ${esc(e.creator)}<em>${esc(e.at || '')} · ${esc(e.uris?.baseURI || '')}</em></span></div>`).join('') : '<p class="mut small">No partner submissions yet.</p>'}
  </div>`;
}
async function loadPartners() {
  const s = getSession(); if (!s?.isAdmin) return;
  try {
    const list = await api('/admin/partners', { auth: true });
    const inbox = await api('/admin/partners/inbox', { auth: true }).catch(() => ({ inbox: [] }));
    partners = { ...list, inbox: inbox.inbox || [] };
  } catch (e: any) { err = e.message; partners = { partners: [], inbox: [], autoSign: false }; }
  render();
}
function render() {
  const s = getSession();
  app.innerHTML = `${navHtml('admin')}<section class="page"><h2>${(getSession()?.isFee || isApprover() || feeOwner()) && !getSession()?.isAdmin ? 'Admin' : 'Admin: review queue'}</h2>
  ${!apiReady ? soon('Admin review') : !wallet.address ? '<p>Connect the admin wallet.</p><button class="bbtn sm" data-act="connect">Connect wallet</button>' : !s ? '<p>Sign in to see the review queue and admin tools.</p><button class="bbtn sm" data-act="signin">Sign in</button>' : !s.isAdmin && !s.isFee && !isApprover() && !feeOwner() ? '<p class="err">This wallet is not an admin.</p>' : ''}
  ${err ? `<p class="err">${esc(err)}</p>` : ''}
  ${wallet.address && wallet.address.toLowerCase() === '0xb19f00e095b1387061d73751c772bba848d196b1' ? '<p class="mut small"><a href="/deploy-offers">Deploy collection offers ↗</a> · <a href="/deploy-island-wallets">Deploy Island wallets ↗</a></p>' : ''}
  ${pending ? (pending.length ? pending.map(p => `<div class="qcard"><div class="qh">${p.logo ? `<img src="${esc(media(p.logo))}" alt="">` : ''}<div><b>${esc(p.name)}</b> <span class="mut">/c/${esc(p.slug)}</span><div class="mut small">by ${esc(p.submitter)} · ${esc(p.submittedAt)}</div>${p.flagReason ? `<div class="err small">Flagged: ${esc(p.flagReason)}</div>` : ''}</div></div>
    <p>${esc(p.description)}</p><div class="small">${p.deployments.map((d: any) => `<div><img class="cl" src="/logos/${d.chain}.svg" alt=""> ${esc(chains[d.chain]?.name)} <a href="${chains[d.chain]?.explorer}/address/${d.address}" target="_blank" rel="noopener" class="mono">${esc(d.address)}</a></div>`).join('')}</div>
    <div class="qa"><button class="bbtn sm" data-approve="${esc(p.slug)}">Approve</button><button class="bbtn sm ghost" data-reject="${esc(p.slug)}">Reject</button></div></div>`).join('') : '<p class="mut">No pending submissions.</p>') : ''}
  ${dropsHtml(!!s?.isAdmin)}
  ${s?.isAdmin ? partnersHtml() : ''}
  ${apprHtml()}
  ${s?.isAdmin ? flushHtml() : ''}
  ${s && s.isAdmin ? bridgeAdminHtml() : ''}
  ${feeAdminHtml(!!s?.isAdmin)}
  ${s && (s.isAdmin || s.isFee) ? vaultFundHtml() : ''}
  ${s && (s.isAdmin || s.isFee) ? feesHtml() : ''}
  </section>`;
}
async function load() { err = ''; const s = getSession(); loadFees(render); if (s && (s.isAdmin || s.isFee)) loadVaultFund(render); if (s && s.isAdmin) loadBridgeAdmin(render); if (s?.isAdmin) loadAA(); if (!s?.isAdmin) { render(); return; } loadFlush(render).catch(() => {}); loadPartners(); try { pending = (await api('/admin/pending', { auth: true })).pending; if (apiFeatures.includes('launchpad')) drops = (await api('/admin/launchpad/pending', { auth: true })).pending; } catch (e: any) { err = e.message; } render(); }
app.addEventListener('click', async e => {
  const t = e.target as HTMLElement;
  if (t.dataset.act === 'connect') openConnect();

  if (t.dataset.act === 'copykey') { const i = app.querySelector('.reflink input') as HTMLInputElement; if (i) { navigator.clipboard?.writeText(i.value).catch(() => { i.select(); document.execCommand('copy'); }); partnerMsg = 'Copied.'; render(); } return; }
  if (t.dataset.act === 'issue-partner') {
    const val = (k: string) => (app.querySelector(`[data-pk=${k}]`) as HTMLInputElement | HTMLTextAreaElement)?.value?.trim() || '';
    const origins = val('origins').split(/\n+/).map(s => s.trim()).filter(Boolean);
    try {
      const r: any = await api('/admin/partners', { auth: true, body: { name: val('name'), contact: val('contact'), wallet: val('wallet'), origins, webhookUrl: val('webhook') } });
      partnerSecret = r.secret || ''; partnerMsg = r.note || 'Key issued.'; await loadPartners();
    } catch (e: any) { err = e.message; render(); } return;
  }
  if (t.dataset.revoke) { if (!confirm('Revoke this partner key? New creates and signatures will stop immediately.')) return;
    try { await api(`/admin/partners/${t.dataset.revoke}/revoke`, { auth: true, body: {} }); partnerSecret = ''; partnerMsg = 'Key revoked.'; await loadPartners(); } catch (e: any) { err = e.message; render(); } return; }
  if (t.dataset.rotate) { if (!confirm('Rotate this key? The old secret stops working immediately.')) return;
    try { const r: any = await api(`/admin/partners/${t.dataset.rotate}/rotate`, { auth: true, body: {} }); partnerSecret = r.secret || ''; partnerMsg = r.note || 'Key rotated.'; await loadPartners(); } catch (e: any) { err = e.message; render(); } return; }
  if (t.dataset.act === 'delist-partner') {
    const slug = (app.querySelector('[data-pk=delslug]') as HTMLInputElement)?.value?.trim();
    if (!slug) return;
    try { await api(`/admin/partners/delist/${slug}`, { auth: true, body: {} }); partnerMsg = 'Delisted /' + slug; await loadPartners(); } catch (e: any) { err = e.message; render(); } return; }
  if (t.dataset.aa) { try { aa = await api('/admin/autoapprove', { auth: true, body: { [t.dataset.aa]: t.dataset.v } }); aaMsg = 'Saved.'; } catch (e: any) { err = e.message; } render(); return; }
  if (t.dataset.aaunblock || t.dataset.act === 'aa-block') { const a = t.dataset.aaunblock || (app.querySelector('[data-pk=aawallet]') as HTMLInputElement)?.value?.trim(); if (!a) return;
    try { aa = await api('/admin/autoapprove/blocklist', { auth: true, body: { address: a, remove: !!t.dataset.aaunblock } }); aaMsg = 'Saved.'; } catch (e: any) { err = e.message; } render(); return; }
  if (t.dataset.act === 'aa-delist') { const slug = (app.querySelector('[data-pk=aadelslug]') as HTMLInputElement)?.value?.trim(); if (!slug) return; if (!confirm('Delist /' + slug + ' from MultiSea?')) return;
    try { await api(`/admin/partners/delist/${slug}`, { auth: true, body: {} }); aaMsg = 'Delisted /' + slug; } catch (e: any) { err = e.message; } render(); return; }
  if (t.dataset.lsign) { const slug = t.dataset.lsign; apprLog = ''; try { const { signApprovals } = await import('./lpchain'); await signApprovals(slug, l => { apprLog += l + '\n'; render(); }); await loadAppr(); } catch (e: any) { apprLog += 'Error: ' + (e?.shortMessage || e?.message || e) + '\n'; render(); } return; }
  if (t.dataset.flush) { if (getSession()?.isAdmin) doFlush(+t.dataset.flush); return; }
  if (t.dataset.claim) { claim(+t.dataset.claim, render); return; }
  if (t.dataset.feeset) { doFeeSet(t.dataset.feeset, render); return; }
  if (t.dataset.bscan) { bridgeAdminAct('scan', '', render); return; }
  if (t.dataset.bretry) { bridgeAdminAct('retry', t.dataset.bretry, render); return; }
  if (t.dataset.vfund) { doVaultFund(t.dataset.vfund, render); return; }
  if (t.dataset.act === 'signin') { try { await signIn('Sign in to MultiSea admin'); await load(); await loadAppr(); } catch (e: any) { err = e.message; render(); } }
  if (t.dataset.dapprove || t.dataset.dreject) { const ap = !!t.dataset.dapprove; const slug = (t.dataset.dapprove || t.dataset.dreject)!;
    const reason = ap ? '' : prompt('Reason for rejection (optional)') || '';
    if (t.dataset.local) { saveLocal(localDrops().map(d => d.slug === slug ? { ...d, status: ap ? 'approved' : 'rejected' } : d)); render(); return; }
    try { await api(`/admin/launchpad/${ap ? 'approve' : 'reject'}/${slug}`, { auth: true, body: { reason } }); await load(); } catch (e: any) { err = e.message; render(); } return; }
  if (t.dataset.approve || t.dataset.reject) { const ap = !!t.dataset.approve; const slug = t.dataset.approve || t.dataset.reject;
    const reason = ap ? '' : prompt('Reason for rejection (optional)') || '';
    try { await api(`/admin/${ap ? 'approve' : 'reject'}/${slug}`, { auth: true, body: { reason } }); await load(); } catch (e: any) { err = e.message; render(); } }
});
bindVaultFundInputs(app); bindNav(); render(); loadFeeAdmin(render); // fee card: public reads, shown to admins and factory owners (re-rendered on wallet change)
 const ok = () => { const s = getSession(); return !!(s?.isAdmin || s?.isFee || (s && isApprover())); };
onWallet(() => { if (ok()) load().then(loadAppr); else render(); }); checkApi().then(() => { if (ok()) load().then(loadAppr); else render(); });
