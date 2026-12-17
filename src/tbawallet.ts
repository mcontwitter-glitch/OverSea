// /w/<slug>/<id>?chain=<k>: an NFT's ERC-6551 wallet for any collection with ERC-6551 wallets on (Launchpad drops that
// chose "ERC-6551 Token-Bound Accounts" at launch, or a founder's toggle in the Founder tab). Tokenbound V3 through the
// canonical registry (salt 0): each EVM chain has its own account, bound to that chain's token contract. Balances via RPC
// multicall, NFTs via the Worker. The token's holder on a chain sends from that chain's wallet (account.execute, signed
// in their wallet); where the token sits in a MultiSea escrow (OmniDrop copies) the wallet is receive-only. Solana and
// chains without the ERC-6551 registry are listed but have no wallet. LIL FOOTS (/w/<id>) and Islands keep their pages.
import { createWalletClient, custom, encodeFunctionData, formatUnits, getAddress, isAddress, parseAbi, parseUnits, type Hex } from 'viem';
import { renderSVG } from 'uqr';
import CFG from '../config/collections.json';
import { wallet, onWallet, readClient, ensureChain, vchain, friendly, openConnect, overlay, API } from './wallet';
import { usdRates, type UsdRates } from './shell';
import { frame, chains, esc, short, logo } from './gx';
import { nftNameHtml, nftTitle } from './nftname';
import { MC3, NATIVE, chainBalances, chainUsd, fmtUsd, rateOf, footTba, footName, parseFootName, type ChainBal, type FwChain } from './footkit';
import { ISLAND_TOKENS } from './islandkit';
import { TBA, TBA_CHAINS, OWN_WALLETS, isTbaChain, tbaAddress, tbaUrl, chainIdOf, type TbaChain } from './tbakit';

type Nft = { chain: string; contract: string; id: string; name?: string | null; image?: string | null; collection?: string; standard?: string | null };
type Ch = { k: TbaChain; token: Hex; tba: Hex; regOk: boolean | null; deployed: boolean | null; ready: boolean | null; owner: string | null; escrow: boolean; bal: ChainBal | null; usd: number | null };
type Other = { k: string; why: string };
type Call = { to: Hex; value: bigint; data: Hex };
const ERC721 = parseAbi(['function ownerOf(uint256) view returns (address)', 'function safeTransferFrom(address from, address to, uint256 tokenId)']);
const ERC1155 = parseAbi(['function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)']);
const ERC20T = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const ACC = parseAbi(['function execute(address to, uint256 value, bytes data, uint8 operation) payable returns (bytes)', 'function initialize(address implementation)']);
const REG = parseAbi(['function createAccount(address implementation, bytes32 salt, uint256 chainId, address tokenContract, uint256 tokenId) returns (address)', 'function account(address implementation, bytes32 salt, uint256 chainId, address tokenContract, uint256 tokenId) view returns (address)']);
const TOKEN = parseAbi(['function token() view returns (uint256 chainId, address tokenContract, uint256 tokenId)']);
// Initialized = AccountV3 answers token() (an AccountProxy with an empty implementation slot returns no data). eth_call
// only: MultiSea's RPC proxy allows it (eth_getStorageAt is not on its read list).
const isReady = (k: TbaChain, a: Hex) => readClient(k).readContract({ address: a, abi: TOKEN, functionName: 'token' }).then(() => true, () => false);
const MC3A = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])']);
const parts = location.pathname.split('/');
const slug = parts[2] || ''; const id = +parts[3];
const page = frame('', 'NFT wallet', 'fwpage');
const fmt = (n: bigint, d = 18) => Number(formatUnits(n, d)).toLocaleString(undefined, { maximumFractionDigits: 6 });
const img = (s?: string | null) => !s ? '' : s.startsWith('ipfs://') ? 'https://ipfs.filebase.io/ipfs/' + s.slice(7) : /^(https:\/\/|\/img\/)/.test(s) ? s : s.startsWith('/media/') ? API + s : '';
const pad = (v: bigint, pct = 20n) => v + (v * pct) / 100n;
const SEND_IC = '<svg class="fi" viewBox="0 0 24 24"><path d="M7 17 17 7M8 7h9v9"/></svg>';
const BUILTIN = CFG.collections.find(c => c.slug === slug) as any;
const S = { name: BUILTIN?.name || slug, logo: BUILTIN ? `/img/${slug}/s/${id}.webp` : '/brand/icon-128.webp', state: 'loading' as 'loading' | 'off' | 'missing' | 'ok' | 'error',
  cs: [] as Ch[], other: [] as Other[], esc: new Set<string>(), nfts: null as Nft[] | null, note: '', busy: false, rates: null as UsdRates | null };
