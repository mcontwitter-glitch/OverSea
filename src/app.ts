// MultiSea entry: tiny path router (full-page navigation; 404.html serves this same app on GitHub Pages).
import './style.css';
import CFG from '../config/collections.json';
const path = location.pathname.replace(/\/+$/, '') || '/';
// Legacy links (?c=, ?item= on the old single-collection page) -> /c/<slug>
const q = new URLSearchParams(location.search);
function captureRef(code: string) {
  const c = String(code || '').trim().toLowerCase();
  if (!/^(?:[0-9a-f]{8}|[a-z0-9][a-z0-9-]{1,23})$/.test(c)) return;
  if (!localStorage.getItem('multisea-ref')) localStorage.setItem('multisea-ref', JSON.stringify({ code: c, at: Date.now() }));
}
if (q.get('ref')) captureRef(q.get('ref')!);
if (path === '/' && (q.get('item') || q.get('tab') || q.get('c'))) { const s = q.get('c') || CFG.default; q.delete('c'); location.replace(`/c/${s}${q.toString() ? '?' + q : ''}`); }
const m = path.match(/^\/c\/([a-z0-9-]+)$/);
if (path === '/') import('./home');
else if (path === '/btc' || /^\/btc\/(c\/[A-Za-z0-9_-]+|i\/[0-9a-f]{64}i\d+|me)$/.test(path)) import('./btcpage');
else if (path === '/submit') import('./submit');
else if (path === '/list-collection') import('./listpage');
else if (path === '/bridge') import('./bridgepage');
else if (path === '/admin') import('./admin');
else if (path === '/deploy-offers') import('./offersdeploy');
else if (path === '/deploy-solana') import('./soldeploy');
else if (path === '/offer-test' && import.meta.env.VITE_OFFERS_TEST === '1') import('./offerstest');
else if (path === '/launchpad/testnet' && import.meta.env.VITE_LP_TESTNET === '1') import('./launchtestnet'); // staging build only
else if (path === '/my-packs' || path === '/packs') import('./packs').then(m => m.myPacksPage());
else if (path === '/deploy-pack-factories') import('./packdeploy');
else if (path === '/deploy-onchain-factories') import('./onchaindeploy');
else if (path === '/set-approver') import('./setapprover');
else if (path === '/deploy-revshare-factory') import('./revsharedeploy');
else if (path === '/deploy-btc-bridge') import('./btcbridgedeploy');
else if (path === '/dvn-setup') import('./dvnsetup');
else if (path === '/deploy-bridge-v3-fix') import('./bridgev3fixdeploy');
else if (path === '/lilfoots-twins') import('./lilfootstwins');
else if (path === '/deploy-bridge-v3') import('./bridgev3deploy');
else if (path === '/launchpad' || /^\/launchpad\/[a-z0-9-]{3,40}$/.test(path)) import('./launchpad');
else if (path === '/embed/mint' || /^\/embed\/mint\/[a-z0-9-]{3,40}$/.test(path)) import('./embed');
else if (/^\/r\/[a-zA-Z0-9][a-zA-Z0-9-]{1,23}$/.test(path)) { const code = path.slice(3).toLowerCase(); captureRef(code); location.replace('/?ref=' + encodeURIComponent(code)); }
else if (path === '/referrals') import('./referrals');
else if (path === '/revenue-share') import('./revshare');
else if (path === '/cart') import('./cartpage');
else if (path === '/holders' || /^\/holders\/[a-z0-9-]+$/.test(path)) import('./holders');
else if (path === '/me/profile') import('./profile');
else if (path === '/me') import('./me');
else if (path === '/bundles') import('./bundles');
else if (/^\/w\/\d{1,5}$/.test(path)) import('./footwallet');
else if (/^\/w\/multi-islands\/\d{1,3}$/.test(path)) import('./islandkit').then(k => localStorage.getItem('multisea-iw2-force') === '1' || k.iwLive()).catch(() => false).then(v => (v ? import('./islandwallet2') : import('./islandwallet')));
else if (path === '/deploy-island-wallets') import('./islandwalletdeploy');
else if (/^\/w\/[a-z0-9-]{1,40}\/\d{1,7}$/.test(path)) import('./tbawallet'); // ERC-6551 NFT wallet for collections that turned it on
else if (path === '/quests' || /^\/u\/0x[0-9a-fA-F]{40}$/.test(path)) import('./quests');
else if (m && CFG.collections.some(c => c.slug === m[1])) import('./collection');
else if (m) import('./collection');
else import('./home').then(h => h.notFound?.());
