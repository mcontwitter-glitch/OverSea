// Patch the perps-alchemy index.html we serve (never the upstream repo) and write plain HTML for KV.
// Cloudflare compresses the response; do not self-gzip (a custom Content-Encoding garbled the file).
// Usage: node scripts/build-perps-app.mjs <input.html> <output.html>
//
// Patches:
//  1) Multi-timeframe page: 25 coins × 4 TFs were fetched one-by-one with an 80ms pause (~31s).
//     They now run 8 at a time with no pause (~3s). Kept even though that page is hidden here.
//  2) Plays-only: the MultiSea Perps tab shows only Bigfoot's crypto plays card. Nav, drawer,
//     floating mascot, stock lineup, and other app sections are hidden. Boot fetches that only
//     feed those hidden sections are skipped.
//  3) Theme B: MultiSea blue-cyan gradient accents (scripts/perps-themes/theme-B.css), injected
//     after the plays-only CSS. A SCAN button in the plays card header calls
//     _pfdMultiPicksMaybeFetch(true) for a fresh Hyperliquid scan; the 5-minute
//     auto cycle is unchanged.
//  4) Freeze fix: upstream's "read strip" MutationObserver (attribute class) calls classList.remove('rs-collapsed') on every
//     change when the viewport is wider than 720px. Removing a class that is not there still queues a mutation record, so the
//     observer re-triggered itself forever and the tab froze as soon as the strip's class changed (desktop). Only remove it
//     when it is present.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = process.argv[2], dest = process.argv[3];
if (!src || !dest) { console.error('usage: node scripts/build-perps-app.mjs <input.html> <output.html>'); process.exit(2); }
let html = fs.readFileSync(src, 'utf8');

function mustReplace(oldStr, newStr, label) {
  if (!html.includes(oldStr)) { console.error('expected ' + label + ' not found; refusing to write an unpatched file'); process.exit(1); }
  const next = html.replace(oldStr, newStr);
  if (next === html) { console.error('patch did not apply: ' + label); process.exit(1); }
  html = next;
}

const OLD_MTF = `async function _pfdMTFFetchAll() {
  if (MTF.fetching) return;
  MTF.fetching = true;
  try {
    for (var i = 0; i < _PFD_MTF_COINS.length; i++) {
      var coin = _PFD_MTF_COINS[i];
      if (!MTF.data[coin]) MTF.data[coin] = {};
      for (var j = 0; j < _PFD_MTF_TFS.length; j++) {
        var tf = _PFD_MTF_TFS[j];
        try {
          var endMs = Date.now();
          var startMs = endMs - tf.lookback * 24 * 3600 * 1000;
          var r = await fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ type:'candleSnapshot', req: { coin: coin, interval: tf.interval, startTime: startMs, endTime: endMs } })
          });
          if (!r.ok) continue;
          var c = await r.json();
          if (Array.isArray(c) && c.length >= 2) {
            var first = parseFloat(c[c.length-2].o);
            var last = parseFloat(c[c.length-1].c);
            if (isFinite(first) && isFinite(last) && first > 0) {
              var pctChange = (last - first) / first * 100;
              MTF.data[coin][tf.key] = pctChange;
            }
          }
        } catch(e){}
        await new Promise(function(res){ setTimeout(res, 80); });
      }
    }
    MTF.lastFetch = Date.now();
  } finally { MTF.fetching = false; }
}
`;

const NEW_MTF = `async function _pfdMTFFetchAll() {
  if (window.__MS_PLAYS_ONLY) return;
  if (MTF.fetching) return;
  MTF.fetching = true;
  try {
    var jobs = [];
    for (var i = 0; i < _PFD_MTF_COINS.length; i++) {
      var coin = _PFD_MTF_COINS[i];
      if (!MTF.data[coin]) MTF.data[coin] = {};
      for (var j = 0; j < _PFD_MTF_TFS.length; j++) jobs.push({ coin: coin, tf: _PFD_MTF_TFS[j] });
    }
    var k = 0, conc = 8;
    async function worker() {
      while (k < jobs.length) {
        var job = jobs[k++];
        var coin = job.coin, tf = job.tf;
        try {
          var endMs = Date.now();
          var startMs = endMs - tf.lookback * 24 * 3600 * 1000;
          var r = await fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ type:'candleSnapshot', req: { coin: coin, interval: tf.interval, startTime: startMs, endTime: endMs } })
          });
          if (!r.ok) continue;
          var c = await r.json();
          if (Array.isArray(c) && c.length >= 2) {
            var first = parseFloat(c[c.length-2].o);
            var last = parseFloat(c[c.length-1].c);
            if (isFinite(first) && isFinite(last) && first > 0) {
              MTF.data[coin][tf.key] = (last - first) / first * 100;
            }
          }
        } catch(e){}
      }
    }
    var runners = [];
    for (var n = 0; n < conc; n++) runners.push(worker());
    await Promise.all(runners);
    MTF.lastFetch = Date.now();
  } finally { MTF.fetching = false; }
}
`;

