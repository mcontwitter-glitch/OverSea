// Cross-chain NFT swap escrow (XSwapFactory / XSwapHub / XSwapVault, nft-swap-escrow/src/xchain). UNAUDITED.
// Hidden unless config/swapescrow.json "xchainFactory" is set (one address on every chain, CREATE2).
// Hub = home chain with the token and pool; vaults = deposit points on each chain. Messages go over LayerZero V2.
import { createWalletClient, custom, formatUnits, parseAbi, keccak256, toHex, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, ensureChain, vchain, friendly } from './wallet';
import { esc, short } from './gx';
import { xFactory, X_EIDS } from './swapescrowflag';

type Dep = { chain: string; address: string };
const chains = CFG.chains as Record<string, { name: string; chainId: number; native: string; explorer: string }>;
const ZERO = '0x0000000000000000000000000000000000000000';
const MAX_UNITS = 20;
const XF = parseAbi([
  'function vaultOfCollection(address) view returns (address)',
  'function predictHub(uint32 hubEid, address founder, bytes32 key) view returns (address)',
  'function creationFee() view returns (uint256)',
  'function isCollectionAdmin(address collection, address account) view returns (bool)',
  'function createHub((bytes32 key, uint256 nftSupply, address fallbackRoyalty, string name, string symbol, string contractURI, address localCollection) a) payable returns (address hub, address vault)',
  'function createVault(uint32 hubEid, bytes32 hubKey, address collection) payable returns (address)',
]);
const XV = parseAbi([
  'function hub() view returns (address)', 'function hubEid() view returns (uint32)', 'function is1155() view returns (bool)', 'function founder() view returns (address)',
  'function quoteSell(uint256 units) view returns (uint256)', 'function quoteFounderDeposit(uint256 units) view returns (uint256)',
  'function sell(uint256[] ids, uint256[] amounts, address hubRecipient) payable', 'function founderDeposit(uint256[] ids, uint256[] amounts) payable',
  'function owedCount(address) view returns (uint256)', 'function claimOwed(address to, uint256 max)',
]);
const XH = parseAbi([
  'function token() view returns (address)', 'function tokensPerNFT() view returns (uint256)', 'function nftSupply() view returns (uint256)', 'function totalUnits() view returns (uint256)',
  'function allSpokes() view returns (uint32[] eids, address[] vaults, address[] collections, bool[] is1155s, uint256[] units)',
  'function quoteBuy(uint32 eid, uint256 units) view returns (uint256)', 'function quoteBuyAny(uint256 units) view returns (uint256)',
  'function buyQuote(uint256 units) view returns (uint256 cost, uint256 fee)', 'function sellQuote(uint256 units) view returns (uint256 payout, uint256 fee)',
  'function buy(uint32 eid, uint256 units, address to, uint256 maxIn) payable',
]);
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const NFT = parseAbi(['function isApprovedForAll(address,address) view returns (bool)', 'function setApprovalForAll(address,bool)']);

const lc = (a?: string | null) => (a || '').toLowerCase();
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const chainOfEid = (eid: number) => Object.keys(X_EIDS).find(k => X_EIDS[k] === eid) || '';
const ft = (v: bigint | null | undefined, max = 2) => v == null ? '-' : Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: max });
const nat = (k: string, v: bigint | null | undefined) => v == null ? '-' : Number(formatUnits(v, 18)).toPrecision(4) + ' ' + (chains[k]?.native || '');
const lzLink = (h: string) => ' <a href="https://layerzeroscan.com/tx/' + esc(h) + '" target="_blank" rel="noopener">LayerZero Scan ↗</a>';
const txLink = (k: string, h: string) => chains[k]?.explorer ? ' <a href="' + esc(chains[k].explorer) + '/tx/' + esc(h) + '" target="_blank" rel="noopener">Tx ↗</a>' : '';
const cname = (k: string) => esc(chains[k]?.name || k);
function me(): Hex { const a = wallet.address as Hex | undefined; if (!a || !wallet.provider) throw new Error('Connect your wallet first.'); return a; }

