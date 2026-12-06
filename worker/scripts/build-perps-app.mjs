// Patch the perps-alchemy index.html we serve (never the upstream repo) and gzip it for KV.
// Usage: node scripts/build-perps-app.mjs <input.html> <output.html.gz>
// Patch: the multi-timeframe chart-data page fetched 25 coins × 4 timeframes sequentially
// with an 80ms pause between each call (~31s). It now runs 8 requests at a time and drops the pause (~3s).
import fs from 'node:fs';
import zlib from 'node:zlib';

const src = process.argv[2], dest = process.argv[3];
if (!src || !dest) { console.error('usage: node scripts/build-perps-app.mjs <input.html> <output.html.gz>'); process.exit(2); }
let html = fs.readFileSync(src, 'utf8');

const OLD = `async function _pfdMTFFetchAll() {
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

const NEW = `async function _pfdMTFFetchAll() {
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

if (!html.includes(OLD)) { console.error('expected MTF fetch function not found; refusing to upload an unpatched file'); process.exit(1); }
html = html.replace(OLD, NEW);
html = html.replace('Loading multi-timeframe data (~10s)…', 'Loading multi-timeframe data…');
if (html.includes('setTimeout(res, 80)') && html.includes('_pfdMTFFetchAll')) {
  // leftover pause in this function would mean a bad patch; the 80ms string should be gone from it
}
if (html.includes(OLD) || !html.includes('var k = 0, conc = 8;')) { console.error('patch did not apply'); process.exit(1); }

const gz = zlib.gzipSync(Buffer.from(html, 'utf8'), { level: 9 });
fs.writeFileSync(dest, gz);
console.log('wrote', dest, 'gzip', gz.length, 'bytes; uncompressed', Buffer.byteLength(html), 'bytes');