let sel = (new URLSearchParams(location.search).get('chain') || '') as TbaChain;
const tokenName = () => `${S.name} #${id}`;
const cur = () => S.cs.find(x => x.k === sel) || S.cs[0];
// Each chain's wallet answers to whoever holds the token on that chain (ownerOf there). Escrow copies are not a person.
const holderOn = (c: Ch) => !!(c.owner && !c.escrow);
const isOwnerOn = (c: Ch) => holderOn(c) && !!wallet.address && wallet.address.toLowerCase() === c.owner!.toLowerCase();

async function init() {
  if (!(Number.isInteger(id) && id >= 0) || !/^[a-z0-9-]{1,40}$/.test(slug) || OWN_WALLETS.has(slug)) { S.state = 'missing'; draw(); return; }
  let rec: any = null;
  try { const r = await fetch(`${API}/collections/${slug}`); if (r.status === 404) { S.state = 'missing'; draw(); return; } rec = (await r.json()).collection; } catch { rec = null; }
  if (!rec && !BUILTIN) { S.state = 'error'; draw(); return; }
  rec = { ...(BUILTIN || {}), ...(rec || {}) };
  S.name = rec.name || S.name; if (!BUILTIN && rec.logo && String(rec.logo).startsWith('/media/')) S.logo = API + rec.logo;
  document.title = `${tokenName()} wallet · MultiSea`;
  if (!rec.erc6551?.enabled) { S.state = 'off'; draw(); return; }
  S.esc = new Set((rec.escrow || []).map((e: any) => `${e.chain}:${String(e.address).toLowerCase()}`));
  const seen = new Set<string>();
  for (const d of (rec.deployments || []) as { chain: string; address: string }[]) {
    if (seen.has(d.chain)) continue; seen.add(d.chain);
    if (isTbaChain(d.chain) && isAddress(d.address)) { const token = getAddress(d.address); S.cs.push({ k: d.chain, token, tba: tbaAddress(d.chain, token, id), regOk: null, deployed: null, ready: null, owner: null, escrow: false, bal: null, usd: null }); }
    else S.other.push({ k: d.chain, why: d.chain === 'solana' ? 'ERC-6551 is EVM-only: Solana copies have no token-bound wallet.' : 'No ERC-6551 wallet here (MultiSea does not support the registry on this chain).' });
  }
  // Launchpad OmniDrops keep their Solana side on the drop record (ldrop:<slug>), not on the collection.
  if (!rec.solana && rec.source === 'launchpad') rec.solana = await fetch(`${API}/launchpad/drops/${slug}`).then(r => (r.ok ? r.json() : null)).then(j => j?.drop?.solana || null).catch(() => null);
  if (rec.solana?.drop && !seen.has('solana')) S.other.push({ k: 'solana', why: 'ERC-6551 is EVM-only: Solana copies have no token-bound wallet.' });
  if (!S.cs.length) { S.state = 'missing'; draw(); return; }
  if (!isTbaChain(sel) || !S.cs.some(x => x.k === sel)) sel = S.cs[0].k;
  S.state = 'ok'; draw(); load();
}