async function send(k: string, req: { address: Hex; abi: any; functionName: string; args?: any[]; value?: bigint }): Promise<Hex> {
  const account = me(); await ensureChain(k);
  const pc = readClient(k);
  await pc.simulateContract({ ...req, account } as any);
  let gas: bigint | undefined;
  try { gas = (await pc.estimateContractGas({ ...req, account } as any)) * 13n / 10n; } catch {}
  const hash = await createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) }).writeContract({ ...req, account, chain: vchain(k), ...(gas ? { gas } : {}) } as any);
  const rc = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc?.status !== 'success') throw new Error('Transaction reverted.');
  return hash;
}

/** "12, 40" (721) or "12:3, 40" (1155) -> ids + amounts; units = NFTs/copies. */
function parseIds(s: string, is1155: boolean): { ids: bigint[]; amounts: bigint[]; units: number; err: string } {
  const ids: bigint[] = [], amounts: bigint[] = []; let units = 0;
  for (const part of s.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d{1,30})(?::(\d{1,6}))?$/.exec(part);
    if (!m) return { ids: [], amounts: [], units: 0, err: 'Bad entry: ' + part };
    const a = m[2] ? Number(m[2]) : 1;
    if (!is1155 && a !== 1) return { ids: [], amounts: [], units: 0, err: 'ERC-721: one per id' };
    if (a < 1) return { ids: [], amounts: [], units: 0, err: 'Amount must be 1 or more' };
    if (ids.some(x => x === BigInt(m[1]))) return { ids: [], amounts: [], units: 0, err: 'Duplicate id ' + m[1] };
    ids.push(BigInt(m[1])); amounts.push(BigInt(a)); units += a;
  }
  if (units > MAX_UNITS) return { ids, amounts, units, err: 'Max ' + MAX_UNITS + ' per transaction' };
  return { ids, amounts: is1155 ? amounts : [], units, err: '' };
}

// ------------------------------------------------------------------ discovery

export type XRef = { chain: string; collection: Hex; vault: Hex; hub: Hex; hubChain: string; is1155: boolean };

/** Vaults for this collection's chains (factory configured AND vaultOfCollection != 0), all linked to one hub. */
export async function findXRefs(deps: Dep[] | null | undefined): Promise<XRef[]> {
  const f = xFactory() as Hex; if (!f) return [];
  const out = await Promise.all((deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain]).map(async d => {
    try {
      const pc = readClient(d.chain);
      const v = await pc.readContract({ address: f, abi: XF, functionName: 'vaultOfCollection', args: [d.address as Hex] }) as string;
      if (!v || lc(v) === ZERO) return null;
      const [hub, eid, i1155] = await Promise.all([
        pc.readContract({ address: v as Hex, abi: XV, functionName: 'hub' }), pc.readContract({ address: v as Hex, abi: XV, functionName: 'hubEid' }), pc.readContract({ address: v as Hex, abi: XV, functionName: 'is1155' })]);
      const hubChain = chainOfEid(Number(eid)); if (!hubChain || !chains[hubChain]) return null;
      return { chain: d.chain, collection: d.address as Hex, vault: v as Hex, hub: hub as Hex, hubChain, is1155: !!i1155 } as XRef;
    } catch { return null; }
  }));
  const refs = out.filter(Boolean) as XRef[];
  return refs.filter(r => lc(r.hub) === lc(refs[0]?.hub));
}

export async function xFounderAccess(deps: Dep[] | null | undefined): Promise<boolean> {
  const who = wallet.address as Hex | undefined; const f = xFactory() as Hex; if (!who || !f) return false;
  const hits = await Promise.all((deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain]).map(d =>
    readClient(d.chain).readContract({ address: f, abi: XF, functionName: 'isCollectionAdmin', args: [d.address as Hex, who] }).then(Boolean).catch(() => false)));
  return hits.some(Boolean);
}

// ------------------------------------------------------------------ Token tab panel

