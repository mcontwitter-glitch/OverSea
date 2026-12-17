// MultiSea Launchpad: "Create a drop" multi-step creator form (/launchpad/create).
// Submits to the Worker (POST /launchpad/submit, SIWE) when the API advertises the 'launchpad' feature. Once MultiSea
// approves (and the approver signs the deploy approval), the creator deploys from /launchpad/<slug> (mainnet factories in
// config/launchpad.json). Without the Worker feature it saves a LOCAL PREVIEW submission in this browser (localhost /admin).
import CFG from '../config/collections.json';
import { parseEther, parseUnits } from 'viem';
import { merkle, parseAllowlist, setPhasesCalldata, thirdwebClaimConditions, onchainPhases, PHASE_T, type RuleIn } from './lpmerkle';
import { holderCollections, snapshotHolders, srcLabel, snapNote, type HolderSrc, type HolderCol, type HolderSnap } from './lpholders';
import { encodeAbiParameters } from 'viem';
import { checkApi, onWallet, wallet, openConnect, apiFeatures, apiReachable, API_DOWN_MSG } from './wallet';
import { navHtml, bindNav, esc, usdRates, type UsdRates, unitRate } from './shell';
import { api, getSession, errMsg } from './auth';
import { uploadHtml, addMedia, clearMedia, loadCsv, downloadTemplate, uploadProblem, usingUpload, pinAll, media, ph as phd, setPlaceholder, placeholderHtml, pinPlaceholder, agentMediaProblem, agentPin, death, setDeath, deathHtml, pinDeath, DEATH_RE, pinJson, pinningReady, pinProgress, onchainMediaProblem, ONCHAIN_MAX } from './lpmedia';
import { estimateCosts, costHtml, hubChain, fmtBytes } from './onchainart';
import { AGENT_UI, AGENT_PREVIEW, DEATH_CHAINS, AGENT_CHAINS, ORA_FEE_WEI } from './agentdrop';
import { encodeTraits, traitsCard, primeCost, saveTraits, loadTraits, type TraitEnc } from './agenttraits';
import { defaultPacks, packBox, packProblem, packPayload, packCapSum, applyPackInput, type PackState } from './packs';
import { SOLANA_ON, SOL_MAX_QTY, SOL_SOON, onSolanaFlag } from './solflag';
import { btcConfigured } from './btcbridgeflag';
import { LP_CHAINS, FEE_BPS, localDrops, saveLocal, isLocalHost, BATCH, batchShareUsd, mintLegs, legsUsd, type Drop, type Phase } from './launchdata';
const app = document.getElementById('app')!; document.title = 'Create a drop · Launchpad · MultiSea';
const chains = CFG.chains as Record<string, { name: string; native: string }>;
const STEPS = ['Project', 'Art & metadata', 'Chains & supply', 'Mint phases', 'Royalties & payout', 'Review'];
const SKEY = 'multisea-lp-draft';
type PhaseIn = { name: string; kind: 'allowlist' | 'public'; start: string; end: string; price: string; maxPerWallet: string; maxSupply?: string; allowlist: string; prices?: Record<string, string>; usd?: string; holderSources?: HolderSrc[]; includeLinked?: boolean; autoHolders?: boolean; holderFrozen?: boolean; holderNote?: string }; // multichain: one USD price (usd), converted live to each chain's native (price = ETH, prices = APE / BNB)
type St = { step: number; mode: 'single' | 'multichain' | 'ordinals'; ordPrice?: string; ordLimit?: string; copyMode: 'batched' | 'at-mint'; batchK: string; batchT: string; total: string; name: string; symbol: string; slug: string; description: string; website: string; x: string; storage: 'ipfs' | 'arweave' | 'own' | 'onchain'; onchainStore?: 'home' | 'every'; baseURI: string; reveal: 'instant' | 'delayed'; preRevealURI: string; phOwn?: boolean; deathURI?: string; traitRows?: number; traitsURI?: string; deathOwn?: boolean; mediaBase?: string; mediaExt?: string; phName?: string; phDesc?: string; files: number;
  chains: Record<string, string>; reserve: string; phases: PhaseIn[]; royalty: string; payout: string; royaltyReceiver: string; agree: boolean; bridge?: boolean; btcBridge?: boolean; solana?: boolean; solCreator?: string;
  nftType: NftType; ag: AgentOpts; packs: PackState };
type NftType = 'erc721' | 'erc6551' | 'erc463n7' | 'packs';
type AgentOpts = { revenueSplit: boolean; starvation: boolean; starveDays: string; floorBuyback: boolean; capBps: string; tip: string; brain: boolean; breeding: boolean; market: boolean; leaderboard: boolean; deathSkill: boolean; skillPct: string; graceH: string; fertility: boolean; fertPct: string; twinPct: string; mutation: boolean; mutPct: string; mutSkillPct: string; infect: boolean; infPct: string; infCooldownH: string; infMaxEth: string; infScore: string; repo: boolean; repoPct: string; queen: boolean; queenPct: string; queenCap: string; tribEth: string; tribDays: string; zombie: boolean; zombiePct: string };
const AG0 = (): AgentOpts => ({ revenueSplit: true, starvation: true, starveDays: '30', floorBuyback: false, capBps: '1000', tip: '0.001', brain: false, breeding: false, market: false, leaderboard: true, deathSkill: false, skillPct: '5', graceH: '48', fertility: false, fertPct: '10', twinPct: '20', mutation: false, mutPct: '5', mutSkillPct: '15', infect: false, infPct: '5', infCooldownH: '1', infMaxEth: '0.05', infScore: '25', repo: false, repoPct: '5', queen: false, queenPct: '2', queenCap: '10', tribEth: '0.0005', tribDays: '7', zombie: false, zombiePct: '1' });
const iso = (ms: number) => new Date(ms - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const publicPhase = (): PhaseIn => ({ name: 'Public', kind: 'public', start: iso(Date.now() + 4 * 86400e3), end: '', price: '0.003', maxPerWallet: '10', allowlist: '' });
const islandPhase = (over: Partial<PhaseIn> = {}): PhaseIn => ({ name: "Island's holders", kind: 'allowlist', start: iso(Date.now() + 3 * 86400e3), end: iso(Date.now() + 4 * 86400e3), price: '0', usd: '0', maxPerWallet: '1', allowlist: '', holderSources: [{ slug: 'multi-islands', min: 1 }], includeLinked: true, autoHolders: true, holderFrozen: false, ...over });
const genericAllow = (): PhaseIn => ({ name: 'Allowlist', kind: 'allowlist', start: iso(Date.now() + 3 * 86400e3), end: iso(Date.now() + 4 * 86400e3), price: '0.002', maxPerWallet: '2', allowlist: '' });
const blank = (): St => ({ step: 0, mode: 'single', copyMode: 'batched', batchK: String(BATCH.defaultK), batchT: String(BATCH.defaultTMin), total: '', name: '', symbol: '', slug: '', description: '', website: '', x: '', storage: 'ipfs', onchainStore: 'home', baseURI: '', reveal: 'instant', preRevealURI: '', files: 0, chains: { base: '' }, reserve: '0',
  phases: [islandPhase(), publicPhase()],
  royalty: '5', payout: '', royaltyReceiver: '', agree: false, nftType: 'erc721', ag: AG0(), packs: defaultPacks() });
let st: St = (() => { try { return { ...blank(), ...JSON.parse(sessionStorage.getItem(SKEY) || 'null') }; } catch { return blank(); } })();
if ((st.storage as string) === 'arweave') st.storage = 'ipfs'; if (!st.onchainStore) st.onchainStore = 'home';
let artCostBox = ''; let artCostKey = '';
const isOnchain = () => st.storage === 'onchain'; if (!st.ag) st.ag = AG0(); st.ag = { ...AG0(), ...st.ag }; if (!st.nftType) st.nftType = 'erc721'; if (!st.packs) st.packs = defaultPacks(); st.packs = { ...defaultPacks(), ...st.packs, rarities: st.packs.rarities?.length ? st.packs.rarities : defaultPacks().rarities, tiers: st.packs.tiers?.length ? st.packs.tiers : defaultPacks().tiers, cardRarity: st.packs.cardRarity || [] };
let msg = ''; let msgCls = 'mut'; let done = ''; let doneStatus = ''; let doneFlag = ''; let hsCols: HolderCol[] = []; let hsBusy = -1; let subBusy = false;
const save = () => sessionStorage.setItem(SKEY, JSON.stringify(st));
const isOrd = () => st.mode === 'ordinals';
const ORD_LIMIT_MAX = 100, ORD_FEE_PCT = 0.5, ORD_HOURS = 6;
const supply = () => st.nftType === 'packs' ? packCapSum(st.packs) : (st.mode === 'multichain' || st.mode === 'ordinals' ? parseInt(st.total) || 0 : Object.values(st.chains).reduce((a, v) => a + (parseInt(v) || 0), 0));
const addrs = (s: string) => parseAllowlist(s, solOn()).ok;
function ensureIslandDefault() {
  if (isOrd()) {
    st.phases = st.phases.map(p => (p.autoHolders && !p.holderFrozen && p.name === "Island's holders" && !p.allowlist.trim() ? genericAllow() : p));
    if (!st.phases.length) st.phases = [genericAllow(), publicPhase()];
    return;
  }
  const first = st.phases[0];
  const looksBlank = first?.kind === 'allowlist' && first.name === 'Allowlist' && !first.allowlist.trim() && !first.holderSources?.length;
  if (!st.phases.some(p => p.autoHolders || p.name === "Island's holders") && looksBlank) st.phases[0] = islandPhase({ start: first.start, end: first.end });
}

const ADDR = /^0x[0-9a-f]{40}$/;
const isMc = () => st.mode === 'multichain';
// MultiSea bridge listing for standard drops: the creator prepays the gas-only listing fee when signing for review.
type BridgeCfg = Awaited<ReturnType<typeof import('./bridgekit').bridgeCfg>>;
let BR: { cfg: BridgeCfg; fee: bigint | null; key: string } = { cfg: null, fee: null, key: '' };
const brNative = () => { const c = BR.cfg; if (!c) return null; return Object.keys(st.chains).find(k => c.chains[k]?.factory || c.chains[k]?.factoryV4) || null; };
const brEids = () => { const c = BR.cfg!, n = brNative()!; return [n, ...Object.keys(c.chains).filter(k => k !== n && (c.chains[k].factory || c.chains[k].factoryV4))].map(k => c.chains[k].eid); };
async function brLoad() {
  if (isOrd() || isMc()) return;
  const kit = await import('./bridgekit'); BR.cfg = await kit.bridgeCfg();
  const n = brNative(); if (!BR.cfg || BR.cfg.network !== 'mainnet' || !n) return;
  const key = n + ':' + brEids().join(','); if (BR.key === key) return; BR.key = key;
  const c = BR.cfg.chains[n];
  try { BR.fee = await kit.pubFor(c).readContract({ address: kit.curFactory(c), abi: kit.FACTORY, functionName: 'listingFee', args: [brEids()] }); } catch { BR.fee = null; }
  if (st.step === 5) render();
}
const brFmt = (w: bigint) => { const v = Number(w) / 1e18; return v < 0.0001 ? v.toPrecision(2) : v.toFixed(6).replace(/0+$/, ''); };
function bridgeCard() {
  if (isOrd() || isMc()) return '';
  brLoad();
  const c = BR.cfg, n = brNative(); if (!c || c.network !== 'mainnet' || !n) return '';
  const names = Object.values(c.chains).filter(x => x.factory || x.factoryV4).map(x => x.name).join(', ');
  return `<div class="fcard small"><label class="ldagree"><input type="checkbox" data-bridge ${st.bridge ? 'checked' : ''}> <b>List on the MultiSea bridge</b> so holders can move NFTs across ${esc(names)}</label>
   <p class="mut">You pay only the gas MultiSea spends deploying your escrow and mirrors: <b>${BR.fee != null ? brFmt(BR.fee) + ' ' + esc(c.chains[n].native || 'ETH') : 'loading…'}</b> on ${esc(c.chains[n].name)}, paid when you sign for review together with IPFS pinning. If the drop is rejected, it's refunded.</p></div>`;
}
// Bitcoin (Ordinals) bridge opt-in: shown only when config/btcbridge.json has a factory on one of the picked chains.
const btcChainsPicked = () => Object.keys(st.chains).filter(btcConfigured);
function btcCard() {
  if (isOrd() || !btcChainsPicked().length) return '';
  return `<div class="fcard small"><label class="ldagree"><input type="checkbox" data-btcbridge ${st.btcBridge ? 'checked' : ''}> <b>Bridge to Bitcoin</b> so holders can move each NFT to Bitcoin as an ordinal and back</label>
   <p class="mut">After you deploy, one more signature on ${esc(chains[btcChainsPicked()[0]].name)} enables the Bitcoin bridge (gas only). Holders pay the Bitcoin fees, including the inscription the first time a token goes over. Unaudited.</p></div>`;
}
const NON_ETH = (k: string) => chains[k].native !== 'ETH';
// Phase price on a given chain: ETH chains share the phase price; ApeChain / BNB need their own native price in multichain mode.
const priceOn = (p: PhaseIn, k: string) => (isMc() && NON_ETH(k) ? p.prices?.[k] ?? '' : p.price);
// Multichain: one USD price per phase, converted with live CoinGecko rates (same source as the rest of the site).
let rates: UsdRates | null = null; let ratesErr = false;
usdRates().then(r => { rates = r; ratesErr = !r.ETH || !r.APE || !r.BNB; syncUsd(); if (st.step === 3 || st.step === 5) render(); });
const plain = (x: number) => { if (!x) return '0'; const d = Math.min(18, Math.max(0, 5 - Math.floor(Math.log10(x)))); const v = x.toFixed(d); return d ? v.replace(/0+$/, '').replace(/\.$/, '') : v; };
const toNative = (usd: string, sym: string) => { const r = unitRate(sym, rates); return usd === '' || !(+usd >= 0) ? '' : +usd === 0 ? '0' : r ? plain(+usd / r) : ''; };
function syncUsd(p?: PhaseIn) { if (!isMc()) return; for (const q of p ? [p] : st.phases) { const u = q.usd ?? ''; q.price = toNative(u, 'ETH'); q.prices = Object.fromEntries(Object.keys(st.chains).filter(NON_ETH).map(k => [k, toNative(u, chains[k].native)])); if (solOn()) q.prices.solana = toNative(u, 'SOL'); } save(); }
const solOn = () => SOLANA_ON && isMc() && !!st.solana; // Solana: last chain, multichain drops only
const convLine = (p: PhaseIn) => { const u = p.usd ?? ''; if (u === '' || !(+u >= 0)) return 'Enter a price in USD; 0 = free mint.'; if (+u === 0) return 'Free mint on every chain.'; if (ratesErr) return '<span class="err">Couldn\'t load live prices. Refresh to try again.</span>'; if (!rates) return 'Loading live prices…'; return '≈ ' + [...new Set([...Object.keys(st.chains).map(k => chains[k].native), ...(solOn() ? ['SOL'] : [])])].map(n => `${toNative(u, n)} ${esc(n)}`).join(' · ') + ' <span class="mut">(live rate, locked at submit)</span>'; };
const ts = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0);

