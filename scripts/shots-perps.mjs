// Perps tab on /c/multi-islands against `vite preview` (:4173): Perps routes on api.multisea.io are mocked per scenario
// (no wallet signing, throwaway address). The unlocked scenario serves the real perps-alchemy index.html at the mocked token URL.
// Usage: node scripts/shots-perps.mjs [perps-alchemy index.html]. Output: /workspace/screens-perps/
import { chromium } from 'playwright';
import fs from 'node:fs';
const U = process.env.BASE || 'http://localhost:4173', OUT = '/workspace/screens-perps'; fs.mkdirSync(OUT, { recursive: true });
const APP = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : '<body style="margin:0;background:#0D1117;color:#E6EDF3;font:16px sans-serif;display:grid;place-items:center;height:100vh"><div style="text-align:center"><h1>PERPS ALCHEMY</h1><p>Test stand-in for the gated app (the real app freezes headless Chrome, also on its public page).<br>Served from the mocked token URL inside the Perps tab.</p></div></body>';
const ME = '0x7e57a11ce0000000000000000000000000c0ffee', TOK = 'c'.repeat(64);
const b = await chromium.launch({ executablePath: process.env.CHROME || undefined }); let bad = 0; const fail = m => { bad++; console.log('FAIL', m); };
async function run(name, { wallet, holder }) {
  for (const [vp, tag] of [[{ width: 1440, height: 900 }, 'd'], [{ width: 390, height: 844 }, 'm']]) {
    const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: tag === 'm' ? 2 : 1 }); const pg = await ctx.newPage();
    pg.on('pageerror', e => console.log('  pageerror', e.message)); let tokenCalls = 0, appCalls = 0;
    await pg.route('https://api.multisea.io/perps/**', r => {
      const u = new URL(r.request().url()), m = r.request().method(), cors = { 'access-control-allow-origin': U, 'access-control-allow-headers': '*' };
      if (m === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      if (u.pathname === '/perps/token') { tokenCalls++; return holder ? r.fulfill({ json: { url: `https://api.multisea.io/perps/app/${TOK}`, expiresIn: 7200 }, headers: cors }) : r.fulfill({ status: 403, json: { error: 'Holders only: hold an Island to unlock Perps' }, headers: cors }); }
      if (u.pathname === `/perps/app/${TOK}`) { appCalls++; return r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: APP }); }
      return r.fulfill({ status: 401, body: 'Unauthorized' });
    });
    await pg.route(/fonts\.(googleapis|gstatic)\.com|cdnjs\.cloudflare\.com/, r => r.abort()); // the app waits on web fonts, which hangs screenshots in headless
    await pg.addInitScript(({ ME, wallet }) => {
      if (wallet) { localStorage.setItem('multisea-wallet', 'test'); sessionStorage.setItem('multisea-session', JSON.stringify({ token: 'a'.repeat(64), address: ME, isAdmin: false, exp: Date.now() + 3600e3 })); } else localStorage.removeItem('multisea-wallet');
      const provider = { request: async ({ method }) => { if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [ME]; if (method === 'eth_chainId') return '0x2105'; throw Object.assign(new Error('mock wallet: ' + method), { code: 4001 }); }, on() {} };
      const info = { uuid: 'mock', name: 'Test Wallet', icon: '', rdns: 'test' };
      const ann = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
      window.addEventListener('eip6963:requestProvider', ann); ann();
    }, { ME, wallet });
    await pg.goto(U + '/c/multi-islands', { waitUntil: 'domcontentloaded' }); await pg.waitForSelector('.tabs');
    const tabs = await pg.$$eval('.tabs button', bs => bs.map(x => x.textContent.trim())); console.log(name, tag, 'tabs:', tabs.join(' | '));
    if (tabs.join() !== 'Items,Activity,Holders,Chains,Bridge,Perps'.split(',').join()) fail(`${name}/${tag} tabs ${tabs}`);
    if (!(await pg.$('.tabs button[data-tab=perps] svg.lk'))) fail('no lock icon');
    await pg.click('.tabs button[data-tab=perps]'); await pg.waitForTimeout(3500);
    const st = await pg.evaluate(() => ({ card: document.querySelector('.pcard')?.innerText || null, frame: !!document.querySelector('iframe.perpsframe') }));
    console.log('  ', JSON.stringify({ ...st, tokenCalls, appCalls }));
    if (name === 'holder' && !st.frame) fail('holder: no iframe'); if (name !== 'holder' && st.frame) fail(name + ': iframe shown');
    if (name === 'holder') { await pg.waitForTimeout(4000); const fr = pg.frameLocator('iframe.perpsframe'); const t = await fr.locator('title,body').first().evaluate(e => document.title).catch(() => ''); console.log('   frame title:', t); }
    await pg.screenshot({ path: `${OUT}/${name}-${tag}.png`, timeout: 120000, animations: 'disabled' }); await ctx.close();
  }
}
const only = process.env.ONLY;
if (!only || only === 'nowallet') await run('nowallet', { wallet: false, holder: false });
if (!only || only === 'holders-only') await run('holders-only', { wallet: true, holder: false });
if (!only || only === 'holder') await run('holder', { wallet: true, holder: true });
await b.close(); console.log(bad ? bad + ' FAILED' : 'ALL PASS'); process.exit(bad ? 1 : 0);