mustReplace(OLD_MTF, NEW_MTF, 'MTF fetch function');
mustReplace('Loading multi-timeframe data (~10s)…', 'Loading multi-timeframe data…', 'MTF loading copy');

mustReplace('<head>', '<head>\n<script>window.__MS_PLAYS_ONLY=1;</script>', '<head> flag');
mustReplace(
  "if (!isMobile()) { el.classList.remove('rs-collapsed'); return; }",
  "if (!isMobile()) { if (el.classList.contains('rs-collapsed')) el.classList.remove('rs-collapsed'); return; }",
  'read-strip observer self-trigger loop');

const guards = [
  'async function startLiveFeed() {',
  'function connectBinanceWS() {',
  'function connectHyperliquidAllMids() {',
  'function connectOKXSwapWS() {',
  'function startMarketPulseFeed() {',
  'async function whaleWatchStart() {',
  'async function bookLoad() {',
  'async function _pfdChartLoad() {',
  'async function fetchHyperliquidPerps() {',
  'async function _pfdLiqFetchAllAssets(force) {',
  'async function _pfdFundingScanFetch() {',
  'async function fetchAllMTF() {',
  'async function fetchAndAnalyzeAll() {',
  'async function cosmicFetchDailyBTC() {',
  'async function fetchFearGreed() {',
  'async function fetchNewsHeadlines() {',
  'function _pfdHeroPaint() {',
  'function pollFinnhubQuotes() {',
  'function connectFinnhubStock() {',
  'function connectFinnhubWS() {',
  'function renderDailyCall() {',
];
for (const sig of guards) {
  mustReplace(sig, sig + ' if (window.__MS_PLAYS_ONLY) return;', 'guard ' + sig.replace(/\{.*/, '').trim());
}

mustReplace('(async function loadHLUniverse(){\n  try {', '(async function loadHLUniverse(){\n  if (window.__MS_PLAYS_ONLY) return;\n  try {', 'loadHLUniverse');
mustReplace('(function versionCheck(){\n  var lastETag = null;', '(function versionCheck(){\n  if (window.__MS_PLAYS_ONLY) return;\n  var lastETag = null;', 'versionCheck');

mustReplace(
  `// Kick off real-data engine
connectBinanceWS();
try { connectHyperliquidAllMids(); } catch (e) {
}
try { connectOKXSwapWS(); } catch (e) {
}`,
  `// Kick off real-data engine
if (!window.__MS_PLAYS_ONLY) {
connectBinanceWS();
try { connectHyperliquidAllMids(); } catch (e) {
}
try { connectOKXSwapWS(); } catch (e) {
}
}`,
  'engine kickoff');

mustReplace(
  `  // ---- LINEUP 2: STOCKS + COMMODITIES ----`,
  `  // ---- LINEUP 2: STOCKS + COMMODITIES (hidden on the MultiSea Perps tab) ----
  if (!window.__MS_PLAYS_ONLY) {`,
  'stock lineup open');
mustReplace(
  `  html += _pfdMultiRenderLineup(cached.stockPicks || [], {
    title: '⚗️ STOCKS & COMMODITIES — BIGFOOT\\'S 5 PLAYS',
    subtitle: cached.counts.stock + ' tickers scanned · stocks · metals · oil · gas · uranium · grain',
    banner: stockBanner,
    accent: '#22c55e',
    emptyMsg: cached.finnhubActive
      ? 'No stock/commodity setups met the threshold today. Try again during US market hours (9:30am–4pm ET).'
      : 'Stock lineup locked until you connect Finnhub — see banner above.'
  });

  container.innerHTML = html;`,
  `  html += _pfdMultiRenderLineup(cached.stockPicks || [], {
    title: '⚗️ STOCKS & COMMODITIES — BIGFOOT\\'S 5 PLAYS',
    subtitle: cached.counts.stock + ' tickers scanned · stocks · metals · oil · gas · uranium · grain',
    banner: stockBanner,
    accent: '#22c55e',
    emptyMsg: cached.finnhubActive
      ? 'No stock/commodity setups met the threshold today. Try again during US market hours (9:30am–4pm ET).'
      : 'Stock lineup locked until you connect Finnhub — see banner above.'
  });
  }

  container.innerHTML = html;`,
  'stock lineup close');

const BOOT = `
<style id="ms-plays-only-css">
  html, body { background: #0D1117 !important; margin: 0 !important; min-height: 100%; }
  body.__ms-plays-only > *:not(#ms-plays-root):not(script):not(style) { display: none !important; }
  #ms-plays-root { display: block !important; visibility: visible !important; position: relative; z-index: 1; padding: 16px 14px 28px; max-width: 720px; margin: 0 auto; min-height: 100vh; box-sizing: border-box; }
  #pfd-topmenu-btn, #pfd-topmenu-panel, #pfd-read-strip, #pfd-read-strip-toggle, #pfd-read-strip-close,
  #bigfoot-mascot, #bigfoot-speech, #rp-streak-chip, #pfd-hero-landing, #pa-toast-container,
  #settings-fab, #alerts-fab, #voice-fab, #theme-fab, #music-fab, #_pfd_update_banner {
    display: none !important; visibility: hidden !important; pointer-events: none !important;
  }
</style>
<script>
(function () {
  document.documentElement.classList.add('__ms-plays-only');
  if (document.body) document.body.classList.add('__ms-plays-only');
  else document.addEventListener('DOMContentLoaded', function () { document.body.classList.add('__ms-plays-only'); });

  function host() {
    var root = document.getElementById('ms-plays-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'ms-plays-root';
      document.body.insertBefore(root, document.body.firstChild);
    }
    var h = document.getElementById('bigfoot-5-picks');
    if (!h || h.parentElement !== root) {
      if (h) h.parentElement.removeChild(h);
      h = document.createElement('div');
      h.id = 'bigfoot-5-picks';
      root.appendChild(h);
    }
    return h;
  }

  var scanning = false;

  function setScanBusy(btn, busy) {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (busy) btn.classList.add('is-loading');
    else btn.classList.remove('is-loading');
  }

  function mountScanBtn(h) {
    var header = h.querySelector('.pfd-picks-header');
    if (!header) return;
    var existing = header.querySelector('#ms-scan-btn');
    if (existing) { setScanBusy(existing, scanning); return; }
    var sub = header.querySelector('.pfd-picks-subtitle');
    var row = header.querySelector('.ms-scan-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'ms-scan-row';
      header.appendChild(row);
    }
    if (sub && sub.parentElement !== row) row.appendChild(sub);
    var btn = document.createElement('button');
    btn.id = 'ms-scan-btn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Scan');
    btn.innerHTML = '<svg class="ms-scan-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7"/><polyline points="21 3 21 9 15 9"/></svg><span class="ms-scan-label">SCAN</span>';
    btn.addEventListener('click', onScan);
    row.appendChild(btn);
    setScanBusy(btn, scanning);
  }

  function onScan(ev) {
    if (ev) ev.preventDefault();
    if (scanning) return;
    var btn = document.getElementById('ms-scan-btn');
    if (btn && btn.disabled) return;
    scanning = true;
    setScanBusy(btn, true);
    var p = (typeof _pfdMultiPicksMaybeFetch === 'function')
      ? _pfdMultiPicksMaybeFetch(true)
      : Promise.resolve();
    Promise.resolve(p).then(function () {
      scanning = false;
      paint();
    }, function () {
      scanning = false;
      paint();
    });
  }

  function paint() {
    var h = host();
    if (typeof _pfdMultiPicksRender !== 'function') return false;
    h.querySelectorAll('.pfd-picks-updated').forEach(function (n) { n.remove(); });
    _pfdMultiPicksRender(h);
    mountScanBtn(h);
    return true;
  }

  function start() {
    host();
    if (typeof _pfdMultiPicksMaybeFetch === 'function') {
      _pfdMultiPicksMaybeFetch().then(function () { paint(); });
    } else {
      paint();
    }
    setInterval(function () {
      if (typeof _pfdMultiPicksMaybeFetch === 'function') _pfdMultiPicksMaybeFetch().then(function () { paint(); });
      else paint();
    }, 15000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
</script>
`;

const themeFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'perps-themes', 'theme-B.css');
const themeCss = fs.readFileSync(themeFile, 'utf8');
if (!themeCss.includes('#1f6fd8') || !themeCss.includes('#45bdfa')) {
  console.error('theme-B.css is missing expected MultiSea gradient colors');
  process.exit(1);
}
const THEME = '\n<style id="ms-theme-B">\n' + themeCss + '\n</style>\n';