async function load() {
  if (S.busy) return; S.busy = true; draw();
  const nft = Promise.all(S.cs.map(async c => {
    const r = await fetch(`${API}/wallet/${c.tba}/nfts?chain=${c.k}`); if (!r.ok) throw Error(chains[c.k].name);
    const j = await r.json(); if (j.failed?.length) throw Error(chains[c.k].name); return (j.nfts || []) as Nft[];
  }).map(p => p.catch((e: Error) => { S.note = `Couldn't load NFTs on ${e.message}; refresh to retry.`; return [] as Nft[]; }))).then(l => { S.nfts = l.flat(); draw(); });
  const rates = S.rates = await usdRates().catch(() => ({ ETH: null, APE: null, BNB: null } as UsdRates));
  await Promise.all(S.cs.map(async c => {
    const pc = readClient(c.k);
    const [reg, owner] = await Promise.all([
      pc.readContract({ address: TBA.registry, abi: REG, functionName: 'account', args: [TBA.proxy, TBA.salt, chainIdOf(c.k), c.token, BigInt(id)] }).catch(() => null) as Promise<Hex | null>,
      pc.readContract({ address: c.token, abi: ERC721, functionName: 'ownerOf', args: [BigInt(id)] }).catch(() => null) as Promise<string | null>,
    ]);
    if (reg) { c.regOk = getAddress(reg) === c.tba; if (!c.regOk) c.tba = getAddress(reg); }
    const toks = ISLAND_TOKENS[c.k as FwChain];
    const [code, slot, bal] = await Promise.all([
      pc.getCode({ address: c.tba }).then((x: Hex | undefined) => !!x && x !== '0x').catch(() => null),
      isReady(c.k, c.tba),
      chainBalances(c.k as FwChain, [c.tba], toks).then(r => r[0]),
    ]);
    const missing = toks.some((t, i) => bal.tokens[i] && t.px !== 'USD' && rateOf(t.px, rates) == null);
    Object.assign(c, { deployed: code, ready: code === false ? false : slot, owner, escrow: !!owner && S.esc.has(`${c.k}:${owner.toLowerCase()}`), bal, usd: missing || bal.tokens.some(v => v == null) ? null : chainUsd(c.k as FwChain, bal, rates, toks) });
    draw();
  }));
  if (!new URLSearchParams(location.search).get('chain')) { const h = S.cs.find(holderOn); if (h && h.k !== sel) { sel = h.k; draw(); } }
  await nft; S.busy = false; draw();
}

function balRows(x: Ch) {
  const rows: string[] = []; const r = S.rates; const usd = (v: bigint, d: number, px: any) => { const u = r ? rateOf(px, r) : null; return u != null ? fmtUsd(+formatUnits(v, d) * u) : ''; };
  const k = x.k as FwChain;
  if (x.bal?.native) rows.push(`<div class="fwtok"><b>${fmt(x.bal.native)} ${esc(NATIVE[k].symbol)}</b><span class="mut mono">${usd(x.bal.native, 18, NATIVE[k].px)}</span></div>`);
  ISLAND_TOKENS[k].forEach((t, i) => { const v = x.bal?.tokens[i]; if (v) rows.push(`<div class="fwtok"><b>${fmt(v, t.decimals)} ${esc(t.symbol)}</b><span class="mut mono">${usd(v, t.decimals, t.px)}</span></div>`); });
  return rows.join('');
}
const chainName = (k: string) => (chains as any)[k]?.name || (k === 'solana' ? 'Solana' : k);
const chainLogo = (k: string) => (k === 'solana' ? '<img class="cl" src="/logos/solana.svg" alt="Solana">' : logo(k));