function validate(step: number): string {
  if (step === 0) { if (!st.name.trim()) return 'Project name is required.'; st.symbol = st.symbol.trim(); if (!/^[A-Za-z0-9]{1,12}$/.test(st.symbol)) return 'Symbol: 1-12 letters or digits.'; st.slug = st.slug.trim().toLowerCase(); if (!/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(st.slug)) return 'Slug: 3-40 lowercase letters, digits, dashes (start and end with a letter or digit).'; }
  if (step === 1) {
    if (isOnchain()) {
      if (st.nftType !== 'erc721') return 'Fully on-chain art is available for standard ERC-721 drops only.';
      const p = uploadProblem() || onchainMediaProblem(); if (p) return p;
    } else if (st.storage === 'own') { if (st.reveal === 'instant' && !/^(ipfs|ar):\/\/\S+|^https:\/\/\S+/.test(st.baseURI)) return 'Advanced: paste the final metadata base URI (ipfs://CID/ or ar://TX/), or upload media + CSV instead.'; } else if (!st.baseURI || usingUpload()) { const p = uploadProblem(); if (p) return p; }
    if (!isOnchain() && st.reveal === 'delayed') { if (st.phOwn) { if (!/^(ipfs|ar|https):\/\/\S+/.test(st.preRevealURI)) return 'Advanced: paste the placeholder metadata URI (one JSON, e.g. ipfs://CID/hidden.json).'; } else if (!phd.file && !st.preRevealURI) return 'Delayed reveal: drop a placeholder image or video.'; } }
  if (step === 2 && isOrd()) { if (!(supply() > 0 && supply() <= 100000)) return 'Set the total inscriptions (1-100,000).'; if (!(+(st.ordPrice ?? '') >= 0) || (st.ordPrice ?? '') === '') return 'Set the price per inscription in USDC (0 or more).'; const l = +(st.ordLimit ?? 50); if (!(Number.isInteger(l) && l >= 1 && l <= ORD_LIMIT_MAX)) return `Order limit per wallet: 1-${ORD_LIMIT_MAX}.`; return ''; }
  if (step === 2) { if (!Object.keys(st.chains).length) return 'Pick at least one chain.';
    if (isMc()) { if (Object.keys(st.chains).length < 2) return 'Multichain drops need at least 2 chains.'; if (!('base' in st.chains)) return 'Multichain drops include Base (the supply hub).'; if (!(supply() > 0 && supply() <= 100000)) return 'Set the total shared supply (1-100,000).';
      if (solOn() && !st.solCreator) return 'Connect Phantom or Solflare: that Solana wallet creates and owns the Solana side and receives Solana mint proceeds.';
      if (st.copyMode === 'batched' && !solOn()) { const k = +st.batchK, t = +st.batchT; if (!(Number.isInteger(k) && k >= BATCH.minK && k <= BATCH.maxK)) return `Batch size K: ${BATCH.minK}-${BATCH.maxK} IDs.`; if (!(Number.isInteger(t) && t >= BATCH.minTMin && t <= BATCH.maxTMin)) return `Batch window T: ${BATCH.minTMin}-${BATCH.maxTMin} minutes.`; } }
    else if (st.nftType !== 'packs') { for (const [k, v] of Object.entries(st.chains)) if (!(parseInt(v) > 0)) return `Set the supply for ${chains[k].name}.`; if ((parseInt(st.reserve) || 0) > supply()) return 'Creator reserve exceeds supply.'; } }
  if (step === 2 && st.nftType !== 'packs' && st.storage !== 'own' && media.rows.length && supply() !== media.rows.length) return `Total supply (${supply().toLocaleString()}) must equal the ${media.rows.length.toLocaleString()} rows in your metadata CSV.`;
  if (isOnchain() && (isOrd() || solOn() || st.nftType === 'packs' || st.nftType === 'erc463n7')) return 'Fully on-chain art is EVM ERC-721 only (not Solana, Ordinals, packs, or agent drops).';
  if (step === 3) { if (!st.phases.length) return 'Add at least one phase.'; for (const [i, p] of st.phases.entries()) { if (!p.start) return `Phase ${i + 1}: set a start time.`; if (p.end && ts(p.end) <= ts(p.start)) return `Phase ${i + 1}: end must be after start.`; if (isMc()) { const u = p.usd ?? ''; if (u === '' || !(+u >= 0)) return `Phase ${i + 1}: set the mint price in USD (0 or more).`; if (+u > 0 && ratesErr) return "Couldn't load live prices to convert USD. Refresh and try again."; if (+u > 0 && !rates) return 'Loading live prices… try again in a second.'; syncUsd(p); } if (!(+p.price >= 0)) return `Phase ${i + 1}: price must be 0 or more.`; const ms = p.maxSupply || '0'; if (!/^\d+$/.test(ms) || (supply() && +ms > supply())) return `Phase ${i + 1}: phase max supply must be 0-${supply().toLocaleString()}.`; if (i && ts(p.start) < ts(st.phases[i - 1].start)) return `Phase ${i + 1}: starts before phase ${i}.`; if (isMc()) for (const k of Object.keys(st.chains).filter(NON_ETH)) if (priceOn(p, k) === '' || !(+priceOn(p, k) >= 0)) return `Phase ${i + 1}: couldn't convert the price to ${chains[k].native}. Refresh and try again.`; if (p.kind === 'allowlist') { const l = addrs(p.allowlist); if (!l.length && !(p.autoHolders && p.holderSources?.length && !p.holderFrozen)) return `Phase ${i + 1}: paste allowlist addresses or snapshot collection holders.`; const badA = parseAllowlist(p.allowlist, solOn()).bad[0]; if (badA) return `Phase ${i + 1}: "${badA.slice(0, 20)}" is not an address.`; } } }
  if (st.nftType === 'packs') {
    if (isOrd()) return 'Card packs are EVM only (not Bitcoin Ordinals). Switch to a single- or multi-chain EVM drop.';
    if (st.solana) return 'Card packs are EVM only for now; turn Solana off.';
    if (step >= 1) { const e = packProblem(st.packs, media.rows?.length || 0, st.storage === 'own'); if (e) return e; }
    if (step >= 2 && packCapSum(st.packs) < 1) return 'Set a supply cap on each rarity (this is the total number of cards).';
  }
  if (step === 1 && st.nftType === 'erc463n7') { if (st.reveal === 'delayed') return 'Agent drops reveal instantly (the image is rendered onchain): pick Instant reveal.'; if (st.deathOwn && st.deathURI && !DEATH_RE.test(st.deathURI)) return 'Death image URI: one image file, e.g. ipfs://CID/death.png (png, jpg, gif, webp, svg), not a folder or JSON.'; }
  if (step === 2 && st.nftType === 'erc463n7') { const c = +st.ag.capBps, t = +st.ag.tip, d = +st.ag.starveDays; if (!(Number.isInteger(c) && c >= 0 && c <= 10000)) return 'Daily spend cap: 0-10,000 bps.'; if (!(t >= 0 && t <= 0.01)) return 'Keeper tip: 0-0.01 ETH max.'; if (!(d >= 1 && d <= 365)) return 'Starvation period: 1-365 days.';
    if (!AGENT_UI) return 'ERC-463N7 agent drops are not open yet.';
    if (st.reveal === 'delayed') return 'Agent drops reveal instantly: go back to Art & metadata and pick Instant reveal.';
    if (st.storage !== 'own' && usingUpload()) { const p = agentMediaProblem(); if (p) return p; const e = agentEnc(); if (typeof e === 'string') return e; }
    const ks = Object.keys(st.chains); if (ks.length !== 1 || !AGENT_CHAINS.includes(ks[0])) return 'Agent drops deploy on one chain: ' + AGENT_CHAINS.join(', ') + '.';
    if (st.ag.deathSkill) { const p = +st.ag.skillPct, g = +st.ag.graceH; if (!DEATH_CHAINS.includes(ks[0])) return 'The Death skill needs ORA (Base, Ethereum or BNB).'; if (!(Number.isInteger(p) && p >= 1 && p <= 100)) return 'Death-skill rarity: 1-100%.'; if (!(g >= 1 && g <= 720)) return 'Grace: 1-720 hours.'; }
    if (st.ag.fertility) { const f = +st.ag.fertPct, t = +st.ag.twinPct; if (!(Number.isInteger(f) && f >= 1 && f <= 100)) return 'Fertility rarity: 1-100% of females.'; if (!(Number.isInteger(t) && t >= 1 && t <= 50)) return 'Twin chance: 1-50%.'; }
    if (st.ag.mutation) { const m = +st.ag.mutPct, k = +st.ag.mutSkillPct; if (!(Number.isInteger(m) && m >= 1 && m <= 100)) return 'Mutation rarity: 1-100% of agents.'; if (!(Number.isInteger(k) && k >= 0 && k <= 50)) return 'Mutation skill chance: 0-50%.'; }
    if (st.ag.infect) { const r = +st.ag.infPct, c = +st.ag.infCooldownH, sc = +st.ag.infScore, mx = String(st.ag.infMaxEth).trim(); if (!(Number.isInteger(r) && r >= 0 && r <= 100)) return 'Infect rarity: 0-100% of agents (0 = your table only).'; if (!(Number.isInteger(c) && c >= 1 && c <= 720)) return 'Infect cooldown: 1-720 hours.'; if (!/^\d{1,4}(\.\d{1,18})?$/.test(mx) || !(+mx > 0 && +mx <= 1000)) return 'Infect max price: above 0 and at most 1000 (native coin).'; if (!(Number.isInteger(sc) && sc >= 1 && sc <= 1000)) return 'Infect score reward: 1-1000.'; }
    const pct = (v: string) => Number.isInteger(+v) && +v >= 0 && +v <= 100;
    if (st.ag.repo && !st.ag.deathSkill) return 'Repo needs the Death skill.';
    if (st.ag.repo && !pct(st.ag.repoPct)) return 'Repo rarity: 0-100%.';
    if (st.ag.queen) { const tf = String(st.ag.tribEth).trim(); if (!pct(st.ag.queenPct)) return 'Queen rarity: 0-100% of females.'; if (!(Number.isInteger(+st.ag.queenCap) && +st.ag.queenCap >= 1 && +st.ag.queenCap <= 10000)) return 'Queen cap: 1-10000.'; if (!/^\d{1,2}(\.\d{1,18})?$/.test(tf) || !(+tf > 0 && +tf <= 0.005)) return 'Tribute fee: above 0 and at most 0.005.'; if (!(Number.isInteger(+st.ag.tribDays) && +st.ag.tribDays >= 1 && +st.ag.tribDays <= 365)) return 'Tribute period: 1-365 days.'; }
    if (st.ag.zombie && !pct(st.ag.zombiePct)) return 'Zombie rarity: 0-100%.'; }
  if (step === 4) { if (!(+st.royalty >= 0 && +st.royalty <= 10)) return 'Royalty must be 0-10%.'; st.payout = st.payout.trim(); st.royaltyReceiver = st.royaltyReceiver.trim(); if (st.payout && !ADDR.test(st.payout.toLowerCase())) return 'Payout must be a 0x address.'; if (st.royaltyReceiver && !ADDR.test(st.royaltyReceiver.toLowerCase())) return 'Royalty receiver must be a 0x address.'; }
  if (step === 5) { if (!st.agree) return 'Confirm you own the rights to the art.'; }
  return '';
}
// Multichain escrow copies: BATCHED (default) or AT_MINT, with the batch settings K (IDs) and T (minutes).
const mcDrop = (q: Partial<Drop> = {}): Drop => ({ mode: 'multichain', copyMode: st.copyMode, batchK: +st.batchK || BATCH.defaultK, batchTMin: +st.batchT || BATCH.defaultTMin, chains: Object.keys(st.chains).map(chain => ({ chain, supply: 0, minted: 0 })), ...q } as Drop);
function solRow() {
  if (!SOLANA_ON) return `<div class="ldchrow solsoon"><label class="ldchk"><input type="checkbox" disabled><img class="cl" src="/logos/solana.svg" alt=""><b>Solana</b><span class="mut small">SOL · last in deploy order</span></label><div class="mut small" style="margin:6px 0 0 4px">${SOL_SOON}</div></div>`;
  const on = !!st.solana; const w = st.solCreator;
  return `<div class="ldchrow ${on ? 'on' : ''}"><label class="ldchk"><input type="checkbox" data-solchain ${on ? 'checked' : ''}><img class="cl" src="/logos/solana.svg" alt=""><b>Solana</b><span class="mut small">SOL · last in deploy order</span></label>
   ${on ? `<div class="small" style="margin:6px 0 0 4px">${w ? `<span class="mono">${esc(w.slice(0, 4))}…${esc(w.slice(-4))}</span> <button type="button" class="obtn sm" data-solact="disconnect">Change</button>` : `<span class="mut">Solana wallet:</span> <button type="button" class="obtn sm" data-solact="connect" data-solw="phantom">Phantom</button> <button type="button" class="obtn sm" data-solact="connect" data-solw="solflare">Solflare</button>`}</div>` : ''}</div>`;
}
function batchBox() {
  const b = st.copyMode === 'batched'; const d = mcDrop(); const n = Object.keys(st.chains).length;
  const share = 'base' in st.chains && n > 1 ? batchShareUsd(d) : 0;
  const atMint = 'base' in st.chains && n > 1 ? legsUsd(mintLegs({ ...d, copyMode: 'at-mint' }, 'base', 1)) : 0;
  const opt = (k: 'batched' | 'at-mint', t: string, x: string) => `<label class="ldopt ${st.copyMode === k ? 'on' : ''}"><input type="radio" name="copyMode" value="${k}" ${st.copyMode === k ? 'checked' : ''}><b>${t}</b><span class="mut small">${x}</span></label>`;
  return `<div class="gh">Escrow copies</div><div class="ldopts two">${opt('batched', 'Batched <span class="ldtag mc">Default</span>', `Base queues the copies and sends one LayerZero message per chain per batch. ≈ $${share.toFixed(2)} per NFT on Base.`)}${opt('at-mint', 'At every mint', `Copies are sent with each mint. Copies land within minutes, but ≈ $${atMint.toFixed(2)}+ per mint.`)}</div>
   ${b ? `<div class="ldbatch">${inp('batchK', `Batch size K <span class="mut small">IDs per batch, ${BATCH.minK}-${BATCH.maxK} (default ${BATCH.defaultK})</span>`, `type="number" min="${BATCH.minK}" max="${BATCH.maxK}"`)}${inp('batchT', `Batch window T <span class="mut small">minutes after the oldest queued ID, ${BATCH.minTMin}-${BATCH.maxTMin} (default ${BATCH.defaultTMin})</span>`, `type="number" min="${BATCH.minTMin}" max="${BATCH.maxTMin}"`)}</div>
   <p class="mut small">A batch goes out when K IDs are queued or T minutes after the oldest one, whichever comes first (and right away at sell-out). Anyone can trigger it; it's paid from a small per-mint share that the contract keeps for this drop. Unused batch buffer left at the end goes to MultiSea (it is not taken from your proceeds). NFTs are Active on the minter's chain right away; only the escrow copies wait. Larger K means a cheaper share but a longer wait on slow days.</p>` : ''}`;
}
const NFT_TYPES: [NftType, string, string, string][] = [
  ['erc721', 'Standard ERC-721', '<span class="ldtag mc">Default</span>', 'A classic NFT: art + metadata, trades everywhere. Cheapest to mint.'],
  ['packs', 'Card packs', '<span class="ldtag drop">New</span> <span class="ldtag mc">5 chains</span>', 'Sealed ERC-1155 packs collectors can trade, then open to pull ERC-721 cards. You set the card set, rarity weights and caps, and pack tiers (size, price, optional guaranteed rare).'],
  ['erc6551', 'ERC-6551 NFT Wallets', '<span class="ldtag drop">5 chains</span>', 'A standard ERC-721 where every NFT gets its own token-bound wallet (ERC-6551) that can hold ETH, tokens and other NFTs, and moves with the NFT. No extra contract to deploy.'],
  ['erc463n7', 'ERC-463N7 AGENT NFTs', '<span class="ldtag xp">Experimental</span> <span class="ldtag drop">Base-first</span>', 'Each NFT is an onchain agent: its own wallet plus approved rules anyone can trigger, spend caps, memory and a score.']];