export function mountXTokenPanel(el: HTMLElement | null, refs: XRef[]) {
  if (!el || !refs.length) return;
  const hubChain = refs[0].hubChain, hub = refs[0].hub;
  const S = {
    token: null as Hex | null, symbol: 'TOKEN', tpn: null as bigint | null, total: 0n, supply: 0n, bal: null as bigint | null, allow: null as bigint | null,
    spokes: [] as { chain: string; eid: number; units: bigint }[], owed: new Map<string, number>(),
    sChain: refs[0].chain, sIds: '', sTo: '', sFee: null as bigint | null, sApproved: null as boolean | null,
    bUnits: '1', bDest: 'any', bTo: '', bFee: null as bigint | null, bCost: null as bigint | null,
    busy: false, msg: '', loaded: false,
  };
  const ref = (k: string) => refs.find(r => r.chain === k);
  const load = async () => {
    const pc = readClient(hubChain), who = wallet.address as Hex | undefined;
    try {
      const [tok, tpn, total, supply, sp] = await Promise.all(['token', 'tokensPerNFT', 'totalUnits', 'nftSupply', 'allSpokes'].map(fn => pc.readContract({ address: hub, abi: XH, functionName: fn as any } as any))) as any[];
      S.token = tok; S.tpn = tpn; S.total = total; S.supply = supply;
      S.spokes = (sp[0] as number[]).map((e, i) => ({ chain: chainOfEid(Number(e)), eid: Number(e), units: sp[4][i] as bigint })).filter(x => x.chain);
      S.symbol = String(await pc.readContract({ address: tok, abi: ERC20, functionName: 'symbol' }).catch(() => 'TOKEN'));
      if (who) {
        S.bal = await pc.readContract({ address: tok, abi: ERC20, functionName: 'balanceOf', args: [who] }) as bigint;
        S.allow = await pc.readContract({ address: tok, abi: ERC20, functionName: 'allowance', args: [who, hub] }) as bigint;
        await Promise.all(refs.map(async r => { const n = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'owedCount', args: [who] }).catch(() => 0n); S.owed.set(r.chain, Number(n)); }));
      }
    } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, hubChain)) + '</span>'; }
    S.loaded = true; await quote();
  };
  let qn = 0;
  const quote = async () => {
    const my = ++qn; const who = wallet.address as Hex | undefined;
    const r = ref(S.sChain); const p = r ? parseIds(S.sIds, r.is1155) : null;
    S.sFee = null; S.bFee = null; S.bCost = null; S.sApproved = null;
    try {
      if (r && p && !p.err && p.units) S.sFee = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'quoteSell', args: [BigInt(p.units)] }) as bigint;
      if (r && who) S.sApproved = !!(await readClient(r.chain).readContract({ address: r.collection, abi: NFT, functionName: 'isApprovedForAll', args: [who, r.vault] }));
      const u = Number(S.bUnits);
      if (Number.isInteger(u) && u >= 1 && u <= MAX_UNITS) {
        const pc = readClient(hubChain);
        S.bCost = ((await pc.readContract({ address: hub, abi: XH, functionName: 'buyQuote', args: [BigInt(u)] })) as any)[0];
        S.bFee = S.bDest === 'any' ? await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuyAny', args: [BigInt(u)] }) as bigint
          : await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuy', args: [X_EIDS[S.bDest], BigInt(u)] }) as bigint;
      }
    } catch {}
    if (my === qn) draw();
  };
  const draw = () => {
    if (!S.loaded) { el.innerHTML = '<div class="swbox"><p class="small">Loading cross-chain swap…</p></div>'; return; }
    const who = wallet.address;
    const r = ref(S.sChain); const p = r ? parseIds(S.sIds, r.is1155) : null;
    const net = S.tpn != null ? S.tpn - S.tpn * 1500n / 10000n : null;
    const inv = S.spokes.map(s => cname(s.chain) + ': <b>' + s.units.toString() + '</b>').join(' · ') || 'none yet';
    const owed = [...S.owed.entries()].filter(([, n]) => n > 0);
    const destOpts = '<option value="any"' + (S.bDest === 'any' ? ' selected' : '') + '>Any chain (random)</option>' + S.spokes.map(s => '<option value="' + esc(s.chain) + '"' + (S.bDest === s.chain ? ' selected' : '') + '>' + cname(s.chain) + ' (' + s.units + ' in stock)</option>').join('');
    const bu = Number(S.bUnits), needApprove = S.bCost != null && (S.allow ?? 0n) < S.bCost;
    el.innerHTML = '<div class="swbox"><h3>Cross-chain swap</h3>'
      + '<p class="small">Token <b>' + esc(S.symbol) + '</b> lives on <b>' + cname(hubChain) + '</b>' + (S.token ? ' (<span class="mono">' + esc(short(S.token)) + '</span>)' : '') + '. NFTs in the pool: ' + inv + ' · total ' + S.total + ' / ' + S.supply + '.'
      + (who && S.bal != null ? ' Your balance: <b>' + ft(S.bal) + ' ' + esc(S.symbol) + '</b> on ' + cname(hubChain) + '.' : '') + '</p>'
      + (owed.length ? '<p class="small">An NFT delivery to you failed and is waiting: ' + owed.map(([k, n]) => n + ' on ' + cname(k) + ' <button class="bbtn sm" data-xclaim="' + esc(k) + '">Claim</button>').join(' ') + '</p>' : '')
      + '<h4>Sell NFTs for ' + esc(S.symbol) + '</h4>'
      + '<label class="small">From chain <select data-x="sChain">' + refs.map(x => '<option value="' + esc(x.chain) + '"' + (x.chain === S.sChain ? ' selected' : '') + '>' + cname(x.chain) + '</option>').join('') + '</select></label> '
      + '<label class="small">Token IDs <input data-x="sIds" placeholder="' + (r?.is1155 ? '12:3, 40' : '12, 40, 41') + '" value="' + esc(S.sIds) + '"></label>'
      + '<p class="small">You get ' + (p && !p.err && p.units && net != null ? '<b>' + ft(net * BigInt(p.units)) + ' ' + esc(S.symbol) + '</b>' : 'tokensPerNFT − 15% each') + ' on <b>' + cname(hubChain) + '</b>, at your same address.'
      + (r && r.chain !== hubChain ? ' LayerZero fee: <b>' + nat(r.chain, S.sFee) + '</b>. Tokens arrive in about 1–5 minutes.' : '') + (p?.err ? ' <span class="err">' + esc(p.err) + '</span>' : '') + '</p>'
      + (S.sApproved === false ? '<button class="bbtn" data-xact="approveNft"' + (S.busy || !who ? ' disabled' : '') + '>Approve NFTs</button> ' : '')
      + '<button class="bbtn go" data-xact="sell"' + (S.busy || !who || !p || !!p.err || !p.units || S.sApproved === false ? ' disabled' : '') + '>Sell</button>'
      + '<h4>Buy random NFTs with ' + esc(S.symbol) + '</h4>'
      + '<label class="small">How many <input data-x="bUnits" inputmode="numeric" value="' + esc(S.bUnits) + '" style="width:60px"></label> '
      + '<label class="small">Deliver on <select data-x="bDest">' + destOpts + '</select></label>'
      + '<p class="small">Cost: <b>' + (S.bCost != null ? ft(S.bCost) + ' ' + esc(S.symbol) : '-') + '</b> (tokensPerNFT + 10%) paid on ' + cname(hubChain) + '. LayerZero fee' + (S.bDest === 'any' ? ' (up to)' : '') + ': <b>' + nat(hubChain, S.bFee) + '</b>, unused part refunded. NFTs go to your same address on the delivery chain.</p>'
      + (needApprove ? '<button class="bbtn" data-xact="approveTok"' + (S.busy || !who ? ' disabled' : '') + '>Approve ' + esc(S.symbol) + '</button> ' : '')
      + '<button class="bbtn go" data-xact="buy"' + (S.busy || !who || needApprove || !(bu >= 1 && bu <= MAX_UNITS) ? ' disabled' : '') + '>Buy</button>'
      + (S.msg ? '<p class="small">' + S.msg + '</p>' : '') + '<p class="small">Unaudited contracts. Buys are random; the delivery chain is your choice or random over the whole pool.</p></div>';
  };
  const run = async (label: string, f: () => Promise<string>) => {
    if (S.busy) return; S.busy = true; S.msg = esc(label) + '…'; draw();
    try { S.msg = await f(); } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, hubChain)) + '</span>'; }
    S.busy = false; await load();
  };
  el.addEventListener('input', (e) => { const t = e.target as HTMLInputElement; const k = t?.dataset?.x; if (!k) return; (S as any)[k] = t.value; if (k !== 'sIds' && k !== 'bUnits') draw(); quote(); });
  el.addEventListener('change', (e) => { const t = e.target as HTMLSelectElement; const k = t?.dataset?.x; if (!k) return; (S as any)[k] = t.value; quote(); });
  el.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement)?.closest?.('[data-xact],[data-xclaim]') as HTMLElement | null; if (!t) return;
    const claim = t.dataset.xclaim; if (claim) { const r = ref(claim); if (r) run('Claiming', async () => { const h = await send(r.chain, { address: r.vault, abi: XV, functionName: 'claimOwed', args: [me(), 20n] }); return 'Claimed.' + txLink(r.chain, h); }); return; }
    const a = t.dataset.xact; const r = ref(S.sChain);
    if (a === 'approveNft' && r) run('Approving', async () => { const h = await send(r.chain, { address: r.collection, abi: NFT, functionName: 'setApprovalForAll', args: [r.vault, true] }); return 'Approved.' + txLink(r.chain, h); });
    if (a === 'sell' && r) run('Selling', async () => {
      const p = parseIds(S.sIds, r.is1155); if (p.err || !p.units) throw new Error(p.err || 'Enter token IDs.');
      const fee = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'quoteSell', args: [BigInt(p.units)] }) as bigint;
      const h = await send(r.chain, { address: r.vault, abi: XV, functionName: 'sell', args: [p.ids, p.amounts, me()], value: fee * 105n / 100n });
      S.sIds = '';
      return 'Sold. ' + (r.chain === hubChain ? 'Tokens received.' : 'Tokens arrive on ' + cname(hubChain) + ' in about 1–5 minutes.' + lzLink(h)) + txLink(r.chain, h);
    });
    if (a === 'approveTok' && S.token && S.bCost != null) { const tok = S.token, amt = S.bCost; run('Approving', async () => { const h = await send(hubChain, { address: tok, abi: ERC20, functionName: 'approve', args: [hub, amt] }); return 'Approved.' + txLink(hubChain, h); }); }
    if (a === 'buy') run('Buying', async () => {
      const u = BigInt(Number(S.bUnits)); const pc = readClient(hubChain);
      const cost = ((await pc.readContract({ address: hub, abi: XH, functionName: 'buyQuote', args: [u] })) as any)[0] as bigint;
      const eid = S.bDest === 'any' ? 0 : X_EIDS[S.bDest];
      const fee = eid === 0 ? await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuyAny', args: [u] }) as bigint : await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuy', args: [eid, u] }) as bigint;
      const h = await send(hubChain, { address: hub, abi: XH, functionName: 'buy', args: [eid, u, me(), cost], value: fee * 105n / 100n });
      const local = S.bDest === hubChain;
      return 'Bought. ' + (local ? 'NFTs received.' : 'NFTs arrive in about 1–5 minutes.' + lzLink(h)) + txLink(hubChain, h);
    });
  });
  draw(); load();
}

