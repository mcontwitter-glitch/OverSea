# ERC-8004 agents on bridged copies (option 1: point at the original's agent)

A collection whose original registers each token as an ERC-8004 agent (Ohmies on Robinhood: ERC721C + the unruggable-labs
adapter) keeps that agent in one identity registry on one chain. A bridged copy (`MultiSeaMirror`) does **not** register a
new agent; it references the original's.

- Original reads: `agentOf(tokenId) -> (registered, agentId, adapter)` on the NFT, `identityRegistry()` on the adapter.
  Ohmies: agentId = 21452 + tokenId, adapter `0x000000009d62675362a58911e3f32FEcf46F5E18`, registry
  `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` on Robinhood (chain id 4663).
- Reference format (ERC-8004 registration-v1): `registrations: [{ "agentId": <n>, "agentRegistry": "eip155:<chainId>:<registry>" }]`.
- Worker (`worker/src/agent8004.js`, no new bindings): `GET /agent8004/<slug>/<id>` (resolver + lock state) and
  `GET /mirror-meta/<slug>/<id>` (ERC-721 metadata = the original's tokenURI JSON + `registrations` + `erc8004` + `original`).
  Reads race the chain's RPCs; if all refuse, the agent comes from the AgentRegistered log on the Blockscout explorer.
  Metadata is read from the live tokenURI only (Blockscout's cached instance metadata can be a pre-reveal placeholder).
- Site: the item card of any collection with a mirror shows `ERC-8004 agent (Robinhood #id)` with links (`src/agentbadge.ts`).

## What is NOT possible without a contract change
`MultiSeaMirror.tokenURI` is `baseURI + id` with the base fixed in the constructor (`string private base`, no setter, not
upgradeable). Existing mirrors therefore keep returning the original's own metadata URL (for Ohmies
`https://art.squareapes.com/<hash>/<id>`), which has no agent fields. `/mirror-meta/...` is served for MultiSea and for any
future mirror whose base is `https://api.multisea.io/mirror-meta/<slug>/`. Making marketplaces see the reference on existing
mirrors needs a new mirror version (settable base URI) and a migration, i.e. new deployments signed by the owner.

Also: OZ `tokenURI` reverts for tokens the escrow has not materialised yet, so on-chain `tokenURI` only works for tokens that
were actually released (Ohmies: only #152 on Base today).

## Control caveat
Control of the agent follows the original token (adapter `isController(agentId, holder)`). While the original is locked in the
escrow, the adapter sees the escrow as holder, so a copy holder is not an on-chain controller of the agent.