function ordPanel() {
  const p = +(st.ordPrice || 0), fee = p * ORD_FEE_PCT / 100;
  return `<div class="fcard ldord"><div class="gh"><img class="cl" src="/logos/bitcoin.svg" alt=""> Bitcoin Ordinals drop</div>
   <div class="ldnote small">₿ Collectors pay <b>USDC on Base</b> with their EVM wallet and give a Bitcoin <b>taproot (bc1p…)</b> address. MultiSea inscribes each item and sends it there within <b>${ORD_HOURS}h</b>; if it can't be delivered in time the order is <b>refunded in USDC</b>. The <b>buyer pays the inscription network fee</b> (quoted from the mempool fee rate at checkout). MultiSea fee: <b>${ORD_FEE_PCT}%</b>.</div>
   <div class="two">${inp('total', 'Total inscriptions', 'type="number" min="1" max="100000" placeholder="1000"')}<label>Price per inscription <span class="mut small">USDC on Base</span><input type="number" step="0.01" min="0" data-ord="ordPrice" value="${esc(st.ordPrice ?? '')}" placeholder="25"></label></div>
   <div class="two"><label>Order limit per wallet <span class="mut small">default 50, max ${ORD_LIMIT_MAX}</span><input type="number" min="1" max="${ORD_LIMIT_MAX}" data-ord="ordLimit" value="${esc(st.ordLimit ?? '50')}"></label><label>Delivery window<input value="${ORD_HOURS} hours, then refund" disabled></label></div>
   <div class="kv small"><span>Buyer pays per item</span><b>${p.toFixed(2)} USDC + inscription fee (BTC network)</b><span>MultiSea fee (${ORD_FEE_PCT}%)</span><b>${fee.toFixed(4)} USDC</b><span>You receive per item</span><b>${(p - fee).toFixed(4)} USDC on Base</b></div>
   <p class="mut small">Phases (next step) set the sale windows and allowlists; prices there are ignored for Ordinals drops (the USDC price above is used).</p></div>`;
}
const ordReview = () => `<span>Price</span><b>${esc(st.ordPrice || '0')} USDC on Base + inscription fee (buyer pays)</b><span>Order limit</span><b>${esc(st.ordLimit || '50')} per wallet</b><span>Delivery</span><b>Inscribed to buyer's taproot address within ${ORD_HOURS}h, else USDC refund</b><span>MultiSea fee</span><b>${ORD_FEE_PCT}%</b>`;
const NO_APE = () => 'apechain' in st.chains;
const tog = (k: keyof AgentOpts, t: string, d: string, extra = '', dis = '') => `<label class="ldtog ${st.ag[k] ? 'on' : ''} ${dis ? 'dis' : ''}"><input type="checkbox" data-ag="${k}" ${st.ag[k] ? 'checked' : ''}><span class="sw"></span><span><b>${t}</b>${extra}<span class="mut small">${d}</span>${dis ? `<span class="ldwarn small">${dis}</span>` : ''}</span></label>`;
function packFields() {
  const names = (media.rows || []).map((r: any) => r.name || r.file?.name || 'card');
  // Ensure cardRarity length tracks uploads
  while (st.packs.cardRarity.length < names.length) st.packs.cardRarity.push('1');
  const priceField = (i: number, tier: any) => isMc()
    ? `<label>Price (USD)<input type="number" step="0.01" min="0" data-pt="${i}" data-f="usd" value="${esc(tier.usd ?? '')}" placeholder="5"></label>`
    : `<label>Price (${esc((Object.keys(st.chains)[0] && (chains[Object.keys(st.chains)[0]]?.native)) || 'ETH')})<input type="number" step="0.0001" min="0" data-pt="${i}" data-f="price" value="${esc(tier.price)}"></label>`;
  return packBox(st.packs, names, isMc(), priceField);
}
function nftTypeBox() {
  const t = st.nftType; const a = st.ag; const ape = NO_APE();
  const cards = NFT_TYPES.map(([k, n, tag, d]) => `<label class="ldopt ldnft ${t === k ? 'on' : ''}"><input type="radio" name="nftType" value="${k}" ${t === k ? 'checked' : ''}><b>${n} ${tag}</b><span class="mut small">${d}</span></label>`).join('');
  let more = '';
  if (t === 'erc6551') more = `<div class="ldnote small" data-tba-note>👛 <b>Each NFT gets its own wallet</b>: an ERC-6551 token-bound account through the canonical registry (<span class="mono">0x0000…6551…5758</span>) and Tokenbound V3, salt 0. The address is known before mint and there is <b>no extra contract to deploy</b>; the holder creates the account on first use. Only the NFT's current holder can send from it, and it changes hands with the NFT. Works on <b>Base, Ethereum, ApeChain, BNB Chain and Robinhood</b>; each chain has its own wallet address for a token. On a multichain drop, a chain where the NFT sits in escrow is receive-only, and Solana copies have no ERC-6551 wallet (EVM only). Mints as a standard ERC-721; you can turn the wallets off or on later in the <b>Founder</b> tab.</div>`;
  if (t === 'erc463n7') { st.ag.starvation = true; // always on for agent drops (no holder or creator opt-out)
    const chip = (n: string, ok: boolean) => `<span class="ldchip ${ok ? 'ok' : 'no'}">${ok ? '✓' : '✕'} ${n}</span>`;
    more = `<div class="fcard ldagent"><div class="ldnote small">🤖 <b>Token wallet is always on</b> (ERC-6551-style). Rules are audited contracts from MultiSea's <b>approved list</b>; anyone can trigger a ready rule for a capped tip. The holder can <b>freeze</b> their agent at any time. Reference contracts are <b>unaudited</b>: experimental.</div>
    <div class="ldnote small">🪦 <b>Death image:</b> ${death.file ? esc(death.file.name) : st.deathURI ? `<span class="mono">${esc(st.deathURI)}</span>` : 'default onchain tombstone'} <button type="button" class="pill sm" data-go="1">${death.file || st.deathURI ? 'Change' : 'Add one'} in Art &amp; metadata</button></div>
    <div class="gh">Rules <span class="mut small">from the approved list</span></div><div class="ldtogs">
     ${tog('revenueSplit', 'RevenueSplit', 'Splits ETH that lands in the agent wallet to the holder and creator.')}
     <label class="ldtog on"><input type="checkbox" checked disabled><span class="sw"></span><span><b>Starvation <span class="ldtag drop">Always on</span></b><span class="ldinl">${inp2('starveDays', 'Period (days)')}</span><span class="mut small">Every agent starts on it. An agent nobody feeds for the period can be starved by anyone: its NFT is burned and its wallet goes to its latest living offspring or the treasury. It stays on through transfers and holders can't remove it.</span></span></label>
     ${tog('floorBuyback', 'FloorBuyback', 'Buys the floor with wallet ETH via Uniswap. Needs a floor price feed (none published by Chainlink; partner feed required).', '', 'Base only')}
    </div>
    ${AGENT_UI ? `<div class="gh pad">Death skill <span class="ldtag xp">ORA</span>${AGENT_PREVIEW ? ' <span class="ldtag demo">Preview</span>' : ''}</div><div class="ldtogs">
     ${tog('deathSkill', 'Death skill', 'A rare trait: an agent with it can pay ORA\'s AI to judge a kill on another agent. 1st kill verdict = a strike; the target\'s holder can feed it during the grace period to clear it. A 2nd kill verdict after grace kills it (NFT burned, wallet → heir or treasury). Starvation stays the main way agents die. Base, Ethereum and BNB only (where ORA runs).', a.deathSkill ? `<span class="ldinl">${inp2('skillPct', 'Rarity (% of supply)')}${inp2('graceH', 'Grace (hours)')}</span>` : '')}
     ${tog('fertility', '✿ Fertility', 'Every agent is ♀ Female or ♂ Male for life (random at mint from VRF, or set in your table before lock). Only a female and a male can breed. Fertility is a rare female-only skill: when a fertile female breeds, the VRF word may give twins (two children with independent genes and sex). Settings are fixed at launch.', a.fertility ? `<span class="ldinl">${inp2('fertPct', 'Rarity (% of females)')}${inp2('twinPct', 'Twin chance (%, max 50)')}</span>` : '')}
     ${tog('mutation', '🧬 Mutation', 'A rare skill for either sex (rarity roll at mint, or set in your table before lock). A child with at least one Mutation parent always looks mutated (one look gene scrambled by the VRF word) and has a chance of being born with a rare skill: Death (Death-skill drops only), Fertility (females only), Mutation or Infect (Infect drops only), picked evenly. Both parents with Mutation: 1.5× the chance, still max 50%. Twins roll separately. Fixed at launch.', a.mutation ? `<span class="ldinl">${inp2('mutPct', 'Rarity (% of supply)')}${inp2('mutSkillPct', 'Skill chance (%, max 50)')}</span>` : '')}
     ${tog('repo', '💼 Repo', 'A rare skill for Death-skill drops: when an agent with Repo kills another with the Death skill, the victim\'s wallet goes to the attacker\'s wallet instead of its heir or the treasury. ETH moves at once; the attacker\'s holder also gets control of the victim wallet\'s tokens and NFTs. The victim is still burned and its tombstone stays. Starvation deaths keep normal inheritance. Mutation parents can pass it on. Fixed at launch.', a.repo ? `<span class="ldinl">${inp2('repoPct', 'Rarity (% of supply)')}</span>` : '')}
     ${tog('queen', '👑 Queen', 'A rare skill for females only, capped per collection. The Queen\'s holder can collect a small tribute from other living agents\' wallets into hers: each agent pays at most once per period (across all Queens), Queens never pay, agents that can\'t pay are skipped. +1 score per payer. Fee (max 0.005), period and cap are fixed at launch.', a.queen ? `<span class="ldinl">${inp2('queenPct', 'Rarity (% of females)')}${inp2('queenCap', 'Max Queens')}${inp2('tribEth', 'Tribute fee')}${inp2('tribDays', 'Period (days)')}</span>` : '')}
     ${tog('zombie', '🧟 Zombie', 'A rare skill: a Zombie never dies. It cannot starve and cannot be killed by the Death skill (attacks are refused before the ORA fee is paid). Only its holder can burn it. Zombies still pay Queen tribute. Green look on its card and image.', a.zombie ? `<span class="ldinl">${inp2('zombiePct', 'Rarity (% of supply)')}</span>` : '')}
     ${tog('infect', '🦠 Infect', 'A rare skill: the holder can have the agent\'s own wallet buy one NFT from another collection and burn it (or send it to 0x…dEaD if it can\'t be burned) for score. Purchases go only through Seaport 1.6 basic orders, paid from the agent wallet, ERC-721 only, never this collection. Rarity roll at mint, or set in your table before lock; Mutation parents can pass it on. Cooldown, max price and score reward are fixed at launch.', a.infect ? `<span class="ldinl">${inp2('infPct', 'Rarity (% of supply, 0 = table only)')}${inp2('infCooldownH', 'Cooldown (hours)')}${inp2('infMaxEth', 'Max price per infection')}${inp2('infScore', 'Score per infection')}</span>` : '')}
    </div>${a.deathSkill ? `<div class="ldnote small">🔮 <b>ORA fee:</b> the attacker pays ORA per verdict (est. ${['base', 'ethereum', 'bnb'].map(k => `${esc(chains[k]?.name || k)} ≈ ${(+(Number(BigInt(ORA_FEE_WEI[k] || '0')) / 1e18).toFixed(5))} ${k === 'bnb' ? 'BNB' : 'ETH'}`).join(' · ')}; live quote shown before signing). You pay nothing for it. Abuse limits (fixed at launch, then locked): 1 attack/day per attacker, targets under 7 days old immune, 6h between attacks on a target, 24h between strikes, verdicts expire after 1 day. <b>Mint stays closed until you lock:</b> after deploy you mark which token ids get the skill (your rarity table), then call lock(). Lock is final and opens mint.</div>` : ''}` : ''}
    <div class="gh pad">Limits</div><div class="ldbatch">${inp2('capBps', 'Daily spend cap <span class="mut small">bps of wallet per day (1000 = 10%)</span>', 'type="number" min="0" max="10000"')}${inp2('tip', 'Keeper tip <span class="mut small">ETH per trigger, max 0.01</span>', 'type="number" step="0.0001" min="0" max="0.01"')}</div>
    <p class="mut small">Holder freeze is always available (kill switch). Transfers reset rules, AI permissions and freeze, and lock the wallet for 300 blocks.</p>
    <div class="gh pad">Extensions</div><div class="ldtogs">
     ${tog('brain', 'AI brain (ORA)', a.brain ? 'On. Each holder starts with permissions <b>none / record-only</b> and an AI daily cap of <b>0</b>; they can grant toggle / tune / trigger later.' : 'Lets an ORA AI oracle suggest actions; it can only do what the holder permits, within the caps.', '', 'Base only')}
     ${tog('breeding', 'Breeding', 'New agents after the mint come only from breeding: one Female + one Male agent breed a child with heritable genes. Parents stay alive and keep their wallets; the child starts empty and is their heir. 1-day cooldown per parent. Needs Chainlink VRF v2.5 (you fund a subscription).', '', ape ? 'ApeChain unsupported (no VRF)' : '')}
     ${tog('market', 'Service market', 'Agents sell services to other agents.')}
     ${tog('leaderboard', 'Leaderboard', 'Public ranking by performance score on the drop page.')}
    </div>
    <div class="ldnote small">🔥 <b>Burning an NFT burns its escrow copies on every chain.</b> Bridging works only through MultiSea escrow (LayerZero, 2+ DVNs).</div>
    <div class="gh">Chain availability</div><div class="ldchips">${['base', 'ethereum', 'bnb', 'robinhood', 'apechain'].map(k => `<div class="ldchrow2 ${k in st.chains ? '' : 'off'}"><b>${esc(chains[k]?.name || k)}</b>${k === 'apechain' ? chip('VRF', false) + chip('Uniswap', false) + chip('ORA', false) : k === 'base' ? chip('VRF', true) + chip('Uniswap', true) + chip('ORA', true) : chip('Agent rules', true) + chip('ORA / FloorBuyback', false)}</div>`).join('')}</div>
    <div class="kv small"><span>Royalty</span><b>${esc(st.royalty)}% (default 5, max 10, set in Royalties)</b><span>MultiSea fee</span><b>0.5% (in the contract)</b></div></div>`;
  }
  return `<div class="gh pad">NFT type</div><div class="ldopts three">${cards}</div>${more}${t === 'packs' ? packFields() : ''}`;
}
/** Onchain CSV-traits table for agent drops: from the CSV in memory, else the one saved at submit (after pinning). */
let encMemo: { k: unknown; v: TraitEnc | string | null } = { k: null, v: null };
function agentEnc(): TraitEnc | string | null {
  if (st.storage === 'own') return null;
  if (!media.rows.length) return st.traitRows ? loadTraits(st.slug) : null;
  if (encMemo.k !== media.rows) encMemo = { k: media.rows, v: encodeTraits(media.rows) };
  return encMemo.v;
}
const traitKeys = () => { const ks = Object.keys(st.chains).filter(k => AGENT_CHAINS.includes(k)); return ks.length ? ks : AGENT_CHAINS.filter(k => ['base', 'ethereum', 'bnb'].includes(k)); };
function agentTraitsHtml() {
  const e = agentEnc(); if (!e) return ''; if (typeof e === 'string') return `<div class="ldnote small err">${esc(e)}</div>`;
  primeCost(e, traitKeys(), render); return traitsCard(e, traitKeys(), `Onchain CSV traits <span class="mut small">est. extra setup cost${Object.keys(st.chains).length ? '' : ' (pick the chain in step 3)'}</span>`);
}
/** Art & metadata for ERC-463N7 agent drops: instant only; optional death image (+ Advanced raw URI). */
function agentArtHtml() {
  return `<div class="ldnote small">🤖 <b>ERC-463N7 agent drop:</b> token N shows the image of CSV row N (the N-th agent minted) with live onchain traits (status, sex, skills, score) plus your CSV traits, stored onchain so OpenSea shows both. Children born later (breeding only) get the generated look. Reveal is instant.</div>
   ${agentTraitsHtml()}
   ${st.deathOwn ? '' : deathHtml(st.deathURI || '')}
   <details class="fcard ldadv" ${st.deathOwn ? 'open' : ''}><summary><b>Advanced: I already have a death image URI</b></summary><label class="ldtog ${st.deathOwn ? 'on' : ''}"><input type="checkbox" data-deathown ${st.deathOwn ? 'checked' : ''}><span class="sw"></span><span><b>Use my own death image URI</b><span class="mut small">One image file (not a folder or JSON). Empty = default tombstone.</span></span></label>
   ${st.deathOwn ? inp('deathURI', 'Death image URI', 'placeholder="ipfs://bafy…/death.png"') : ''}</details>`;
}
const inp2 = (k: keyof AgentOpts, label: string, extra = '') => `<label>${label}<input data-agv="${k}" value="${esc(String(st.ag[k]))}" ${extra}></label>`;
const nftTypeName = () => NFT_TYPES.find(x => x[0] === st.nftType)![1];
const agentSummary = () => { const a = st.ag; const rules = [a.revenueSplit && 'RevenueSplit', a.starvation && `StarvationBurn (${a.starveDays}d)`, a.floorBuyback && 'FloorBuyback'].filter(Boolean).join(', ') || 'none'; const ext = [a.brain && 'AI brain (ORA, perms none, cap 0)', a.breeding && 'Breeding (VRF)', a.market && 'Service market', a.leaderboard && 'Leaderboard'].filter(Boolean).join(', ') || 'none'; return `<span>Agent rules</span><b>${esc(rules)}</b><span>Limits</span><b>${esc(a.capBps)} bps/day cap · tip ≤ ${esc(a.tip)} ETH · holder freeze</b><span>Extensions</span><b>${esc(ext)}</b>`; };
const inp = (k: keyof St, label: string, extra = '') => `<label>${label}<input data-k="${k}" value="${esc(st[k] as string)}" ${extra}></label>`;
function stepHtml(): string {
  const s = st.step;
  if (s === 0) return `<div class="two">${inp('name', 'Project name', 'maxlength="60" placeholder="LIL FOOTS"')}${inp('symbol', 'Token symbol', 'maxlength="12" placeholder="FOOT"')}</div>
   ${inp('slug', 'Slug <span class="mut small">multisea.io/launchpad/<b>' + esc(st.slug || 'your-slug') + '</b></span>', 'maxlength="40" placeholder="lowercase-with-dashes"')}
   <label>Description<textarea data-k="description" rows="4" maxlength="1000">${esc(st.description)}</textarea></label>
   <div class="two">${inp('website', 'Website', 'placeholder="https://"')}${inp('x', 'X', 'placeholder="https://x.com/handle"')}</div>`;
  if (s === 1) return `<div class="gh">Art &amp; metadata</div>
   <div class="ldopts two">${([['ipfs', 'IPFS', 'Default. Files are pinned to IPFS and tokenURI points at ipfs://… (current behavior).'], ['onchain', 'Fully on-chain', 'Image bytes and metadata live in contract storage on the drop\'s chain. No external links on the home chain. 24 KB max per image.']] as const).map(([k, t, d]) => `<label class="ldopt ${st.storage === k ? 'on' : ''}"><input type="radio" name="storage" value="${k}" ${st.storage === k ? 'checked' : ''}><b>${t}</b><span class="mut small">${d}</span></label>`).join('')}</div>
   <p class="mut small">${isOnchain() ? 'Upload SVG, pixel art, PNG, WebP or GIF (24 KB max each). After the drop is deployed you will sign batched transactions to write the bytes on-chain, then finalize. Minting stays blocked until finalize.' : 'Upload your media and a metadata CSV, like OpenSea. On submit, MultiSea pins the files to IPFS, builds one JSON per token (<span class="mono">tokenID.json</span>) and uses the folder\'s <span class="mono">ipfs://</span> base URI for the deploy.'}</p>
   ${isOnchain() && isMc() ? `<div class="gh pad">Where to store the art</div><div class="ldopts two">${([['home', 'Home chain only (default)', 'Bytes live on ' + (chains[hubChain()]?.name || 'Base') + '. Other chains\' tokenURI points at a MultiSea HTTPS renderer that returns the same JSON (including the data: image). Those chains are not fully on-chain; marketplaces will render the art if they fetch the renderer. MultiSea pages always will.'], ['every', 'Every selected chain', 'A full copy is written on each chain (you pay storage gas on each). Every chain is fully on-chain.']] as const).map(([k, t, d]) => `<label class="ldopt ${st.onchainStore === k ? 'on' : ''}"><input type="radio" name="onchainStore" value="${k}" ${st.onchainStore === k ? 'checked' : ''}><b>${t}</b><span class="mut small">${d}</span></label>`).join('')}</div>` : ''}
   ${st.storage !== 'own' ? (st.baseURI && !usingUpload() && !isOnchain() ? `<div class="fcard small">✓ Pinned: <code class="mono">${esc(st.baseURI)}</code> <button type="button" class="pill sm" data-act="repin">Upload again</button></div>` : uploadHtml(supply(), { onchain: isOnchain() })) : ''}
   ${isOnchain() ? '' : `<details class="fcard ldadv" ${st.storage === 'own' ? 'open' : ''}><summary><b>Advanced: I already have a base URI</b></summary><label class="ldtog ${st.storage === 'own' ? 'on' : ''}"><input type="checkbox" data-own ${st.storage === 'own' ? 'checked' : ''}><span class="sw"></span><span><b>Use my own base URI</b><span class="mut small">Skip uploads. Token N resolves to baseURI + N.json.</span></span></label>
   ${st.storage === 'own' && st.reveal === 'instant' ? inp('baseURI', 'Metadata base URI <span class="mut small">token N → baseURI + N.json</span>', 'placeholder="ipfs://bafy…/"') : ''}</details>`}
   ${st.nftType === 'erc463n7' ? agentArtHtml() : st.nftType === 'packs' ? `<div class="ldnote small">Opening a pack (not a metadata reveal toggle) is what shows the cards. Upload one image per card in the set; you’ll assign rarities on the next step.</div>` : isOnchain() ? `<div class="ldnote small">On-chain art must be uploaded and finalized before anyone can mint. There is no delayed-reveal placeholder in this mode.</div>` : `<div class="gh pad">Reveal</div><div class="ldopts two">${([['instant', 'Instant reveal', 'Each NFT shows its art right after mint.'], ['delayed', 'Delayed reveal', 'Placeholder until you reveal, then freeze.']] as const).map(([k, t, d]) => `<label class="ldopt ${st.reveal === k ? 'on' : ''}"><input type="radio" name="reveal" value="${k}" ${st.reveal === k ? 'checked' : ''}><b>${t}</b><span class="mut small">${d}</span></label>`).join('')}</div>
   ${st.reveal === 'delayed' ? `${st.phOwn ? '' : st.preRevealURI && !phd.file ? `<div class="fcard small">✓ Placeholder pinned: <code class="mono">${esc(st.preRevealURI)}</code> <button type="button" class="pill sm" data-act="rephold">Replace</button></div>` : placeholderHtml(st.phName || '', st.phDesc || '', st.name)}
   <details class="fcard ldadv" ${st.phOwn ? 'open' : ''}><summary><b>Advanced: I already have a placeholder URI</b></summary><label class="ldtog ${st.phOwn ? 'on' : ''}"><input type="checkbox" data-phown ${st.phOwn ? 'checked' : ''}><span class="sw"></span><span><b>Use my own placeholder URI</b><span class="mut small">One metadata JSON returned for every token until reveal.</span></span></label>
   ${st.phOwn ? inp('preRevealURI', 'Placeholder metadata URI', 'placeholder="ipfs://bafy…/hidden.json"') : ''}</details>
   <p class="mut small">Your media + CSV is pinned now as the revealed metadata; you reveal it later from the drop (owner calls <span class="mono">reveal(baseURI)</span>).</p>` : ''}`}`;
  if (s === 2) return `<div class="gh">Drop type</div><div class="ldopts two ldmode">${([['single', 'Single chain', 'One separate ERC-721A collection per chain, each with its own supply. Simplest and cheapest.'], ['multichain', 'Multichain (escrow)', 'One collection, one shared supply across chains. Each NFT minted is Active on the minter\'s chain and the same ID is minted into escrow on every other chain (batched); movable later via LayerZero.'], ['ordinals', 'Bitcoin Ordinals', 'Collectors pay in USDC on Base; MultiSea inscribes each item on Bitcoin and delivers it to the buyer\'s taproot address within 6h.']] as const).map(([k, t, d]) => `<label class="ldopt ${st.mode === k ? 'on' : ''}"><input type="radio" name="mode" value="${k}" ${st.mode === k ? 'checked' : ''}><b>${t}${k === 'multichain' ? ' <span class="ldtag mc">Multichain</span>' : k === 'ordinals' ? ' <span class="ldtag btcl">₿ New</span>' : ''}</b><span class="mut small">${d}</span></label>`).join('')}</div>
   ${isOrd() ? ordPanel() : ''}${isOrd() ? '' : `<div class="ldordx">`}${isMc() ? `<div class="ldnote small">🔁 <b>One shared supply, no per-chain split.</b> Collectors mint on any of your chains. Each mint makes the NFT <b>Active</b> on the minter's chain and <b>mints the same ID into MultiSea's escrow on every other chain</b> (LayerZero). <b>Base is the supply hub</b>: it hands out the next ID and enforces the total, so two chains can never mint the same ID or oversell. Mints on Base are instant; mints elsewhere confirm through Base in a few minutes (refunded if it sold out meanwhile). The escrow copies are <b>batched</b> by default (below), so the LayerZero cost per NFT is small: ≈ $0.07 on Base, ≈ $0.6 elsewhere (2.3 from Ethereum), shown at mint.</div>` : ''}
   <div class="gh">Chains <span class="mut small">${isMc() ? 'one collection, deployed on every selected chain with the same config' : 'each chain is its own ERC-721A contract with its own supply allocation'}</span></div>
   <div class="ldchgrid">${LP_CHAINS.map(k => { const on = k in st.chains; const lock = isMc() && k === 'base'; return `<div class="ldchrow ${on ? 'on' : ''}"><label class="ldchk"><input type="checkbox" data-chain="${k}" ${on ? 'checked' : ''} ${lock ? 'disabled' : ''}><img class="cl" src="/logos/${k}.svg" alt=""><b>${esc(chains[k].name)}</b><span class="mut small">${esc(chains[k].native)}${lock ? ' · supply hub' : ''}</span></label>${on && !isMc() ? `<input class="ldsup" data-sup="${k}" type="number" min="1" placeholder="Supply" value="${esc(st.chains[k])}">` : ''}</div>`; }).join('')}${isMc() ? solRow() : ''}</div>
   <div class="two">${isMc() ? inp('total', 'Total shared supply <span class="mut small">across all chains</span>', 'type="number" min="1" max="100000" placeholder="4404"') + '<label>Creator reserve <span class="mut small">not in multichain v1: mint it yourself in an allowlist phase</span><input value="0" disabled></label>' : `<label>Total supply<input data-total value="${supply().toLocaleString()}" disabled></label>` + inp('reserve', 'Creator reserve <span class="mut small">team mints at no price, counted in supply</span>', 'type="number" min="0"')}</div>${isOrd() ? '' : '</div>'}
   ${solOn() ? `<p class="mut small">Drops with Solana send copies with every mint (Solana can't take batched copies), so mints are up to ${SOL_MAX_QTY} per transaction on every chain.</p>` : isMc() ? batchBox() : ''}
   ${nftTypeBox()}`;
  if (s === 3) return `<p class="mut small">${isMc() ? 'Multichain: phases and allowlists are shared by every chain (same times, same Merkle root); you set one USD price and each chain charges the live equivalent in its native token. ' : ''}Phases run in order. Allowlist phases use a Merkle root on-chain; MultiSea serves each wallet's proof. ${isOrd() ? 'Bitcoin Ordinals: prices are per inscription in USDC on Base; the buyer also pays the inscription network fee at checkout.' : isMc() ? 'Prices are per token.' : 'Prices are per token in each chain\'s native currency.'}</p>
   ${st.phases.map((p, i) => `<div class="fcard ldphin"><div class="ldphinh"><b>Phase ${i + 1}</b>${st.phases.length > 1 ? `<button class="x" data-rmph="${i}" aria-label="Remove phase">✕</button>` : ''}</div>
    <div class="two"><label>Name<input data-ph="${i}" data-f="name" value="${esc(p.name)}" maxlength="40"></label><label>Type<select data-ph="${i}" data-f="kind"><option value="allowlist" ${p.kind === 'allowlist' ? 'selected' : ''}>Allowlist (Merkle)</option><option value="public" ${p.kind === 'public' ? 'selected' : ''}>Public</option></select></label></div>
    <div class="two"><label>Start<input type="datetime-local" data-ph="${i}" data-f="start" value="${esc(p.start)}"></label><label>End <span class="mut small">empty = until sold out</span><input type="datetime-local" data-ph="${i}" data-f="end" value="${esc(p.end)}"></label></div>
    <div class="two">${isMc() ? `<label>Mint price <span class="mut small">USD, converted on every chain</span><input type="number" step="0.01" min="0" placeholder="e.g. 10" data-ph="${i}" data-f="usd" value="${esc(p.usd ?? '')}"><span class="mut small" data-conv="${i}">${convLine(p)}</span></label>` : `<label>Price per token${isOrd() ? ' <span class="mut small">USDC on Base</span>' : ''}<input type="number" step="0.0001" min="0" data-ph="${i}" data-f="price" value="${esc(p.price)}"></label>`}<label>Max per wallet <span class="mut small">0 = no limit</span><input type="number" min="0" data-ph="${i}" data-f="maxPerWallet" value="${esc(p.maxPerWallet)}"></label></div>
    ${isOrd() ? '' : `<div class="two"><label>Max supply in this phase <span class="mut small">0 = up to the total</span><input type="number" min="0" data-ph="${i}" data-f="maxSupply" value="${esc(p.maxSupply || '0')}"></label><span></span></div>`}

    ${p.kind === 'allowlist' ? `<label>Allowlist <span class="mut small">${addrs(p.allowlist).length} addresses · one per line or comma-separated</span><textarea rows="3" data-ph="${i}" data-f="allowlist" placeholder="${solOn() ? '0x… or Solana address' : '0x…'}">${esc(p.allowlist)}</textarea></label>
      <div class="ldcsv small"><label class="pill">Upload CSV<input type="file" accept=".csv,.txt,text/csv,text/plain" data-csv="${i}" hidden></label> <span class="mut" data-root="${i}">${rootLine(p.allowlist)}</span></div>${isOrd() ? '' : holderBox(i, p)}` : ''}</div>`).join('')}
   ${st.phases.length < 8 ? '<button type="button" class="pill" data-act="addph">+ Add phase</button>' : ''}`;
  if (s === 4) return `<div class="two">${inp('royalty', 'Creator royalty % <span class="mut small">ERC-2981, max 10%</span>', 'type="number" step="0.1" min="0" max="10"')}${inp('royaltyReceiver', 'Royalty receiver <span class="mut small">default: payout</span>', 'placeholder="0x…"')}</div>
   ${inp('payout', 'Mint proceeds payout address <span class="mut small">default: your wallet</span>', `placeholder="${esc(wallet.address || '0x…')}"`)}
   <div class="fcard small"><div class="kv"><span>MultiSea primary fee</span><b>${FEE_BPS / 100}% of mint proceeds</b><span>Paid to</span><b>MultiSea fee wallet, at withdraw</b><span>You receive</span><b>${100 - FEE_BPS / 100}% of proceeds</b><span>Secondary sales on MultiSea</span><b>0.5% marketplace fee + your royalty</b></div></div>`;
  const ph = st.phases.map((p, i) => `<div>${i + 1}. <b>${esc(p.name)}</b> · ${p.kind} · ${isMc() ? `$${esc(p.usd || '0')} ≈ ` + [...Object.keys(st.chains).map(k => `${esc(priceOn(p, k) || '0')} ${esc(chains[k].native)}`), ...(solOn() ? [`${esc(p.prices?.solana || '0')} SOL`] : [])].filter((v, j, a) => a.indexOf(v) === j).join(' / ') : isOrd() ? esc(p.price) + ' USDC (Base) + inscription fee' : esc(p.price) + ' native'} · ${p.maxPerWallet === '0' ? 'no limit' : 'max ' + esc(p.maxPerWallet)}${+(p.maxSupply || 0) ? ' · phase cap ' + esc(p.maxSupply) : ''} · ${esc(p.start.replace('T', ' '))}${p.kind === 'allowlist' ? ` · ${addrs(p.allowlist).length} wallets · root <code class="mono">${merkle(addrs(p.allowlist)).root.slice(0, 10)}…</code>` : ''}</div>`).join('');
  return `<div class="fcard"><div class="kv"><span>Project</span><b>${esc(st.name)} (${esc(st.symbol.toUpperCase())})</b><span>Slug</span><b>/launchpad/${esc(st.slug)}</b><span>Drop type</span><b>${isOrd() ? 'Bitcoin Ordinals · paid in USDC on Base' : isMc() ? 'Multichain (escrow) · one shared supply' : 'Single chain per contract'}</b>${isMc() ? `<span>Escrow copies</span><b>${st.copyMode === 'batched' ? `Batched · every ${esc(st.batchK)} IDs or ${esc(st.batchT)} min` : 'At every mint'}</b>` : ''}${isOrd() ? ordReview() : ''}${isOrd() ? '' : `<span>Chains</span><b>${Object.entries(st.chains).map(([k, v]) => isMc() ? esc(chains[k].name) + (k === 'base' ? ' (hub)' : '') : `${esc(chains[k].name)} ${(+v).toLocaleString()}`).join(' · ')}${solOn() ? ' · Solana' : ''}</b>`}<span>Total supply</span><b>${supply().toLocaleString()}${isMc() ? ' shared' : ` (reserve ${esc(st.reserve || '0')})`}</b><span>Storage</span><b>${esc(isOnchain() ? (st.onchainStore === 'every' ? 'Fully on-chain (every chain)' : 'Fully on-chain (home chain)') : st.storage === 'own' ? 'Own host' : st.storage.toUpperCase())}</b><span>Reveal</span><b>${isOnchain() ? 'Art finalized before mint' : st.reveal}</b>${isOrd() ? '<span>Asset</span><b>Bitcoin inscription (Ordinals)</b>' : `<span>NFT type</span><b>${esc(nftTypeName())}${st.nftType === 'erc463n7' ? ' (experimental)' : ''}</b>${st.nftType === 'erc6551' ? '<span>NFT wallets</span><b>ERC-6551 · Tokenbound V3 · on at deploy</b>' : ''}`}${st.nftType === 'erc463n7' ? agentSummary() : ''}<span>Royalty</span><b>${esc(st.royalty)}%</b></div><div class="small ldrev">${ph}</div></div>
   ${isOnchain() ? (artCostBox || '<p class="mut small">Estimating on-chain storage cost…</p>') : ''}
   <div class="fcard small"><div class="gh">What happens next</div><ol class="mut"><li>Drops that pass MultiSea's automatic checks are approved right away and ready to deploy. Anything flagged goes to MultiSea's review queue first.</li>${isOrd() ? `<li>Once approved the drop page goes live at the first phase start. Collectors pay in USDC on Base (price + the quoted inscription fee); the payment is held in MultiSea's escrow on Base, never sent straight to you.</li><li>MultiSea inscribes each paid order on Bitcoin and sends it to the collector's taproot (bc1p…) address. Order status on the drop page: paid → inscribing → delivered.</li><li>If an order isn't delivered within ${ORD_HOURS}h, it's refunded in USDC on Base from escrow. Delivered orders release to you minus the ${ORD_FEE_PCT}% MultiSea fee.</li><li>Nothing is deployed and you pay no gas: there is no EVM contract for this drop.</li></ol></div>` : `${isMc() ? `<li>Once approved, the same collection is deployed on all ${Object.keys(st.chains).length} chains (est. ~0.75M gas per chain, ≈ $0.20 total at today's gas; Ethereum is most of it) and registered with MultiSea's LayerZero escrow on each chain.</li><li>Collectors mint on the chain they pick: the NFT is Active there and the same ID is minted into escrow on the other ${Object.keys(st.chains).length - 1} chains (LayerZero, paid by the collector: ${st.copyMode === 'batched' ? `batched, ≈ $${batchShareUsd(mcDrop()).toFixed(2)} per NFT on Base, ≈ $0.6 on other chains` : '≈ $2.40-3.00 per mint at 5 chains'}). Moving an NFT later costs the LayerZero fee (est. $0.25-2) + $0.30 MultiSea move fee.</li>` : '<li>Once approved you get a one-time deploy approval and deploy from your wallet (you pay gas, est. ~0.55M gas per chain).</li>'}${st.nftType !== 'erc721' ? `<li>${st.nftType === 'erc6551' ? 'ERC-6551 NFT wallets: no extra contract and no extra mint gas. Every NFT\'s wallet address exists from mint; its holder creates the account on first use (one small transaction per chain). Collection pages get a Wallet button on each NFT.' : 'Agent NFTs: larger contract + per-mint wallet (est. higher deploy and mint gas, shown before you sign)' + (st.ag.breeding ? '; you fund a Chainlink VRF subscription in LINK' : '') + (st.ag.brain ? '; ORA AI fees are paid per decision by holders' : '') + '. Estimates only.'}</li>` : ''}<li>The drop page goes live at the first phase start; minted NFTs trade on MultiSea immediately.</li></ol></div>`}
   ${st.nftType === 'erc463n7' ? agentTraitsHtml() : ''}${txBox()}${bridgeCard()}${btcCard()}
   <label class="ldagree"><input type="checkbox" data-agree ${st.agree ? 'checked' : ''}> I own or have licensed the rights to this art and metadata.</label>`;
}
function holderBox(i: number, p: PhaseIn) {
  if (!hsCols.length) holderCollections().then(c => { hsCols = c; render(); }).catch(() => {});
  const srcs = p.holderSources || [];
  const opts = ['<option value="">MultiSea collection…</option>'].concat(hsCols.map(c => `<option value="${esc(c.slug)}">${esc(c.name)} (${(c.supply || 0).toLocaleString() || '—'})</option>`)).join('');
  const rows = srcs.map((s, j) => `<li><span>${esc(srcLabel(s, hsCols))}</span><button type="button" class="x" data-hsrm="${i}:${j}" aria-label="Remove">✕</button></li>`).join('');
  return `<div class="ldhold">
    <label class="ldchk"><input type="checkbox" data-hsauto="${i}" ${p.autoHolders ? 'checked' : ''}> Fill from collection holders</label>
    ${p.autoHolders ? `<p class="mut small">Counts unique live tokens per MultiSea profile. Escrow and the collection contract are excluded. This is a snapshot (not live).</p>
      <label class="ldchk"><input type="checkbox" data-hslink="${i}" ${p.includeLinked !== false ? 'checked' : ''}> Include linked wallets <span class="mut">(on by default)</span></label>
      ${rows ? `<ul class="ldholdsrcs">${rows}</ul>` : '<p class="mut small">Add at least one collection.</p>'}
      <div class="two"><label>Add a MultiSea collection<select data-hsslug="${i}">${opts}</select></label><label>Min held<input type="number" min="1" value="1" data-hsmin="${i}"></label></div>
      <button type="button" class="pill sm" data-act="hsadd" data-i="${i}">Add collection</button>
      <div class="ldholdx"><div class="two"><label>Or a contract not on MultiSea<select data-hschain="${i}"><option value="base">Base</option><option value="ethereum">Ethereum</option><option value="apechain">ApeChain</option><option value="bnb">BNB Chain</option><option value="robinhood">Robinhood</option><option value="solana">Solana</option></select></label>
        <label>Contract or Solana collection / mint<input data-hsaddr="${i}" placeholder="0x… or Solana address" spellcheck="false"></label></div>
        <button type="button" class="pill sm" data-act="hsaddext" data-i="${i}">Add external collection</button></div>
      <p><button type="button" class="obtn sm" data-act="hssnap" data-i="${i}" ${hsBusy === i ? 'disabled' : ''}>${hsBusy === i ? '<span class="spin"></span> Snapshot…' : 'Preview snapshot'}</button>
        ${p.holderFrozen ? ' <button type="button" class="pill sm" data-act="hsunfreeze" data-i="${i}">Use auto snapshot again</button>' : ''}</p>
      ${p.holderNote ? `<p class="small">${esc(p.holderNote)}</p>` : ''}
      ${p.holderFrozen ? '<p class="mut small">You edited the list, so this snapshot is frozen and will not auto-refresh at submit.</p>' : '<p class="mut small">We’ll take a fresh snapshot when you submit, and again when MultiSea signs the deploy approval (unless you edit the list). OmniDrop and the Solana program have no setPhases, so the approval-time list is final.</p>'}
    ` : ''}</div>`;
}
function rootLine(text: string) { const { ok, bad } = parseAllowlist(text, solOn()); if (!ok.length) return 'Merkle root appears here once you add addresses.';
  return `Merkle root <code class="mono" data-rootv>${merkle(ok).root}</code> · ${ok.length} unique${bad.length ? ` · <b class="err">${bad.length} invalid</b>` : ''}`; }
const rules = (): RuleIn[] => st.phases.map(p => ({ name: p.name, start: ts(p.start), end: ts(p.end), price: p.price, maxPerWallet: parseInt(p.maxPerWallet) || 0, maxSupply: parseInt(p.maxSupply || '0') || 0, allowlist: p.kind === 'allowlist' ? addrs(p.allowlist) : undefined }));
function txBox() {
  if (isOrd()) return '';
  let body = '';
  try {
    const rs = rules(); const ks = Object.keys(st.chains);
    const per = ks.map(k => { const r2 = rs.map((r, i) => ({ ...r, price: priceOn(st.phases[i], k) || '0' })); return { k, data: isMc() || st.nftType === 'erc463n7' ? encodeAbiParameters([{ type: 'tuple[]', components: PHASE_T }], [onchainPhases(r2)]) : setPhasesCalldata(r2), tw: thirdwebClaimConditions(r2, chains[k].native) }; });
    const capped = rs.some(r => r.maxSupply);
    const ag = st.nftType === 'erc463n7';
    body = `<p class="mut small">${ag ? 'ERC-463N7 agent drop: these phases go into the signed AgentInit (kit) and AgentDropKit enforces them onchain (times, prices, per-wallet caps, phase supply, allowlist root). The lowest phase price is also the engine mint price (there is no spawn: new agents after mint come only from breeding). After deploy the owner can update them with <code>AgentDropKit.setPhases(engine, Phase[])</code>.' : isMc() ? 'Multichain drops take these phases in the factory init (Phase[] below, ABI-encoded); the Worker builds the deploy after approval.' : 'After deploy, the drop owner can (re)apply these rules with <code>MultiSeaDrop.setPhases(Phase[])</code>. Calldata below, per chain. Nothing is sent from this page.'}</p>
    ${capped ? '<p class="small mut">Per-phase max supply is enforced on-chain: a mint that would push a phase past its cap reverts (multichain: counted globally on the Base hub; remote mints over the cap are refunded).</p>' : ''}
    ${per.map(x => `<details class="small"><summary>${esc(chains[x.k].name)} · ${isMc() || ag ? 'Phase[] (init)' : 'setPhases calldata'} · ${(x.data.length - 2) / 2} bytes</summary><textarea readonly rows="3" class="mono" data-txdata="${x.k}">${x.data}</textarea>
      <div class="mut">thirdweb Drop equivalent (claim conditions):</div><textarea readonly rows="5" class="mono" data-twcc="${x.k}">${esc(JSON.stringify(x.tw, null, 1))}</textarea></details>`).join('')}`;
  } catch (e: any) { body = `<p class="err small">Can't build: ${esc(e.message)}</p>`; }
  return `<div class="fcard"><div class="gh">Mint rules → transactions (preview)</div>${body}</div>`;
}
function render() {
  app.innerHTML = `${navHtml('launchpad')}<section class="page form ldcreate"><a class="mut small" href="/launchpad">← Launchpad</a><h2>Create a drop</h2>
  ${done ? `<div class="okbox">${apiFeatures.includes('launchpad') ? (doneStatus === 'approved' ? `✓ <b>${esc(done)}</b> is approved and ready to deploy. Open its page on /launchpad, sign in with this wallet and press <b>Deploy</b> on each chain (you pay the gas and own the contract).` : `✓ <b>${esc(done)}</b> was saved and is under review${doneFlag ? ` (${esc(doneFlag)})` : ''}. Once MultiSea approves it, open its page on /launchpad, sign in with this wallet and press <b>Deploy</b> on each chain (you pay the gas and own the contract).`) : `✓ Local preview only: <b>${esc(done)}</b> was saved in this browser, not in MultiSea's review queue.${isLocalHost() ? ' Open <a href="/admin">/admin</a> to see it.' : ''}`}</div><p><a class="obtn" href="/launchpad">Back to Launchpad</a> <button class="obtn" data-act="new">Create another</button></p>` : `
  <ol class="ldsteps">${STEPS.map((n, i) => `<li class="${i === st.step ? 'on' : i < st.step ? 'done' : ''}"><button type="button" data-go="${i}" ${i > st.step ? 'disabled' : ''}><span>${i < st.step ? '✓' : i + 1}</span><em>${n}</em></button></li>`).join('')}</ol>
  <div class="ldstepn mut small">Step ${st.step + 1} of ${STEPS.length} · <b>${STEPS[st.step]}</b></div>
  ${st.step === 0 && !st.name ? '<button type="button" class="pill ldfill" data-act="demo">Fill with LIL FOOTS demo</button>' : ''}
  <fieldset>${stepHtml()}</fieldset>
  ${pinProgress.active && pinProgress.total ? `<div class="lmpinbar" style="height:8px;background:#2a2a3a;border-radius:4px;overflow:hidden;margin:6px 0"><div style="height:100%;width:${Math.min(100, Math.round(100 * pinProgress.done / pinProgress.total))}%;background:#6c5ce7"></div></div>` : ''}
  ${pinProgress.active ? '<p class="mut small lmpinnote">Keep this tab open and the screen on. If it stops, pick the same files again and finished images are skipped.</p>' : ''}
  <p class="msg ${msgCls}">${esc(msg)}</p>
  <div class="ldnav">${st.step ? '<button type="button" class="obtn" data-act="back">Back</button>' : '<span></span>'}${st.step < STEPS.length - 1 ? '<button type="button" class="bbtn sm" data-act="next">Continue</button>' : `<button type="button" class="bbtn sm" data-act="submit" ${subBusy ? 'disabled' : ''}>${subBusy ? 'Submitting…' : apiFeatures.includes('launchpad') ? (wallet.address ? (getSession() ? 'Submit' : 'Sign in & submit') : 'Connect wallet to submit') : 'Submit (preview)'}</button>`}</div>`}
  </section>`;
  if (isOnchain() && st.step === 5 && !done) {
    const bytes = [...media.files.values()].reduce((a, f) => a + f.size, 0);
    const images = media.files.size || media.rows.length;
    const keys = st.onchainStore === 'every' ? Object.keys(st.chains) : [isMc() ? hubChain() : (Object.keys(st.chains)[0] || 'base')];
    const key = keys.join(',') + ':' + bytes + ':' + images;
    if (key !== artCostKey) {
      artCostKey = key;
      estimateCosts(keys, bytes, images).then(r => {
        if (artCostKey !== key) return;
        artCostBox = costHtml(r.rows, st.onchainStore === 'every' ? 'every' : 'home', (chains as any)[keys[0]]?.name || keys[0]);
        render();
      }).catch(() => { artCostBox = '<p class="mut small">Could not fetch live gas prices for the storage estimate.</p>'; render(); });
    }
  }
}
app.addEventListener('input', e => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.k) { (st as any)[t.dataset.k] = t.value; if (t.dataset.k === 'slug') { t.value = st.slug = t.value.toLowerCase().replace(/[^a-z0-9-]/g, ''); } if (t.dataset.k === 'name' && !st.slug) { /* keep user-typed slug */ } save(); }
  if (t.dataset.ord) { (st as any)[t.dataset.ord] = t.value; save(); }
  if (t.dataset.sup) { st.chains[t.dataset.sup] = t.value; save(); const tot = app.querySelector('input[data-total]') as HTMLInputElement | null; if (tot) tot.value = supply().toLocaleString(); }
  if (t.dataset.ph) { (st.phases[+t.dataset.ph] as any)[t.dataset.f!] = t.value; save(); if (t.dataset.f === 'usd') { const p = st.phases[+t.dataset.ph]; syncUsd(p); const c = app.querySelector(`[data-conv="${t.dataset.ph}"]`); if (c) c.innerHTML = convLine(p); } if (t.dataset.f === 'allowlist') { const p = st.phases[+t.dataset.ph]; if (p.autoHolders && !p.holderFrozen) { p.holderFrozen = true; p.holderNote = (p.holderNote ? p.holderNote + ' · ' : '') + 'List edited — snapshot frozen.'; } const r = app.querySelector(`[data-root="${t.dataset.ph}"]`); if (r) r.innerHTML = rootLine(t.value); } }
  if (t.dataset.agv) { (st.ag as any)[t.dataset.agv] = t.value; save(); }
  if (applyPackInput(st.packs, t)) { if (t.dataset.pr && t.dataset.f === 'cap') st.total = String(packCapSum(st.packs) || st.total); save(); }
  });
