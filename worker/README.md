
## Holder chat + public wallet profiles

No new Cloudflare bindings or secrets are required. Chat messages, five-minute holder-check results, mutes, and profiles use the existing `COLLECTIONS` KV. Existing SIWE sessions use `NONCES`; the existing `MEDIA` R2 binding stores profile images. Chat reads and writes require a valid wallet session and a server-side `balanceOf` gate. Chat-scoped SIWE uses resource `multisea:holders:<slug>`; chat polls every four seconds.

- `GET /holders/:slug/messages?before=<id>` — holder-only page (newest last), 50 messages
- `POST /holders/:slug/messages` — `{ text, name }`, 500-character limit
- `POST /holders/:slug/messages/:id/delete` — existing `ADMIN_ADDRESSES` only
- `POST /holders/:slug/mute` — `{ address, minutes }`, admin only
- `GET /profiles?addresses=0x…,0x…` — public batch, up to 100 addresses
- `POST /profile` — SIWE-authed `{ name, avatar }` or `{ name, nft }`; NFT ownership is checked with `ownerOf` and its image must use the validated `/media/` path

`worker/src/gates.js` mirrors only the server-required gate fields from `config/gates.json`; update both when adding a gated collection. Tests: `node --test test/*.test.mjs`.

## Perps (Island holders only)
`src/perps.js`: `POST /perps/token` (SIWE session + at least one Island on any Islands chain, escrow excluded) returns a short-lived `/perps/app/<token>` URL; that URL serves the app file only while the token exists in KV (2 h). The app is one static HTML file (mcontwitter-glitch/perps-alchemy `index.html`) kept in KV key `perps:app`, never in a public site. Before upload, patch the copy we serve (not the upstream repo): the MultiSea Perps tab shows only Bigfoot's crypto plays (other sections, nav, drawer, and the floating mascot are hidden), the multi-timeframe chart-data fetches still run 8 at a time, and theme B (blue-cyan MultiSea accents from `scripts/perps-themes/theme-B.css`) is injected after the plays-only CSS. A SCAN button on the plays card header re-runs the Hyperliquid scan immediately; the 5-minute auto cycle is unchanged. Write plain HTML; Cloudflare compresses it.

    curl -sL https://raw.githubusercontent.com/mcontwitter-glitch/perps-alchemy/main/index.html -o /tmp/perps-app.src.html
    node scripts/build-perps-app.mjs /tmp/perps-app.src.html /tmp/perps-app.html
    CLOUDFLARE_ACCOUNT_ID=6492a246aad487a95f20f8f0b8cbd03f npx wrangler kv key put perps:app --path /tmp/perps-app.html --namespace-id fad2fd1bd7624356b252df2f38d16b28