function draw() {
  const back = `<a class="small" href="/c/${esc(slug)}">← ${esc(S.name)}</a>`;
  if (S.state === 'loading') { page.innerHTML = '<div class="fwcard fwsec"><div class="spin"></div> Loading…</div>'; return; }
  if (S.state === 'missing') { page.innerHTML = `<div class="fwcard fwsec"><h3>No ERC-6551 wallet here</h3><p class="mut">${OWN_WALLETS.has(slug) ? 'This collection has its own wallet page.' : 'That collection has no EVM contract on a chain with ERC-6551 wallets.'}</p>${slug ? back : ''}</div>`; return; }
  if (S.state === 'error') { page.innerHTML = `<div class="fwcard fwsec"><h3>Couldn't load this collection</h3><p class="mut">Check your connection and refresh.</p>${back}</div>`; return; }
  if (S.state === 'off') { page.innerHTML = `<div class="fwcard fwsec"><h3>ERC-6551 wallets are off for ${esc(S.name)}</h3><p class="mut">The collection's founder can turn them on in the <b>Founder</b> tab on the collection page. Every NFT then gets its own token-bound wallet (no new contract to deploy).</p>${back}</div>`; return; }
  const c = cur(); if (!c) return; const ex = chains[c.k].explorer;
  const total = S.cs.every(x => x.usd != null) ? S.cs.reduce((n, x) => n + x.usd!, 0) : null;
  const me = isOwnerOn(c); const here = S.cs.filter(holderOn);
  const status = c.owner == null ? (c.bal ? `${esc(tokenName())} isn't on ${esc(chains[c.k].name)} (not minted or not copied here), so this wallet is receive-only here.` : '…')
    : c.escrow ? `${esc(tokenName())} isn't on ${esc(chains[c.k].name)} right now (held by the MultiSea escrow), so this wallet is receive-only. Move the NFT to ${esc(chains[c.k].name)} to send from this wallet.`
    : `Controlled by the holder of ${esc(tokenName())} on ${esc(chains[c.k].name)}: <a href="/u/${esc(c.owner)}">${esc(short(c.owner))}</a>${me ? ' (you)' : ''}`;
  const note = !wallet.address && holderOn(c) ? `<a href="" data-tw="connect">Connect</a> the wallet that holds ${esc(tokenName())} to use this wallet.` : wallet.address && holderOn(c) && !me ? `View only: you don't hold ${esc(tokenName())} on ${esc(chains[c.k].name)}.` : '';
  const acts = me ? `<div class="fwacts"><button class="fwbtn pri" data-tw="send"><span class="ic">${SEND_IC}</span>Send</button>${c.ready === false ? '<button class="fwbtn" data-tw="create">Create wallet</button>' : ''}</div>` : '';
  const row = (l: string, r: string) => `<div class="orow" style="display:flex;justify-content:space-between;gap:8px;padding:4px 0"><span>${l}</span>${r}</div>`;
  page.innerHTML = `<div class="fw uw tbaw"><section class="fwcard fwid glow"><div class="fwtop"><div class="fwnftw"><img class="fwnft" src="${esc(S.logo)}" alt="${esc(tokenName())}" onerror="this.onerror=null;this.src='/brand/icon-128.webp'"></div><div style="min-width:0"><span class="fwtag">ERC-6551 NFT wallet</span><h1>${esc(tokenName())}</h1><a class="small" href="/c/${esc(slug)}?item=${id}">View the NFT →</a></div></div>
    <div class="fwacts">${S.cs.map(x => `<button class="fwbtn ${x.k === c.k ? 'on' : ''}" data-tw-chain="${x.k}">${logo(x.k)} ${esc(chains[x.k].name)}</button>`).join('')}</div>
    <div class="fwaddr"><span class="mono fwfull">${c.tba}</span><button class="fwcopy" data-tw="copy" aria-label="Copy address">⧉</button></div>
    ${acts}
    <p class="small">${logo(c.k)} ${esc(chains[c.k].name)} · ${c.deployed == null ? 'checking…' : c.deployed ? (c.ready === false ? 'Account created, set up on first send' : 'Account created') : 'Not created yet (the address already receives; the account is created on first send)'} · <a href="${ex}/address/${c.tba}" target="_blank" rel="noopener">Explorer ↗</a>${c.regOk === false ? ' · <span class="err">address from the registry</span>' : ''}</p>
    <p class="small" data-tw-status>${status}</p>
    ${note ? `<div class="fwnote">${note}</div>` : ''}
    <div class="fwrecv"><div class="fwqr">${renderSVG(c.tba, { border: 1, ecc: 'M' })}</div><div><h4>Receive on ${esc(chains[c.k].name)}</h4><div class="hint">This address is for ${esc(chains[c.k].name)} only. Each chain has its own wallet address for this NFT.${here.length ? ` ${esc(tokenName())} is held on ${here.map(h => esc(chains[h.k].name)).join(', ')} now.` : ''}</div><span class="fwpill mono">${short(c.tba)}</span></div></div>
    <section class="fwsec"><div class="sechd"><h3>Address per chain</h3></div>${S.cs.map(x => row(`${logo(x.k)} ${esc(chains[x.k].name)}${holderOn(x) ? ' <span class="ok small">· NFT here</span>' : ''}`, `<a class="mono" href="${tbaUrl(slug, id, x.k)}" data-tw-chain="${x.k}">${short(x.tba)}</a>`)).join('')}
    ${S.other.map(o => row(`${chainLogo(o.k)} ${esc(chainName(o.k))}`, `<span class="mut small" data-tw-other="${esc(o.k)}">${esc(o.why)}</span>`)).join('')}
    <p class="mut small">ERC-6551 · Tokenbound V3 (<span class="mono">${short(TBA.proxy)}</span>) · registry <span class="mono">${short(TBA.registry)}</span> · salt 0 · on ${TBA_CHAINS.map(chainName).join(', ')}</p></section></section>
    <div class="fwright"><section class="fwcard fwtotal"><h3>Total value</h3><div class="v silver">${S.cs.some(x => x.bal) ? fmtUsd(total) : '…'}</div><div class="mut small">${S.cs.length} chain${S.cs.length === 1 ? '' : 's'}, one address each · coins and tokens priced live · NFTs not priced</div></section>
    <section class="fwcard fwsec"><div class="sechd"><h3>Balances by chain</h3></div><div class="fwgrid">${S.cs.map(x => `<div class="fwch ${holderOn(x) ? 'here' : ''}" data-chain="${x.k}"><div class="chh"><span class="chn">${logo(x.k)}${esc(chains[x.k].name)}</span><span class="chv">${x.bal ? fmtUsd(x.usd) : '…'}</span></div><div class="mut small mono">${short(x.tba)}</div>${balRows(x) || `<div class="mut small">${!x.bal ? 'Loading…' : !x.bal.ok ? 'Couldn’t read this chain' : 'Empty'}</div>`}<div class="fwchs">${holderOn(x) ? '<i class="g">NFT here · holder can send</i>' : x.bal ? '<i>Receive-only</i>' : ''}</div></div>`).join('')}</div></section>
    <section class="fwcard fwsec"><div class="sechd"><h3>NFTs${S.nfts ? ' · ' + S.nfts.length : ''}</h3><button class="fwrbtn" data-tw="refresh" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Checking…' : 'Refresh'}</button></div>
    ${S.nfts?.length ? `<div class="fwnftg">${S.nfts.map(n => `<div class="nftc">${img(n.image) ? `<img src="${esc(img(n.image))}" alt="${esc(nftTitle(n.name, n.id))}" loading="lazy">` : '<div class="uwmissing">NFT</div>'}<div><b>${nftNameHtml(n.name, n.id)}</b>${logo(n.chain)}</div><div class="mut small">${esc(chains[n.chain]?.name || n.chain)}</div></div>`).join('')}</div>` : `<p class="mut small">${S.nfts == null ? 'Loading NFTs…' : 'No NFTs found.'}</p>`}
    ${S.note ? `<p class="mut small">${esc(S.note)}</p>` : ''}</section></div></div>`;
}

