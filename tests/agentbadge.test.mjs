// ERC-8004 badge on the item card of a bridged copy.
// Run: node --test --experimental-strip-types tests/agentbadge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentBadgeHtml } from '../src/agentbadge.ts';

const name = k => ({ robinhood: 'Robinhood', base: 'Base' }[k] || k);
const info = (locked = true) => ({
  agent: { agentId: 21604, agentRegistry: 'eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', agentURI: 'https://ohmies.squareapes.com/agent/152.json', chain: 'robinhood', explorer: 'https://robinhoodchain.blockscout.com/token/0x8004a169fb4a3325136eb29fa0ceb6d2e539a432/instance/21604' },
  original: { chain: 'robinhood', explorer: 'https://robinhoodchain.blockscout.com/token/0x1170ecbfdcec893c6f8d2c9f11c491d387582f9a/instance/152', locked },
});

test('mirror chain: "ERC-8004 agent (Robinhood #id)" linking to the registry, plus the original and agent card', () => {
  const h = agentBadgeHtml(info(), true, name);
  assert.match(h, /ERC-8004 agent \(Robinhood #21604\)/);
  assert.match(h, /href="https:\/\/robinhoodchain\.blockscout\.com\/token\/0x8004a169[^"]*\/instance\/21604"/);
  assert.match(h, /title="eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"/);
  assert.match(h, /Original on Robinhood/); assert.match(h, /Agent card/); assert.match(h, /locked in the MultiSea escrow/);
});

test('native chain: plain "ERC-8004 agent #id" and no original link', () => {
  const h = agentBadgeHtml(info(false), false, name);
  assert.match(h, /ERC-8004 agent #21604/); assert.doesNotMatch(h, /Original on/); assert.doesNotMatch(h, /locked in the MultiSea escrow/);
});

test('nothing for tokens without an agent; non-https links and markup are not injected', () => {
  assert.equal(agentBadgeHtml(null, true, name), ''); assert.equal(agentBadgeHtml({ agent: null }, true, name), '');
  const evil = info(); evil.agent.explorer = 'javascript:alert(1)'; evil.agent.agentURI = '"><script>'; evil.agent.chain = '<b>x</b>';
  const h = agentBadgeHtml(evil, true, k => k);
  assert.doesNotMatch(h, /javascript:|<script|<b>x/);
});