const bodyClose = html.lastIndexOf('</body>');
if (bodyClose < 0) { console.error('no </body>'); process.exit(1); }
html = html.slice(0, bodyClose) + BOOT + THEME + html.slice(bodyClose);

const checks = [
  ['flag', html.includes('window.__MS_PLAYS_ONLY=1')],
  ['root', html.includes('ms-plays-root')],
  ['mtf-parallel', html.includes('var k = 0, conc = 8;')],
  ['guards', html.includes('if (window.__MS_PLAYS_ONLY) return')],
  ['theme-B', html.includes('id="ms-theme-B"') && html.includes('linear-gradient(135deg, #1f6fd8')],
  ['scan-btn', html.includes("btn.id = 'ms-scan-btn'") && html.includes('>SCAN</span>') && html.includes('_pfdMultiPicksMaybeFetch(true)')],
];
const failed = checks.filter(([, ok]) => !ok).map(([n]) => n);
if (failed.length) { console.error('plays-only or MTF patch missing: ' + failed.join(', ')); process.exit(1); }
if (html.includes('setTimeout(res, 80)') && html.slice(html.indexOf('async function _pfdMTFFetchAll()'), html.indexOf('function _pfdMTFRender()')).includes('setTimeout(res, 80)')) {
  console.error('MTF pause still present'); process.exit(1);
}

fs.writeFileSync(dest, html);
console.log('wrote', dest, Buffer.byteLength(html), 'bytes');
