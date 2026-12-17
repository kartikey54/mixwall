#!/usr/bin/env node
// The same agent, configured the way any existing BNB tool would be: RPC URLs point at the
// local mixwall proxy. It imports nothing from Nym. Run it under `mixwall run` (in-process
// guard) or as a user whose only allowed egress is loopback (CI: iptables owner match).
import { createPublicClient, createWalletClient, http, keccak256 } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { JsonRpcProvider } from 'ethers';
import { WebSocket } from 'ws';
import { BSC_TESTNET, OPBNB_TESTNET } from '../src/chains.js';
import { runAgent } from './agent.js';

const proxy = process.env.MIXWALL_PROXY || 'http://127.0.0.1:8545';
const bscUrl = `${proxy}/rpc/bsc-testnet`;
const key = process.env.MIXWALL_AGENT_KEY || generatePrivateKey();
const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);

function subscribeOnce() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${proxy.replace(/^http/, 'ws')}/ws/bsc-testnet`);
    const t = setTimeout(() => { ws.terminate(); reject(new Error('ws timeout')); }, 90_000);
    ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] })));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.method === 'eth_subscription') { clearTimeout(t); ws.close(); resolve(m.params.result); }
    });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const clients = {
  bsc: createPublicClient({ chain: BSC_TESTNET.chain, transport: http(bscUrl, { timeout: 90_000 }) }),
  bscWallet: createWalletClient({ chain: BSC_TESTNET.chain, account, transport: http(bscUrl, { timeout: 90_000 }) }),
  ethers: new JsonRpcProvider(bscUrl, BSC_TESTNET.chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 }),
  opbnb: createPublicClient({ chain: OPBNB_TESTNET.chain, transport: http(`${proxy}/rpc/opbnb-testnet`, { timeout: 90_000 }) }),
  // Plain global fetch to a public HTTPS API: the guard (or nothing at all, under iptables) decides.
  fetch: (url, init) => fetch(url, init),
  subscribe: subscribeOnce,
};

const payee = process.env.MIXWALL_PAYEE || privateKeyToAccount(keccak256(account.address)).address;
const broadcast = process.env.MIXWALL_BROADCAST !== '0';
let out;
try {
  out = await runAgent(clients, { account, payee, broadcast, log: (n, d) => console.log(`agent ${n} ${JSON.stringify(d)}`) });
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: e.message }));
  process.exit(1);
}
// ok when the payout is on chain, or simulated and rejected by the node only for funds,
// or broadcasting was turned off on purpose.
const ok = Boolean(out.txHash) || Boolean(out.simulated) || !broadcast;
console.log(JSON.stringify({ ok, txHash: out.txHash ?? null }));
process.exit(ok ? 0 : 1);
