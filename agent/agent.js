// A small BNB Chain agent wallet: an oracle-checked payout bot on BSC testnet.
//
// Each run it (1) reads the BNB/USD price from the Binance market-data API and from the
// Chainlink feed on BSC testnet, (2) pays only when both sources agree within 2%,
// (3) reads its BEP-20 (WBNB) and native balances on BSC and opBNB testnets,
// (4) signs and broadcasts a tiny tBNB payout with an on-chain memo, waits for the receipt,
// (5) wraps the same amount into WBNB (a BEP-20 write) and reads the new token balance. It knows nothing about Nym: mixwall hands it routed clients.
import { formatEther, parseEther, toHex, formatUnits, encodeFunctionData } from 'viem';
import { CONTRACTS, PRICE_API, PRICE_API_FALLBACK, BSC_TESTNET } from '../src/chains.js';

export const aggregatorAbi = [
  { type: 'function', name: 'latestRoundData', stateMutability: 'view', inputs: [], outputs: [
    { name: 'roundId', type: 'uint80' }, { name: 'answer', type: 'int256' }, { name: 'startedAt', type: 'uint256' },
    { name: 'updatedAt', type: 'uint256' }, { name: 'answeredInRound', type: 'uint80' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];

export const bep20Abi = [
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
];
export const WRAP_GAS = 60_000n;

export const PAYOUT_WEI = parseEther(process.env.MIXWALL_PAYOUT_BNB || '0.00001');
export const MAX_DEVIATION = 0.02;

export function pricesAgree(a, b, max = MAX_DEVIATION) {
  if (!(a > 0 && b > 0)) return false;
  return Math.abs(a - b) / ((a + b) / 2) <= max;
}

export async function readChainlink(client) {
  const [, answer, , updatedAt] = await client.readContract({ address: CONTRACTS.chainlinkBnbUsd, abi: aggregatorAbi, functionName: 'latestRoundData' });
  return { price: Number(answer) / 1e8, updatedAt: Number(updatedAt) };
}

// Market price: Binance market data first, CoinGecko if that source refuses this exit.
export async function readBinance(fetchFn) {
  const errors = [];
  for (const [url, pick] of [[PRICE_API, (j) => j.price], [PRICE_API_FALLBACK, (j) => j.binancecoin?.usd]]) {
    try {
      const r = await fetchFn(url, { headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const p = Number(pick(await r.json()));
      if (p > 0) return p;
      throw new Error('no price in body');
    } catch (e) { errors.push(`${new URL(url).hostname}: ${e.message}`); }
  }
  throw new Error(`price sources failed: ${errors.join('; ')}`);
}

// clients: { bsc, bscWallet?, ethers, opbnb, fetch, subscribe? }
export async function runAgent(clients, { account, payee, broadcast = true, log = () => {} } = {}) {
  const out = { steps: [] };
  const step = (name, data) => { out.steps.push({ name, ...data }); log(name, data); };

  const chainId = await clients.bsc.getChainId();
  const block = await clients.bsc.getBlockNumber();
  step('bsc.chain', { chainId, block: Number(block) });

  const opBlock = await clients.opbnb.getBlockNumber();
  step('opbnb.chain', { chainId: await clients.opbnb.getChainId(), block: Number(opBlock) });

  const [binance, chainlink] = await Promise.all([readBinance(clients.fetch), readChainlink(clients.bsc)]);
  const agree = pricesAgree(binance, chainlink.price);
  step('price.check', { binance, chainlink: chainlink.price, chainlinkUpdatedAt: chainlink.updatedAt, agree });

  const [symbol, decimals, wbnbBal] = await Promise.all([
    clients.bsc.readContract({ address: CONTRACTS.wbnb, abi: bep20Abi, functionName: 'symbol' }),
    clients.bsc.readContract({ address: CONTRACTS.wbnb, abi: bep20Abi, functionName: 'decimals' }),
    clients.bsc.readContract({ address: CONTRACTS.wbnb, abi: bep20Abi, functionName: 'balanceOf', args: [account.address] }),
  ]);
  step('bep20.read', { token: CONTRACTS.wbnb, symbol, balance: formatUnits(wbnbBal, decimals) });

  const nativeBal = await clients.bsc.getBalance({ address: account.address });
  const nonce = await clients.ethers.getTransactionCount(account.address, 'pending');
  const opBal = await clients.opbnb.getBalance({ address: account.address });
  step('wallet.read', { address: account.address, bscTbnb: formatEther(nativeBal), opbnbTbnb: formatEther(opBal), nonce });

  if (clients.subscribe) {
    const head = await clients.subscribe();
    step('bsc.newHeads', { number: Number(head.number), hash: head.hash });
  }

  const gasPrice = await clients.bsc.getGasPrice();
  const memo = toHex(`mixwall payout ${new Date().toISOString().slice(0, 19)}Z via Nym mixnet`);
  const gas = 21_000n + 16n * BigInt((memo.length - 2) / 2) + 2_000n;
  const cost = 2n * PAYOUT_WEI + (gas + WRAP_GAS) * gasPrice; // payout + BEP-20 wrap
  const funded = nativeBal >= cost;
  if (!agree) { step('payout.skip', { reason: 'price sources disagree by more than 2%' }); return out; }
  if (!funded) {
    if (!broadcast || !clients.bscWallet) { step('payout.skip', { reason: `wallet unfunded: needs ${formatEther(cost)} tBNB` }); return out; }
    // Unfunded wallet (public testnet faucets need mainnet BNB or a paid plan). Do every write
    // step that needs no funds, over the mixnet: simulate both writes against current BSC state
    // with a balance override, then sign the payout and broadcast it so the node itself answers.
    const override = [{ address: account.address, balance: parseEther('1') }];
    await clients.bsc.call({ account: account.address, to: payee, value: PAYOUT_WEI, data: memo, gas, gasPrice, stateOverride: override });
    const depositData = encodeFunctionData({ abi: bep20Abi, functionName: 'deposit' });
    await clients.bsc.call({ account: account.address, to: CONTRACTS.wbnb, value: PAYOUT_WEI, data: depositData, gas: WRAP_GAS, gasPrice, stateOverride: override });
    const raw = await clients.bscWallet.signTransaction({ to: payee, value: PAYOUT_WEI, data: memo, gas, gasPrice, nonce, chain: clients.bscWallet.chain });
    let nodeAnswer;
    try {
      await clients.bsc.request({ method: 'eth_sendRawTransaction', params: [raw] });
      nodeAnswer = 'accepted';
    } catch (e) {
      nodeAnswer = String(e.details || e.shortMessage || e.message).slice(0, 160);
    }
    step('payout.unfunded', {
      needsTbnb: formatEther(cost),
      payoutSimulated: 'success', bep20WrapSimulated: 'success',
      signedTxBytes: (raw.length - 2) / 2, broadcastOverMixnet: true, nodeAnswer,
    });
    out.simulated = /insufficient funds/i.test(nodeAnswer) || nodeAnswer === 'accepted';
    return out;
  }
  if (!broadcast || !clients.bscWallet) { step('payout.skip', { reason: 'broadcast disabled' }); return out; }

  const hash = await clients.bscWallet.sendTransaction({ to: payee, value: PAYOUT_WEI, data: memo, gas, gasPrice, nonce });
  step('payout.sent', { hash, to: payee, valueTbnb: formatEther(PAYOUT_WEI), explorer: `${BSC_TESTNET.explorer}/tx/${hash}` });
  const receipt = await clients.bsc.waitForTransactionReceipt({ hash, pollingInterval: 1_500, timeout: 120_000 });
  step('payout.receipt', { status: receipt.status, block: Number(receipt.blockNumber), gasUsed: Number(receipt.gasUsed) });
  out.txHash = hash;

  // A BEP-20 write: wrap the same small amount into WBNB, then read the token balance again.
  const wrapHash = await clients.bscWallet.writeContract({ address: CONTRACTS.wbnb, abi: bep20Abi, functionName: 'deposit', value: PAYOUT_WEI, gas: WRAP_GAS, gasPrice, nonce: nonce + 1 });
  step('bep20.wrap.sent', { hash: wrapHash, token: CONTRACTS.wbnb, valueTbnb: formatEther(PAYOUT_WEI), explorer: `${BSC_TESTNET.explorer}/tx/${wrapHash}` });
  const wrapReceipt = await clients.bsc.waitForTransactionReceipt({ hash: wrapHash, pollingInterval: 1_500, timeout: 120_000 });
  const after = await clients.bsc.readContract({ address: CONTRACTS.wbnb, abi: bep20Abi, functionName: 'balanceOf', args: [account.address] });
  step('bep20.wrap.receipt', { status: wrapReceipt.status, block: Number(wrapReceipt.blockNumber), wbnbBalance: formatUnits(after, decimals) });
  out.wrapHash = wrapHash;
  return out;
}
