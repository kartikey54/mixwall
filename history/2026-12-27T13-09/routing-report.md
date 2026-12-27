# Routing Report: mixwall BNB agent wallet

Run: ci 56ed419, 2026-12-27T13:08:07.936Z. Node 24.24.0. Overall: **PASS**.

Tunnel ready after 5491 ms. First request after setup (cold): 12177 ms.
Exit gateway: silentrelay4.testnet25.capetown (DE), node 3169, id `6yeQeryRJqTqLmN9MBFaTjKAsjhiu92hCA99hnJBTvhT`.

## 1. Outbound flows: PASS

| Flow | Destination | Route | Via | Calls | Reason for clearnet |
|---|---|---|---|---|---|
| BSC testnet JSON-RPC (ethers) | data-seed-prebsc-1-s1.bnbchain.org | mixnet | mixGetUrl | 6 |  |
| BSC testnet JSON-RPC (viem) | data-seed-prebsc-1-s1.bnbchain.org | mixnet | mixFetch | 23 |  |
| opBNB testnet JSON-RPC (viem) | opbnb-testnet-rpc.bnbchain.org | mixnet | mixFetch | 8 |  |
| Binance market data API | data-api.binance.vision | mixnet | mixFetch | 6 |  |
| BSC testnet newHeads (WebSocket) | bsc-testnet-rpc.publicnode.com | mixnet | MixWebSocket | 6 |  |
| Echo service (source-IP check) | api.ipify.org | mixnet | mixFetch | 1 |  |
| Nym topology and exit discovery (nym-api) | validator.nymtech.net | clearnet |  |  | The tunnel itself: the client needs the topology before it can send a packet into the mixnet. |
| Entry gateway connection | nym-exit.ua10.bhsysmx.st | clearnet |  |  | The tunnel itself: carries the Sphinx packets. The gateway sees our IP, not the destinations. |
| Direct baselines (echo service, BSC, opBNB, Binance, WSS) | same hosts as above | clearnet |  |  | Measurement only: run in a separate baseline phase after every app flow, to compare source IP and latency. |
| Exit gateway lookup for this report | validator.nymtech.net | clearnet |  |  | Report tooling only: reads public topology after the agent finished, to name the exit gateway. |

## 2. Source IP seen by an echo service (https://api.ipify.org): PASS

| Path | IP |
|---|---|
| Mixnet | 89.58.44.114 |
| Direct | 203.0.113.7 (redacted documentation address; compared before redaction) |

Result: the IPs differ. The mixnet IP is the announced IP of the Nym exit gateway that the tunnel used (positive proof of a Nym exit).

## 3. Bypass check: PASS

Mechanism: net.client.socket + udp.socket diagnostics channels (detection); patched Socket#connect, dgram send, dns.lookup, dns.resolve* and dns.Resolver (prevention). Mode: enforce.

| Kind | Host | Phase | Action | Count |
|---|---|---|---|---|
| tcp | validator.nymtech.net:443 | setup | tunnel | 3 |
| tcp | nym-exit.ua10.bhsysmx.st:9001 | setup | tunnel | 2 |
| tcp | api.ipify.org:443 | baseline | baseline | 1 |
| tcp | data-seed-prebsc-1-s1.bnbchain.org:8545 | baseline | baseline | 2 |
| tcp | opbnb-testnet-rpc.bnbchain.org:443 | baseline | baseline | 1 |
| tcp | data-api.binance.vision:443 | baseline | baseline | 2 |
| tcp | bsc-testnet-rpc.publicnode.com:443 | baseline | baseline | 5 |
| tcp | validator.nymtech.net:443 | report | report | 1 |

Result: PASS, no connection after setup to a host other than the tunnel hosts and loopback.

Limits: the tunnel hosts stay allowed after setup; a socket reused from before the app phase would not show; other threads need their own guard (child processes get one through `mixwall run`).

## 4. Latency (median of 5 runs): PASS

| Flow | Mixnet ms | Direct ms | Overhead |
|---|---|---|---|
| BSC eth_blockNumber (viem) | 646 | 11 | 58.7x |
| BSC Chainlink BNB/USD eth_call | 621 | 13 | 47.8x |
| BSC eth_getBalance (ethers) | 682 | 11 | 62.0x |
| opBNB eth_blockNumber (viem) | 805 | 158 | 5.1x |
| Binance BNBUSDT price (HTTPS GET) | 630 | 161 | 3.9x |
| BSC newHeads first event (WSS, includes wait for next block) | 2632 | 444 | 5.9x |

## 5. End to end on BNB Chain: PASS

Agent wallet `0x09C74fD2DA07b89EE47141D877F6C5913E7228b3`, payee `0x1b23733c70ae975C8b6CaE4d719Fdc92a4673330`. Writes: **simulated (wallet unfunded)**.

The agent wallet holds no tBNB: every public BSC testnet faucet asks for a mainnet balance or a paid plan, and this project spends no real funds. Both writes (the payout and the WBNB wrap) were simulated against live BSC testnet state with a balance override, and the signed payout was broadcast through the mixnet; the node's own answer is below. With a funded key the same run confirms both on chain.

- bsc.chain: {"chainId":97,"block":150923773}
- opbnb.chain: {"chainId":5611,"block":238270340}
- price.check: {"binance":469.3,"chainlink":468.84447905,"chainlinkUpdatedAt":1798374560,"agree":true}
- bep20.read: {"token":"0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd","symbol":"WBNB","balance":"0"}
- wallet.read: {"address":"0x09C74fD2DA07b89EE47141D877F6C5913E7228b3","bscTbnb":"0","opbnbTbnb":"0","nonce":0}
- bsc.newHeads: {"number":150923826,"hash":"0xfb33fb2f9cf0d4c7417c8123a57bb8a0aadc16798b45707cce8c0ac47d0358cc"}
- payout.unfunded: {"needsTbnb":"0.00002838","payoutSimulated":"success","bep20WrapSimulated":"success","signedTxBytes":158,"broadcastOverMixnet":true,"nodeAnswer":"insufficient funds for gas * price + value: balance 0, tx cost 12380000000000, overshot 12380000000000"}

## What the destinations still see

- BSC and opBNB RPC, Binance and the echo service see the exit gateway's IP, not ours, plus request timing and content.
- The signed transaction is public once broadcast: on-chain address privacy is out of scope for this track and for mixwall.
- The entry gateway and the nym-api see our IP, but not where the requests go.