// ---------------------------------------------------------------- send (by the token's holder on the selected chain)
type Asset = { key: string; kind: 'native' | 'erc20' | 'nft'; label: string; bal: bigint; decimals: number; token?: Hex; nft?: Nft };
function assets(c: Ch): Asset[] {
  const out: Asset[] = []; const k = c.k as FwChain;
  if (c.bal?.native) out.push({ key: 'n', kind: 'native', label: NATIVE[k].symbol, bal: c.bal.native, decimals: 18 });
  ISLAND_TOKENS[k].forEach((t, i) => { const v = c.bal?.tokens[i]; if (v) out.push({ key: t.address, kind: 'erc20', label: t.symbol, bal: v, decimals: t.decimals, token: t.address }); });
  (S.nfts || []).filter(n => n.chain === c.k).forEach(n => out.push({ key: `${n.contract}|${n.id}`, kind: 'nft', label: nftTitle(n.name, n.id), bal: 1n, decimals: 0, nft: n }));
  return out;
}
/** Recipient: 0x address, or "LIL FOOT #n" / "footN.multisea" (that foot's wallet). */
function resolveRecipient(s: string): { address: Hex; label: string | null } | null {
  const t = s.trim(); if (isAddress(t)) return { address: getAddress(t), label: null };
  const f = parseFootName(t); return f ? { address: footTba(f), label: footName(f) } : null;
}
function callFor(a: Asset, from: Hex, to: Hex, amt: bigint): Call {
  if (a.kind === 'native') return { to, value: amt, data: '0x' };
  if (a.kind === 'erc20') return { to: a.token!, value: 0n, data: encodeFunctionData({ abi: ERC20T, functionName: 'transfer', args: [to, amt] }) };
  const n = a.nft!; const big = BigInt(n.id);
  return n.standard === 'erc1155' ? { to: n.contract as Hex, value: 0n, data: encodeFunctionData({ abi: ERC1155, functionName: 'safeTransferFrom', args: [from, to, big, amt || 1n, '0x'] }) }
    : { to: n.contract as Hex, value: 0n, data: encodeFunctionData({ abi: ERC721, functionName: 'safeTransferFrom', args: [from, to, big] }) };
}
const wc = (k: string) => createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) });
async function gasCost(k: TbaChain, est: () => Promise<bigint>) { try { const [g, p] = await Promise.all([est(), readClient(k).getGasPrice()]); return pad(g * p, 20n); } catch { return null; } }
const feeTxt = (k: TbaChain, v: bigint | null) => { if (v == null) return '-'; const n = NATIVE[k as FwChain]; const r = S.rates ? rateOf(n.px, S.rates) : null; return `${Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 })} ${esc(n.symbol)}${r ? ` (≈${fmtUsd(+formatUnits(v, 18) * r)})` : ''}`; };
const usdTxt = (v: number | null) => (v == null || !isFinite(v) ? '' : v > 0 && v < 0.01 ? '<$0.01' : fmtUsd(v));
const amtUsd = (k: TbaChain, a: Asset, amt: bigint) => { if (!S.rates || a.kind === 'nft') return null; const px = a.kind === 'native' ? NATIVE[k as FwChain].px : ISLAND_TOKENS[k as FwChain].find(t => t.address === a.token)?.px; const r = px ? rateOf(px, S.rates) : null; return r == null ? null : +formatUnits(amt, a.decimals) * r; };
type Step = { label: string; create?: boolean; fee: bigint | null; run: () => Promise<Hex> };
// Tokenbound V3: the registry deploys an AccountProxy clone that must be initialized (initialize(impl), anyone may call it)
// before execute works; an uninitialized proxy silently does nothing. Create + initialize go in one Multicall3 tx.
async function setupStep(c: Ch): Promise<Step> {
  const pc = readClient(c.k); const me = wallet.address as Hex;
  const calls: { target: Hex; allowFailure: boolean; callData: Hex }[] = [];
  if (!c.deployed) calls.push({ target: TBA.registry, allowFailure: false, callData: encodeFunctionData({ abi: REG, functionName: 'createAccount', args: [TBA.proxy, TBA.salt, chainIdOf(c.k), c.token, BigInt(id)] }) });
  calls.push({ target: c.tba, allowFailure: false, callData: encodeFunctionData({ abi: ACC, functionName: 'initialize', args: [TBA.impl] }) });
  const mc = { address: MC3, abi: MC3A, functionName: 'aggregate3' as const, args: [calls] as const };
  return { label: `Create this NFT's wallet on ${chains[c.k].name} (one time)`, create: true, fee: await gasCost(c.k, () => pc.estimateContractGas({ ...mc, account: me })), run: () => wc(c.k).writeContract({ ...mc, account: me, chain: vchain(c.k) }) };
}
async function plan(c: Ch, call: Call): Promise<Step[]> {
  const pc = readClient(c.k); const me = wallet.address as Hex; const steps: Step[] = [];
  const exec = { address: c.tba, abi: ACC, functionName: 'execute' as const, args: [call.to, call.value, call.data, 0] as const };
  if (!c.ready) steps.push(await setupStep(c));
  steps.push({ label: `Send from the NFT's wallet on ${chains[c.k].name}`, fee: c.ready ? await gasCost(c.k, () => pc.estimateContractGas({ ...exec, account: me })) : null, run: async () => {
    if (!(await isReady(c.k, c.tba))) throw new Error("The NFT's wallet isn't set up on this chain yet. Try again in a moment.");
    return wc(c.k).writeContract({ ...exec, account: me, chain: vchain(c.k) });
  } });
  return steps;
}
async function runSteps(c: Ch, steps: Step[], msg: HTMLElement) {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]; msg.innerHTML = `Step ${i + 1}/${steps.length}: ${esc(s.label)}. Confirm in your wallet…`;
    await ensureChain(c.k); const h = await s.run();
    msg.innerHTML = `Waiting for ${esc(chains[c.k].name)}… <a href="${chains[c.k].explorer}/tx/${h}" target="_blank" rel="noopener">View ↗</a>`;
    await readClient(c.k).waitForTransactionReceipt({ hash: h, timeout: 240_000 });
    if (s.create) { c.deployed = true; c.ready = true; }
  }
}
function openCreate() {
  const c = cur(); if (!c || !isOwnerOn(c)) return;
  const m = overlay(`<div class="fwsend"><h2>Create ${esc(tokenName())}'s wallet</h2><p class="mut small">One transaction on ${esc(chains[c.k].name)}: the ERC-6551 registry creates the account at <span class="mono">${short(c.tba)}</span> and it is initialized (Tokenbound V3). Anything already sent to this address stays there. Optional: your first send creates it too.</p><div class="fwsum" data-k="sum"><div class="mut small">Checking fees…</div></div><button class="bbtn" data-k="go" disabled>Create wallet</button><div class="fwmsg" data-k="msg"></div></div>`);
  const q = (k: string) => m.querySelector(`[data-k="${k}"]`) as HTMLElement;
  let st: Step | null = null;
  setupStep(c).then(s => { st = s; q('sum').innerHTML = `<div><span class="mut">1. ${esc(s.label)}</span><b>gas ≈${feeTxt(c.k, s.fee)}</b></div>`; q('go').removeAttribute('disabled'); }).catch(e => { q('sum').innerHTML = `<div class="err small">Couldn't check fees: ${esc(friendly(e, c.k))}</div>`; });
  q('go').addEventListener('click', async () => { if (!st) return; q('go').setAttribute('disabled', ''); try { await runSteps(c, [st], q('msg')); q('msg').innerHTML = '<span class="ok">✓ Wallet created.</span>'; setTimeout(load, 3000); } catch (err) { q('msg').innerHTML = `<span class="err">${esc(friendly(err, c.k))}</span>`; q('go').removeAttribute('disabled'); } });
}
function openSend() {
  const c = cur(); if (!c || !isOwnerOn(c)) return; const list = assets(c);
  const m = overlay(`<div class="fwsend"><h2>Send from ${esc(tokenName())}</h2>
    <div class="lbl">From <span>NFT wallet · controlled by you</span></div>
    <div class="fld"><span class="mono">${short(c.tba)}</span><span class="grow"></span><span class="mut small">On ${logo(c.k)} ${esc(chains[c.k].name)}</span></div>
    <div class="lbl">Asset</div>
    <select class="fld sel" data-k="asset">${list.length ? list.map(a => `<option value="${esc(a.key)}">${esc(a.label)}${a.kind === 'nft' ? ' (NFT)' : ' · ' + fmt(a.bal, a.decimals)}</option>`).join('') : '<option value="">This wallet is empty on ' + esc(chains[c.k].name) + '</option>'}</select>
    <div class="lbl" data-amtl>Amount <span data-k="bal"></span></div>
    <div class="fld"><input data-k="amt" inputmode="decimal" placeholder="0.0" autocomplete="off"><button class="obtn sm" data-k="max">Max</button></div><div class="mut small" data-k="usd" aria-live="polite"></div>
    <div class="lbl">To <span>0x address or LIL FOOT name</span></div>
    <div class="fld"><input data-k="to" placeholder="0x… or LIL FOOT #1204" autocomplete="off" spellcheck="false"></div>
    <div data-k="res"></div>
    <div class="fwsum" data-k="sum"><div class="mut small">Pick an asset, amount and recipient to see the fees.</div></div>
    <button class="bbtn" data-k="go" disabled>Send</button><div class="fwmsg" data-k="msg"></div></div>`);
  const q = (k: string) => m.querySelector(`[data-k="${k}"]`) as HTMLInputElement;
  let steps: Step[] | null = null; let seq = 0;
  const asset = () => list.find(a => a.key === q('asset').value) || null;
  const sync = () => { const a = asset(); const nft = a?.kind === 'nft' && a.nft?.standard !== 'erc1155'; (m.querySelector('[data-amtl]') as HTMLElement).hidden = !!nft; (q('amt').parentElement as HTMLElement).hidden = !!nft; q('bal').textContent = a && !nft ? `Balance ${fmt(a.bal, a.decimals)} ${a.label}` : ''; let v = 0n; try { v = a && a.kind !== 'nft' ? parseUnits(q('amt').value.trim() || '0', a.decimals) : 0n; } catch {} const u = a && v > 0n ? usdTxt(amtUsd(c.k, a, v)) : ''; q('usd').textContent = u ? '≈ ' + u : ''; };
  m.addEventListener('input', sync);
  const update = async () => {
    const my = ++seq; steps = null; q('go').setAttribute('disabled', ''); sync();
    const a = asset(); const raw = q('to').value.trim(); const r = resolveRecipient(raw);
    q('res').innerHTML = !raw ? '' : !r ? '<div class="fwres bad">Not a 0x address or a LIL FOOT name.</div>' : r.label ? `<div class="fwres"><div style="flex:1;min-width:0"><b>${esc(r.label)} ✓</b><div class="mono">${r.address}</div></div></div>` : '';
    if (!a || !r) { q('sum').innerHTML = '<div class="mut small">Pick an asset, amount and recipient to see the fees.</div>'; return; }
    if (r.address.toLowerCase() === c.tba.toLowerCase()) { q('sum').innerHTML = '<div class="err small">That is this NFT\'s own wallet.</div>'; return; }
    // An NFT inside its own wallet could never be moved again: block that recipient.
    if (a.kind === 'nft' && a.nft!.contract.toLowerCase() === c.token.toLowerCase() && r.address.toLowerCase() === tbaAddress(c.k, c.token, BigInt(a.nft!.id)).toLowerCase()) { q('sum').innerHTML = '<div class="err small">An NFT can\'t be sent into its own wallet (it would be locked forever).</div>'; return; }
    let amt = 1n; if (a.kind !== 'nft' || a.nft?.standard === 'erc1155') { try { amt = parseUnits(q('amt').value.trim() || '0', a.decimals); } catch { amt = 0n; } if (amt <= 0n) { q('sum').innerHTML = '<div class="mut small">Enter an amount.</div>'; return; } if (amt > a.bal) { q('sum').innerHTML = '<div class="err small">More than the wallet holds.</div>'; return; } }
    q('sum').innerHTML = '<div class="mut small">Checking fees…</div>';
    try {
      const st = await plan(c, callFor(a, c.tba, r.address, amt)); if (my !== seq) return; steps = st;
      const tot = st.reduce((s, x) => s + (x.fee || 0n), 0n);
      q('sum').innerHTML = `${st.map((s, i) => `<div><span class="mut">${i + 1}. ${esc(s.label)}</span><b>${s.fee == null ? 'gas (est. after step 1)' : 'gas ≈' + feeTxt(c.k, s.fee)}</b></div>`).join('')}
        <div><span class="mut">You pay</span><b>${feeTxt(c.k, tot)} on ${esc(chains[c.k].name)}</b></div>
        <div><span class="mut">Recipient gets</span><b>${a.kind === 'nft' ? esc(a.label) : fmt(amt, a.decimals) + ' ' + esc(a.label)} on ${esc(chains[c.k].name)}</b></div>
        <ul class="fwnotes"><li>Runs directly on ${esc(chains[c.k].name)}: your wallet calls the NFT's wallet (execute).</li>${st.length > 1 ? '<li>First use: the wallet is created on this chain. You pay that gas once.</li>' : ''}</ul>`;
      q('go').removeAttribute('disabled'); q('go').textContent = st.length > 1 ? `Send (${st.length} steps)` : 'Send';
    } catch (e) { if (my === seq) q('sum').innerHTML = `<div class="err small">Couldn't check fees: ${esc(friendly(e, c.k))}</div>`; }
  };
  let t: any; const deb = () => { clearTimeout(t); t = setTimeout(update, 350); };
  m.addEventListener('input', deb); m.addEventListener('change', deb);
  m.addEventListener('click', async e => {
    const b = (e.target as HTMLElement).closest('[data-k]') as HTMLElement | null; if (!b) return;
    if (b.dataset.k === 'max') { const a = asset(); if (a) { q('amt').value = formatUnits(a.bal, a.decimals); deb(); } }
    if (b.dataset.k === 'go' && steps) {
      const msg = q('msg'); b.setAttribute('disabled', '');
      try { await runSteps(c, steps, msg); msg.innerHTML = '<span class="ok">✓ Sent.</span>'; setTimeout(load, 4000); }
      catch (err) { msg.innerHTML = `<span class="err">${esc(friendly(err, c.k))}</span>`; b.removeAttribute('disabled'); }
    }
  });
  sync();
}

page.addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tw],[data-tw-chain]'); if (!b) return;
  if (b.dataset.twChain) { e.preventDefault(); sel = b.dataset.twChain as TbaChain; history.replaceState(null, '', tbaUrl(slug, id, sel)); draw(); return; }
  if (b.dataset.tw === 'copy') { const c = cur(); if (c) navigator.clipboard?.writeText(c.tba).then(() => { b.textContent = '✓'; }).catch(() => {}); }
  if (b.dataset.tw === 'refresh') load();
  if (b.dataset.tw === 'connect') { e.preventDefault(); openConnect(); }
  if (b.dataset.tw === 'send') openSend();
  if (b.dataset.tw === 'create') openCreate();
});
onWallet(() => draw());
draw(); init();
// Read-only test hook (quotes only; never signs): enabled with localStorage multisea-debug=1.
if (localStorage.getItem('multisea-debug') === '1') (window as any).__tw = { S, plan, callFor, assets, resolveRecipient, isOwnerOn };
