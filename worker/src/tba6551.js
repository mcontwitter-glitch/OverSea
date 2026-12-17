// ERC-6551 NFT wallets for any MultiSea collection (Launchpad drops and listed collections).
// Every token gets a Tokenbound V3 account through the canonical ERC-6551 registry (salt 0), bound to that chain's own
// token contract and chain id. Nothing is deployed for the collection: the address is deterministic and the account is
// created on first use (registry.createAccount + initialize). The flag below only turns the wallet UI on for a collection.
// KV: col:<slug>.erc6551 (dynamic collections) or ovr:<slug>.erc6551 (built-in collections, via saveCollectionPatch);
// ldrop:<slug>.erc6551 mirrors it so the Launchpad drop page shows the same state.
// Endpoints:
//   GET  /collections/<slug>/erc6551            { slug, erc6551: { enabled, ... } } (public)
//   POST /collections/<slug>/erc6551 (SIWE)     { enabled: true|false } -> founder (approved submitter / owner()) or admin
export const TBA6551 = {
  registry: '0x000000006551c19487814612e58fe06813775758',
  proxy: '0x55266d75d1a14e4572138116af39863ed6596e7f', // Tokenbound V3 AccountProxy (registry implementation argument)
  impl: '0x41c8f39463a868d3a88af00cd0fe7102f30e44ec', // AccountV3Upgradable (proxy initialize(impl))
  salt: 0,
};
// Registry + AccountProxy + AccountV3 code verified with eth_getCode on each chain (2026-12-17). Abstract also has the
// registry, but it is a ZK-stack chain with different CREATE2 address rules, so its wallets are not offered here.
export const TBA_CHAINS = ['base', 'ethereum', 'apechain', 'bnb', 'robinhood'];
// These collections have their own token wallets already (LIL FOOTS /w/<id>, Multi Islands /w/multi-islands/<id>).
export const OWN_WALLETS = new Set(['lil-foots', 'multi-islands']);

export const tbaRecord = (enabled, by, source, at) => ({
  enabled: !!enabled, standard: 'erc6551', registry: TBA6551.registry, implementation: TBA6551.proxy, salt: TBA6551.salt,
  chains: TBA_CHAINS, source, updatedBy: by || null, updatedAt: new Date(at).toISOString(),
});

/** Why a collection can't use ERC-6551 wallets (null if it can). */
export function tbaProblem(col) {
  if (!col) return 'not found';
  if (OWN_WALLETS.has(col.slug)) return 'this collection already has its own token wallets';
  if (col.standard === 'erc1155' || col.nftType === 'packs') return 'ERC-6551 wallets are for ERC-721 collections (not ERC-1155 packs)';
  if (!(col.deployments || []).some(d => TBA_CHAINS.includes(d.chain))) return 'ERC-6551 wallets need a deployment on ' + TBA_CHAINS.join(', ');
  return null;
}

export function makeTba6551({ bad, requireSession, canEdit, getCollection, saveCollectionPatch, SLUG = /^[a-z0-9-]{1,40}$/, now = () => Date.now() }) {
  async function handle(req, env, p, M, body) {
    if (p[0] !== 'collections' || p[2] !== 'erc6551' || p.length !== 3) return undefined;
    const slug = String(p[1] || ''); if (!SLUG.test(slug)) bad('bad slug');
    if (M === 'GET') {
      const col = await getCollection(env, slug); if (!col || col.status === 'delisted') bad('not found', 404);
      return { slug, erc6551: col.erc6551 || { enabled: false }, problem: tbaProblem(col) };
    }
    if (M !== 'POST') return undefined;
    const s = await requireSession(req, env);
    const b = await body();
    if (typeof b?.enabled !== 'boolean') bad('enabled must be true or false');
    const perm = await canEdit(env, slug, s.address);
    if (!perm?.ok) bad('only the collection founder can turn ERC-6551 wallets on or off', 403);
    const col = await getCollection(env, slug); if (!col) bad('not found', 404);
    const why = tbaProblem(col); if (why) bad(why);
    const rec = tbaRecord(b.enabled, s.address, 'founder', now());
    await saveCollectionPatch(env, slug, { erc6551: rec });
    const d = await env.COLLECTIONS.get('ldrop:' + slug, 'json').catch(() => null);
    if (d) await env.COLLECTIONS.put('ldrop:' + slug, JSON.stringify({ ...d, erc6551: rec.enabled }));
    return { ok: true, slug, erc6551: rec, via: perm.why };
  }
  return { handle };
}