// ------------------------------------------------------------------ Founder section

/** Deterministic hub key for a collection (lets every chain find the hub with predictHub). */
const hubKey = (deps: Dep[]) => keccak256(toHex('multisea-xswap:' + [...deps].map(d => lc(d.address)).sort()[0]));

export function mountXFounder(slot: HTMLElement | null, deps: Dep[] | null | undefined, col: { name?: string; supply?: number } = {}) {
  const f = xFactory() as Hex;
  const ds = (deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain]);
  if (!slot || !f || !ds.length) return;
  slot.hidden = false;
  const key = hubKey(ds);
  const S = {
    hub: null as Hex | null, hubChain: '', rows: ds.map(d => ({ chain: d.chain, collection: d.address as Hex, vault: null as Hex | null, admin: false, fee: null as bigint | null, ids: '' })),
    home: ds[0].chain, supply: col.supply ? String(col.supply) : '', name: col.name ? col.name + ' Token' : '', symbol: '', fallback: wallet.address || '', image: '', website: '', x: '', telegram: '',
    busy: false, msg: '', loaded: false,
  };
  const load = async () => {
    const who = wallet.address as Hex | undefined;
    S.hub = null; S.hubChain = '';
    if (who) {
      const found = await Promise.all(Object.keys(X_EIDS).filter(k => chains[k]).map(async k => {
        try { const pc = readClient(k); const h = await pc.readContract({ address: f, abi: XF, functionName: 'predictHub', args: [X_EIDS[k], who, key] }) as Hex; const code = await pc.getCode({ address: h }); return code && code !== '0x' ? { k, h } : null; } catch { return null; }
      }));
      const hit = found.find(Boolean); if (hit) { S.hub = hit.h; S.hubChain = hit.k; }
    }
    await Promise.all(S.rows.map(async r => {
      const pc = readClient(r.chain);
      try {
        const v = await pc.readContract({ address: f, abi: XF, functionName: 'vaultOfCollection', args: [r.collection] }) as string;
        r.vault = v && lc(v) !== ZERO ? v as Hex : null;
        r.admin = !!who && !!(await pc.readContract({ address: f, abi: XF, functionName: 'isCollectionAdmin', args: [r.collection, who] }));
        r.fee = await pc.readContract({ address: f, abi: XF, functionName: 'creationFee' }) as bigint;
      } catch {}
    }));
    S.loaded = true; draw();
  };
  const inp = (k: string, label: string, ph = '') => '<label class="small"><span>' + esc(label) + '</span><input data-xf="' + k + '" placeholder="' + esc(ph) + '" value="' + esc((S as any)[k]) + '"></label>';
  const draw = () => {
    if (!S.loaded) { slot.innerHTML = '<h4>Cross-chain swap escrow</h4><p class="small">Loading…</p>'; return; }
    const anyAdmin = S.rows.some(r => r.admin);
    let h = '<h4>Cross-chain swap escrow</h4><p class="small">One home chain holds the token and pool; NFTs on any of your chains can be swapped in. Holders pay the LayerZero fee per swap. Creation fee per chain: ' + S.rows.map(r => cname(r.chain) + ' ' + nat(r.chain, r.fee)).join(' · ') + '.</p>';
    if (!anyAdmin) { slot.innerHTML = h + '<p class="small">Connect the wallet that owns this collection (owner() or admin role).</p>'; return; }
    if (!S.hub) {
      h += '<label class="small"><span>Home chain (token + pool)</span><select data-xf="home">' + Object.keys(X_EIDS).filter(k => chains[k]).map(k => '<option value="' + k + '"' + (k === S.home ? ' selected' : '') + '>' + cname(k) + '</option>').join('') + '</select></label>'
        + inp('supply', 'Total NFTs across all chains', '4404') + inp('name', 'Token name') + inp('symbol', 'Ticker', 'FOOTS') + inp('fallback', 'Fee wallet (when no royalty receiver)', '0x…')
        + inp('image', 'Token image URL (ipfs:// or https://)') + inp('website', 'Website') + inp('x', 'X') + inp('telegram', 'Telegram')
        + '<p class="small">Fees: 15% on selling an NFT for tokens, 10% on buying an NFT, to the collection\'s royalty receiver (else the fee wallet). 1,000,000,000 tokens; tokens per NFT = 1B ÷ total NFTs.</p>'
        + '<button class="bbtn go" data-xfa="hub"' + (S.busy ? ' disabled' : '') + '>Create home on ' + cname(S.home) + '</button>';
    } else {
      h += '<p class="small">Home: <b>' + cname(S.hubChain) + '</b> · hub <span class="mono">' + esc(short(S.hub)) + '</span></p>';
      for (const r of S.rows) {
        h += '<div class="small" style="margin:6px 0"><b>' + cname(r.chain) + '</b> ' + esc(short(r.collection)) + ': ';
        if (r.vault) h += 'deposits on ✓ <span class="mono">' + esc(short(r.vault)) + '</span><br><input data-xfid="' + esc(r.chain) + '" placeholder="Founder deposit: token IDs (no fee)" value="' + esc(r.ids) + '"> <button class="bbtn sm" data-xfa="dep" data-xfc="' + esc(r.chain) + '"' + (S.busy ? ' disabled' : '') + '>Deposit</button>';
        else if (r.admin) h += '<button class="bbtn sm" data-xfa="vault" data-xfc="' + esc(r.chain) + '"' + (S.busy ? ' disabled' : '') + '>Add this chain</button>';
        else h += 'not your collection on this chain';
        h += '</div>';
      }
    }
    slot.innerHTML = h + (S.msg ? '<p class="small">' + S.msg + '</p>' : '');
  };
  const run = async (label: string, k: string, fn: () => Promise<string>) => {
    if (S.busy) return; S.busy = true; S.msg = esc(label) + '…'; draw();
    try { S.msg = await fn(); } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, k)) + '</span>'; }
    S.busy = false; await load();
  };
  slot.addEventListener('input', (e) => { const t = e.target as HTMLInputElement; if (t?.dataset?.xf) (S as any)[t.dataset.xf] = t.value; if (t?.dataset?.xfid) { const r = S.rows.find(x => x.chain === t.dataset.xfid); if (r) r.ids = t.value; } });
  slot.addEventListener('change', (e) => { const t = e.target as HTMLSelectElement; if (t?.dataset?.xf === 'home') { S.home = t.value; draw(); } });
  slot.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement)?.closest?.('[data-xfa]') as HTMLElement | null; if (!t) return;
    const a = t.dataset.xfa, r = S.rows.find(x => x.chain === t.dataset.xfc);
    if (a === 'hub') run('Creating home', S.home, async () => {
      const supply = BigInt(S.supply.trim() || '0'); if (supply < 1n) throw new Error('Enter the total NFT count.');
      if (!isAddr(S.fallback.trim())) throw new Error('Fee wallet must be an address.');
      if (!S.name.trim() || !S.symbol.trim()) throw new Error('Enter token name and ticker.');
      const site = (s: string) => { s = s.trim(); return !s ? '' : /^https?:\/\//i.test(s) ? s : 'https://' + s; };
      const meta = { name: S.name.trim(), symbol: S.symbol.trim(), image: S.image.trim(), external_link: site(S.website), socials: { x: S.x.trim(), telegram: S.telegram.trim(), website: site(S.website) } };
      const uri = meta.image || meta.external_link || meta.socials.x || meta.socials.telegram ? 'data:application/json;base64,' + btoa(unescape(encodeURIComponent(JSON.stringify(meta)))) : '';
      const local = S.rows.find(x => x.chain === S.home && x.admin && !x.vault);
      const fee = await readClient(S.home).readContract({ address: f, abi: XF, functionName: 'creationFee' }) as bigint;
      const h = await send(S.home, { address: f, abi: XF, functionName: 'createHub', args: [{ key, nftSupply: supply, fallbackRoyalty: S.fallback.trim() as Hex, name: meta.name, symbol: meta.symbol, contractURI: uri, localCollection: (local?.collection || ZERO) as Hex }], value: fee });
      return 'Home created.' + txLink(S.home, h);
    });
    if (a === 'vault' && r && S.hubChain) run('Adding ' + r.chain, r.chain, async () => {
      const fee = await readClient(r.chain).readContract({ address: f, abi: XF, functionName: 'creationFee' }) as bigint;
      const h = await send(r.chain, { address: f, abi: XF, functionName: 'createVault', args: [X_EIDS[S.hubChain], key, r.collection], value: fee });
      return cname(r.chain) + ' added.' + txLink(r.chain, h);
    });
    if (a === 'dep' && r?.vault) { const v = r.vault; run('Depositing', r.chain, async () => {
      const i1155 = !!(await readClient(r.chain).readContract({ address: v, abi: XV, functionName: 'is1155' }));
      const p = parseIds(r.ids, i1155); if (p.err || !p.units) throw new Error(p.err || 'Enter token IDs.');
      const who = me();
      if (!(await readClient(r.chain).readContract({ address: r.collection, abi: NFT, functionName: 'isApprovedForAll', args: [who, v] }))) await send(r.chain, { address: r.collection, abi: NFT, functionName: 'setApprovalForAll', args: [v, true] });
      const fee = await readClient(r.chain).readContract({ address: v, abi: XV, functionName: 'quoteFounderDeposit', args: [BigInt(p.units)] }) as bigint;
      const h = await send(r.chain, { address: v, abi: XV, functionName: 'founderDeposit', args: [p.ids, p.amounts], value: fee * 105n / 100n });
      r.ids = '';
      return 'Deposited. Tokens go to you on ' + cname(S.hubChain) + (r.chain === S.hubChain ? '.' : ' in about 1–5 minutes.' + lzLink(h)) + txLink(r.chain, h);
    }); }
  });
  draw(); load();
}