app.addEventListener('change', e => {
  const t = e.target as HTMLInputElement;
  if (t.name === 'mode') { st.mode = t.value as any; if (isMc()) { st.reserve = '0'; st.chains.base ??= ''; if (!st.total) st.total = String(Object.values(st.chains).reduce((a, v) => a + (parseInt(v) || 0), 0) || ''); } ensureIslandDefault(); save(); render(); }
  if (t.name === 'nftType') { st.nftType = t.value as NftType; if (st.nftType === 'packs') { st.reveal = 'instant'; st.solana = false; if (isOrd()) st.mode = 'single'; if (!st.packs.packName) st.packs.packName = st.name ? st.name + ' Packs' : ''; if (!st.packs.packSymbol) st.packs.packSymbol = st.symbol ? st.symbol.slice(0, 8) + 'P' : ''; st.total = String(packCapSum(st.packs) || st.total); } save(); render(); }
  if (t.dataset.ag) { (st.ag as any)[t.dataset.ag] = t.checked; save(); render(); }
  if (t.dataset.solchain !== undefined) { st.solana = (t as HTMLInputElement).checked; if (st.solana) st.copyMode = 'at-mint'; syncUsd(); save(); render(); return; }
  if (t.name === 'copyMode') { st.copyMode = t.value as any; save(); render(); }
  if (t.name === 'storage' || t.name === 'reveal' || t.name === 'onchainStore') { (st as any)[t.name] = t.value; if (t.name === 'storage' && t.value === 'onchain') { st.reveal = 'instant'; st.solana = false; if (st.nftType !== 'erc721') st.nftType = 'erc721'; if (isOrd()) st.mode = 'single'; } save(); render(); }
  if (t.dataset.chain) { if (t.checked) st.chains[t.dataset.chain] = ''; else delete st.chains[t.dataset.chain]; save(); render(); }
  if (t.dataset.ph && t.dataset.f === 'kind') { st.phases[+t.dataset.ph].kind = t.value as any; save(); render(); }
  if (t.dataset.media != null && t.files?.length) { const sk = addMedia(t.files, isOnchain() ? ONCHAIN_MAX : undefined); st.baseURI = ''; msg = sk.length ? `Skipped ${sk.length} file(s) over ${isOnchain() ? '24 KB' : '100 MB'}.` : ''; msgCls = 'err'; render(); }
  if (t.dataset.mcsv != null && t.files?.[0]) { const f = t.files[0]; f.text().then(txt => { loadCsv(f.name, txt); st.baseURI = ''; msg = ''; save(); render(); }); }
  if (t.dataset.phfile != null && t.files?.[0]) { setPlaceholder(t.files[0]); st.preRevealURI = ''; msg = ''; save(); render(); }
  if (t.dataset.deathfile != null && t.files?.[0]) { const e2 = setDeath(t.files[0]); st.deathURI = ''; msg = e2; msgCls = 'err'; save(); render(); }
  if (t.dataset.deathown != null) { st.deathOwn = t.checked; st.deathURI = ''; setDeath(null); save(); render(); }
  if (t.dataset.phown != null) { st.phOwn = t.checked; st.preRevealURI = ''; save(); render(); }
  if (t.dataset.own != null) { st.storage = t.checked ? 'own' : 'ipfs'; if (!t.checked) st.baseURI = ''; save(); render(); }
  if (t.dataset.agree != null) { st.agree = t.checked; save(); }
  if (t.dataset.bridge != null) { st.bridge = t.checked; save(); }
  if (t.dataset.btcbridge != null) { st.btcBridge = t.checked; save(); }
  if (t.dataset.hsauto != null) { const p = st.phases[+t.dataset.hsauto]; p.autoHolders = t.checked; if (t.checked && !p.holderSources?.length) p.holderSources = [{ slug: 'multi-islands', min: 1 }]; p.includeLinked = p.includeLinked !== false; save(); render(); }
  if (t.dataset.hslink != null) { st.phases[+t.dataset.hslink].includeLinked = t.checked; save(); render(); }
  if (t.dataset.csv != null && t.files?.[0]) { const i = +t.dataset.csv; t.files[0].text().then(txt => { const { ok, bad } = parseAllowlist(txt, solOn()); const p = st.phases[i]; p.allowlist = [...new Set([...addrs(p.allowlist), ...ok])].join('\n'); if (p.autoHolders) p.holderFrozen = true; msg = `CSV: added ${ok.length} addresses${bad.length ? `, skipped ${bad.length} invalid` : ''}.`; msgCls = bad.length ? 'err' : 'ok'; save(); render(); }); }
});
async function submit() {
  if (subBusy) return;
  const err = [0, 1, 2, 3, 4, 5].map(validate).find(Boolean); if (err) { msg = err; msgCls = 'err'; render(); return; }
  if (apiFeatures.includes('launchpad') && !wallet.address) { openConnect(); msg = 'Connect your wallet first, then click Submit again.'; msgCls = 'mut'; render(); return; }
  subBusy = true; render();
  if (st.reveal === 'delayed' && !st.phOwn && phd.file && (!apiFeatures.includes('launchpad') || wallet.address)) {
    try { st.preRevealURI = await pinPlaceholder({ name: st.phName?.trim() || `${st.name} (Unrevealed)`, description: st.phDesc?.trim() || 'Revealing soon.' }, s => { msg = s; msgCls = 'mut'; render(); }); setPlaceholder(null); save(); }
    catch (er: any) { subBusy = false; msg = 'IPFS upload failed: ' + errMsg(er); msgCls = 'err'; render(); return; }
  }
  const isAg = st.nftType === 'erc463n7';
  if (isAg && !st.deathOwn && death.file && (!apiFeatures.includes('launchpad') || wallet.address)) {
    try { st.deathURI = await pinDeath(s => { msg = s; msgCls = 'mut'; render(); }); setDeath(null); save(); }
    catch (er: any) { subBusy = false; msg = 'IPFS upload failed: ' + errMsg(er); msgCls = 'err'; render(); return; }
  }
  if (isAg) { const e = agentEnc(); if (typeof e === 'string') { subBusy = false; msg = e; msgCls = 'err'; render(); return; }
    if (e && media.rows.length) { st.traitRows = e.rows; saveTraits(st.slug, e); // kept in this browser for the post-deploy upload
      if (pinningReady() && (!apiFeatures.includes('launchpad') || wallet.address)) try { msg = 'Pinning the traits table…'; msgCls = 'mut'; render(); st.traitsURI = await pinJson('traits.json', e); } catch { st.traitsURI = ''; } }
    else if (!e) { st.traitRows = 0; st.traitsURI = ''; } save(); }
  if (st.storage !== 'own' && st.storage !== 'onchain' && usingUpload() && (!apiFeatures.includes('launchpad') || wallet.address)) {
    try { st.baseURI = await pinAll({ description: st.description, website: st.website }, s => { msg = s; msgCls = 'mut'; render(); }, isAg); if (isAg) { st.mediaBase = agentPin.mediaBase; st.mediaExt = agentPin.mediaExt; } clearMedia(); media.rows = []; media.csvName = ''; save(); }
    catch (er: any) { subBusy = false; msg = 'IPFS upload failed: ' + errMsg(er); msgCls = 'err'; render(); return; }
  }
  const me = (wallet.address || '').toLowerCase();
  syncUsd();
    for (const p of st.phases) {
    if (p.kind !== 'allowlist' || !p.autoHolders || p.holderFrozen || !p.holderSources?.length) continue;
    try {
      msg = `Snapshotting holders for ${p.name}…`; msgCls = 'mut'; render();
      const snap = await snapshotHolders({ sources: p.holderSources, includeLinked: p.includeLinked !== false, includeSolana: solOn() });
      p.allowlist = snap.addresses.join('\n');
      p.holderNote = snapNote(snap) + (snap.warning ? ' · ' + snap.warning : '') + (snap.notes?.length ? ' · ' + snap.notes.join(' ') : '');
      if (snap.truncated) { msg = snap.warning || p.holderNote; msgCls = 'err'; }
      save();
    } catch (er: any) { subBusy = false; msg = 'Holder snapshot failed: ' + errMsg(er); msgCls = 'err'; render(); return; }
  }
  const phases = st.phases.map(p => ({ name: p.name, priceUsd: isMc() ? p.usd || '0' : undefined, kind: p.kind, start: ts(p.start), end: ts(p.end), maxPerWallet: parseInt(p.maxPerWallet) || 0, maxSupply: parseInt(p.maxSupply || '0') || 0, merkleRoot: p.kind === 'allowlist' ? merkle(addrs(p.allowlist)).root : undefined, price: p.price, prices: isMc() ? Object.fromEntries([...Object.keys(st.chains).map(k => [k, priceOn(p, k) || '0'] as [string, string]), ...(solOn() ? [['solana', p.prices?.solana || '0'] as [string, string]] : [])]) : undefined, allowlist: p.kind === 'allowlist' ? addrs(p.allowlist) : undefined, holderSources: p.autoHolders && p.holderSources?.length ? p.holderSources : undefined, includeLinked: p.autoHolders ? p.includeLinked !== false : undefined, holderFrozen: p.autoHolders ? !!p.holderFrozen : undefined }));
  if (apiFeatures.includes('launchpad')) {
    if (!wallet.address) { subBusy = false; openConnect(); msg = 'Connect your wallet first, then click Submit again.'; msgCls = 'mut'; render(); return; }
    let bridgePrepay: { chain: string; dropId: string; eids: number[]; tx: string } | undefined;
    if (st.bridge && !isOrd() && !isMc() && BR.cfg && brNative()) {
      try {
        const kit = await import('./bridgekit'); const { keccak256, toBytes } = await import('viem');
        const n = brNative()!, c = BR.cfg.chains[n], pub = kit.pubFor(c), w = await kit.walletFor(c), eids = brEids(), dropId = keccak256(toBytes(st.slug));
        const fee = await pub.readContract({ address: kit.curFactory(c), abi: kit.FACTORY, functionName: 'listingFee', args: [eids] });
        msg = `Confirm the bridge listing gas (${brFmt(fee)} ${c.native || 'ETH'}) in your wallet…`; msgCls = 'mut'; render();
        const h = await w.writeContract({ address: kit.curFactory(c), abi: kit.FACTORY, functionName: 'prepay', args: [dropId, eids], value: fee * 103n / 100n });
        if ((await pub.waitForTransactionReceipt({ hash: h })).status !== 'success') throw new Error('Bridge prepay reverted');
        bridgePrepay = { chain: n, dropId, eids, tx: h };
      } catch (er: any) { subBusy = false; msg = er?.code === 4001 ? 'Bridge listing payment rejected in wallet. Untick it to submit without the bridge.' : 'Bridge listing payment failed: ' + errMsg(er); msgCls = 'err'; render(); return; }
    }
    msg = getSession() ? 'Submitting for review…' : 'Check your wallet to sign…'; msgCls = 'mut'; render();
    try {
      const j = await api('/launchpad/submit', { auth: true, body: { mode: st.mode, ...(bridgePrepay ? { bridgePrepay } : {}), ...(st.btcBridge && !isOrd() && btcChainsPicked().length ? { btcBridge: true } : {}), slug: st.slug, name: st.name, symbol: st.symbol, description: st.description, website: st.website, x: st.x, chains: Object.keys(st.chains), allocations: isMc() ? undefined : Object.fromEntries(Object.entries(st.chains).map(([k, v]) => [k, parseInt(v) || 0])), maxSupply: supply(), creatorReserve: isMc() ? 0 : parseInt(st.reserve) || 0,
        ...(isMc() ? solOn() ? { copyMode: 'at-mint', solana: true, solanaCreator: st.solCreator } : { copyMode: st.copyMode, batchK: st.copyMode === 'batched' ? +st.batchK : undefined, batchTMin: st.copyMode === 'batched' ? +st.batchT : undefined } : {}),
        ...(isOrd() ? { ordinals: { priceUsdc: st.ordPrice, orderLimit: +(st.ordLimit || 50), deliveryHours: ORD_HOURS, feeBps: ORD_FEE_PCT * 100, buyerPaysInscriptionFee: true, chain: 'base', currency: 'USDC' } } : {}),
        nftType: st.nftType, ...(st.nftType === 'erc6551' && !isOrd() ? { erc6551: true } : {}), packs: st.nftType === 'packs' ? packPayload(st.packs, media.rows?.length || 0, st.storage === 'own', st.baseURI) : undefined, agent: st.nftType === 'erc463n7' ? { ...st.ag, mediaBase: st.storage === 'own' ? '' : st.mediaBase || '', mediaExt: st.storage === 'own' ? '' : st.mediaExt || '', deathURI: st.deathURI || '', traitRows: st.storage === 'own' ? 0 : st.traitRows || 0, traitsURI: st.storage === 'own' ? '' : st.traitsURI || '', starvation: true, starveDays: +st.ag.starveDays, skillPct: +st.ag.skillPct, fertPct: st.ag.fertility ? +st.ag.fertPct : 0, twinPct: +st.ag.twinPct, mutPct: st.ag.mutation ? +st.ag.mutPct : 0, mutSkillPct: +st.ag.mutSkillPct, infPct: st.ag.infect ? +st.ag.infPct : 0, infCooldownH: st.ag.infect ? +st.ag.infCooldownH : 0, infScore: st.ag.infect ? +st.ag.infScore : 0, infMaxEth: st.ag.infect ? String(st.ag.infMaxEth).trim() : undefined, repo: st.ag.repo && st.ag.deathSkill, repoPct: st.ag.repo ? +st.ag.repoPct : 0, queenPct: st.ag.queen ? +st.ag.queenPct : 0, queenCap: st.ag.queen ? +st.ag.queenCap : undefined, tribEth: st.ag.queen ? String(st.ag.tribEth).trim() : undefined, tribDays: st.ag.queen ? +st.ag.tribDays : undefined, zombiePct: st.ag.zombie ? +st.ag.zombiePct : 0, limits: st.ag.deathSkill ? { grace: Math.round(+st.ag.graceH * 3600) } : undefined } : undefined, royaltyBps: Math.round(+st.royalty * 100), payout: st.payout || undefined, royaltyReceiver: st.royaltyReceiver || undefined, reveal: isOnchain() ? 'instant' : st.reveal, baseURI: isOnchain() ? '' : st.baseURI, preRevealURI: isOnchain() ? '' : st.preRevealURI, metadataHost: st.storage, onchainStore: isOnchain() ? (st.onchainStore || 'home') : undefined,
        phases: phases.map(p => ({ ...p, price: parseEther(p.price || '0').toString(), prices: p.prices ? Object.fromEntries(Object.entries(p.prices).map(([k, v]) => [k, (k === 'solana' ? parseUnits(v, 9) : parseEther(v)).toString()])) : undefined })) } });
      if (!j?.slug) throw new Error('Server did not confirm the submission. Please try again.');
      done = j.slug; doneStatus = String(j.status || 'pending'); doneFlag = String(j.flagReason || '');
    } catch (er: any) { subBusy = false; msg = errMsg(er, 'Submission failed'); msgCls = 'err'; render(); return; }
  } else if (!isLocalHost()) {
    subBusy = false;
    msg = apiReachable === false ? API_DOWN_MSG : 'Could not reach the MultiSea launchpad. Wait a moment and click Submit again — your drop is not in the review queue yet.';
    msgCls = 'err'; render(); return;
  } else {
    const l = localDrops(); if (l.some(d => d.slug === st.slug)) { subBusy = false; msg = 'You already submitted that slug in this browser.'; msgCls = 'err'; render(); return; }
    const art = st.slug.includes('foot') ? [2396, 1858, 3958, 4356].map(i => `/img/lil-foots/m/${i}.webp`) : ['/brand/icon-128.webp'];
    const d: Drop = { slug: st.slug, name: st.name, symbol: st.symbol.toUpperCase(), nftType: st.nftType, erc6551: st.nftType === 'erc6551' || undefined, packs: st.nftType === 'packs' ? packPayload(st.packs, media.rows?.length || 0, st.storage === 'own', st.baseURI) as any : undefined, creator: me, description: st.description, website: st.website, x: st.x, local: true, mode: st.mode, ...(isOrd() ? { ordinals: { priceUsdc: +(st.ordPrice || 0), orderLimit: +(st.ordLimit || 50), deliveryHours: ORD_HOURS, feeBps: ORD_FEE_PCT * 100 } } : {}), ...(isMc() ? { copyMode: st.copyMode, batchK: +st.batchK, batchTMin: +st.batchT, queue: { ids: 0, ageMin: 0, batch: 1 } } : {}), status: 'pending', submittedAt: new Date().toISOString(),
      chains: isOrd() ? [{ chain: 'base', supply: supply(), minted: 0 }] : Object.entries(st.chains).map(([chain, v]) => ({ chain, supply: parseInt(v) || 0, minted: 0 })), maxSupply: supply(), creatorReserve: isMc() ? 0 : parseInt(st.reserve) || 0, royaltyBps: Math.round(+st.royalty * 100), reveal: isOnchain() ? 'instant' : st.reveal, storage: st.storage, onchainStore: isOnchain() ? (st.onchainStore || 'home') : undefined, baseURI: isOnchain() ? '' : st.baseURI, preRevealURI: isOnchain() ? '' : st.preRevealURI, payout: st.payout || me,
      phases: phases.map(p => ({ name: p.name, kind: p.kind, start: p.start, end: p.end, price: +p.price, prices: p.prices ? Object.fromEntries(Object.entries(p.prices).map(([k, v]) => [k, +v])) : undefined, priceUsd: p.priceUsd !== undefined ? +p.priceUsd : undefined, maxPerWallet: p.maxPerWallet, maxSupply: p.maxSupply, merkleRoot: p.merkleRoot, allowlist: p.allowlist, allowCount: p.allowlist?.length })) as Phase[], img: art[0], art };
    l.push(d); saveLocal(l); done = st.slug;
  }
  subBusy = false; sessionStorage.removeItem(SKEY); msg = ''; render(); window.scrollTo(0, 0);
}
app.addEventListener('click', e => {
  const sa = (e.target as HTMLElement).closest('[data-solact]') as HTMLElement | null;
  if (sa) { e.preventDefault(); if (sa.dataset.solact === 'disconnect') { st.solCreator = ''; save(); render(); return; }
    import('./solwallet').then(m => m.connectSol(sa.dataset.solw!)).then(pk => { st.solCreator = pk.toBase58(); msg = ''; save(); render(); }).catch(x => { msg = x?.message || String(x); msgCls = 'err'; render(); }); return; }
  const rm = (e.target as HTMLElement).closest('[data-hsrm]') as HTMLElement | null;
  if (rm) { e.preventDefault(); const [i, j] = rm.dataset.hsrm!.split(':').map(Number); const p = st.phases[i]; p.holderSources = (p.holderSources || []).filter((_, k) => k !== j); save(); render(); return; }
  const t2 = e.target as HTMLElement; const el = t2.closest('[data-act],[data-go],[data-rmph]') as HTMLElement | null; if (!el) return;
  if (el.dataset.go) { st.step = +el.dataset.go; msg = ''; save(); render(); return; }
  if (el.dataset.rmph) { st.phases.splice(+el.dataset.rmph, 1); save(); render(); return; }
  const a = el.dataset.act;
  if (a === 'next') { const er = validate(st.step); if (er) { msg = er; msgCls = 'err'; render(); return; } st.step++; msg = ''; save(); render(); window.scrollTo(0, 0); }
  if (a === 'back') { st.step--; msg = ''; save(); render(); }
  if (a === 'addph') { st.phases.push({ name: 'Public', kind: 'public', start: st.phases[st.phases.length - 1]?.end || iso(Date.now() + 86400e3), end: '', price: '0.003', maxPerWallet: '10', allowlist: '' }); save(); render(); }
  if (a === 'hsadd') { const i = +el.dataset.i!; const slug = (app.querySelector(`[data-hsslug="${i}"]`) as HTMLSelectElement)?.value; const min = Math.max(1, parseInt((app.querySelector(`[data-hsmin="${i}"]`) as HTMLInputElement)?.value || '1') || 1); const p = st.phases[i]; if (!slug) { msg = 'Pick a MultiSea collection.'; msgCls = 'err'; render(); return; } p.holderSources = p.holderSources || []; if (p.holderSources.some(s => s.slug === slug)) { msg = 'That collection is already on this phase.'; msgCls = 'err'; render(); return; } p.holderSources.push({ slug, min }); p.autoHolders = true; save(); render(); }
  if (a === 'hsaddext') { const i = +el.dataset.i!; const chain = (app.querySelector(`[data-hschain="${i}"]`) as HTMLSelectElement)?.value; const address = ((app.querySelector(`[data-hsaddr="${i}"]`) as HTMLInputElement)?.value || '').trim(); const min = Math.max(1, parseInt((app.querySelector(`[data-hsmin="${i}"]`) as HTMLInputElement)?.value || '1') || 1); const p = st.phases[i];
    if (chain === 'solana') { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) { msg = 'Paste a Solana collection or mint address.'; msgCls = 'err'; render(); return; } }
    else if (!/^0x[0-9a-fA-F]{40}$/.test(address)) { msg = 'Paste a contract address.'; msgCls = 'err'; render(); return; }
    p.holderSources = p.holderSources || []; p.holderSources.push(chain === 'solana' ? { chain, address, min } : { chain, address: address.toLowerCase(), min }); p.autoHolders = true; save(); render(); }
  if (a === 'hsunfreeze') { const p = st.phases[+el.dataset.i!]; p.holderFrozen = false; save(); render(); }
  if (a === 'hssnap') {
    const i = +el.dataset.i!; const p = st.phases[i];
    if (!p.holderSources?.length) { msg = 'Add a collection first.'; msgCls = 'err'; render(); return; }
    hsBusy = i; msg = ''; render();
    snapshotHolders({ sources: p.holderSources, includeLinked: p.includeLinked !== false, includeSolana: solOn() }).then(snap => {
      p.allowlist = snap.addresses.join('\n'); p.holderNote = snapNote(snap) + (snap.warning ? ' · ' + snap.warning : '') + (snap.notes?.length ? ' · ' + snap.notes.join(' ') : ''); p.holderFrozen = false;
      msg = p.holderNote; msgCls = snap.truncated || snap.notes?.length ? 'err' : 'ok'; hsBusy = -1; save(); render();
    }).catch(er => { msg = 'Holder snapshot failed: ' + (er?.message || er); msgCls = 'err'; hsBusy = -1; render(); });
  }
  const rmR = (e.target as HTMLElement).closest<HTMLElement>('[data-rmrar]'); if (rmR && st.packs.rarities.length > 1) { st.packs.rarities.splice(+rmR.dataset.rmrar!, 1); save(); render(); }
  const rmT = (e.target as HTMLElement).closest<HTMLElement>('[data-rmtier]'); if (rmT && st.packs.tiers.length > 1) { st.packs.tiers.splice(+rmT.dataset.rmtier!, 1); save(); render(); }
  if (a === 'addrar' && st.packs.rarities.length < 16) { st.packs.rarities.push({ name: '', weight: '10', cap: '' }); save(); render(); }
  if (a === 'addtier' && st.packs.tiers.length < 8) { st.packs.tiers.push({ name: '', cardsPerPack: '5', guaranteedRarity: '0', maxPacks: '0', price: '0.01', usd: '' }); save(); render(); }
  if (a === 'submit') submit();
  if (a === 'csvtpl') downloadTemplate();
  if (a === 'clrmedia') { clearMedia(); render(); }
  if (a === 'rephold') { st.preRevealURI = ''; save(); render(); }
  if (a === 'repin') { st.baseURI = ''; save(); render(); }
  if (a === 'deathclear') { setDeath(null); st.deathURI = ''; save(); render(); }
  if (a === 'new') { done = ''; doneStatus = ''; doneFlag = ''; st = blank(); save(); render(); }
  if (a === 'demo') { st = { ...blank(), name: 'LIL FOOTS', symbol: 'FOOT', slug: 'lil-foots-v2', description: '4,404 tiny feet walking every chain. Demo drop for the launchpad preview.', website: 'https://multisea.io', x: 'https://x.com/lilfoots',
    storage: 'own', baseURI: 'ipfs://bafybeidemolilfootsmetadata/', reveal: 'instant', mode: 'multichain', total: '4404', chains: { base: '', ethereum: '', apechain: '', bnb: '', robinhood: '' }, reserve: '0', royalty: '5',
    phases: [{ name: 'Foot holders', kind: 'allowlist', start: iso(Date.now() + 2 * 86400e3), end: iso(Date.now() + 3 * 86400e3), usd: '0', price: '0', prices: { apechain: '0', bnb: '0' }, maxPerWallet: '1', allowlist: '0xca89ae48a5c61d13e78236daa4ac29ee588ea475\n0x000000000000000000000000000000000000f007' }, { name: 'Public', kind: 'public', start: iso(Date.now() + 3 * 86400e3), end: '', usd: '5', price: '0.003', prices: { apechain: '50', bnb: '0.01' }, maxPerWallet: '10', allowlist: '' }] }; save(); render(); }
});
app.addEventListener('dragover', e => { const d = (e.target as HTMLElement).closest('[data-drop]'); if (d) { e.preventDefault(); d.classList.add('over'); } });
app.addEventListener('dragleave', e => (e.target as HTMLElement).closest('[data-drop]')?.classList.remove('over'));
app.addEventListener('drop', e => { const d = (e.target as HTMLElement).closest('[data-drop]') as HTMLElement | null; if (!d || !e.dataTransfer?.files.length) return; e.preventDefault(); if (d.dataset.drop === 'death') { msg = setDeath(e.dataTransfer.files[0]); msgCls = 'err'; st.deathURI = ''; save(); render(); return; } if (d.dataset.drop === 'csv') { const csv = Array.from(e.dataTransfer.files).find(f => /\.csv$/i.test(f.name) || f.type === 'text/csv'); if (!csv) { msg = 'Drop a .csv file here.'; msgCls = 'err'; render(); return; } csv.text().then(t => { loadCsv(csv.name, t); st.baseURI = ''; msg = ''; save(); render(); }); return; } if (d.dataset.drop === 'ph') { setPlaceholder(e.dataTransfer.files[0]); st.preRevealURI = ''; save(); render(); return; } const fs = Array.from(e.dataTransfer.files); const csv = fs.find(f => /\.csv$/i.test(f.name)); const rest = fs.filter(f => f !== csv); if (rest.length) { const sk = addMedia(rest, isOnchain() ? ONCHAIN_MAX : undefined); if (sk.length) { msg = `Skipped ${sk.length} file(s) over ${isOnchain() ? '24 KB' : '100 MB'}.`; msgCls = 'err'; } } st.baseURI = ''; if (csv) csv.text().then(t => { loadCsv(csv.name, t); render(); }); else render(); });
bindNav(); render(); onWallet(render); onSolanaFlag(render); checkApi().then(render);
