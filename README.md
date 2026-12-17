# mixwall

Every outbound flow of a BNB Chain agent wallet leaves through the Nym mixnet, or it does not leave.

An agent wallet talks to a lot of servers. RPC nodes, price APIs, WebSocket feeds, explorers. Each one sees the agent's IP address next to the wallet address it asks about. That pair is enough to link a wallet to a person, an office or a cloud account.

mixwall closes that gap for BNB Chain agents. It is three things:

1. **An egress proxy.** It runs on `127.0.0.1` and holds the only network path: a Nym mixnet tunnel. Point any tool at it: viem, ethers, Foundry, curl, Python, BNB Chain's MCP server.
2. **An SDK.** Drop-in viem transport, ethers provider, mixnet WebSocket subscriptions, and a guard that routes an unmodified Node.js program through the proxy and blocks everything else.
3. **An automatic Routing Report.** The four-part report from Nym's docs, produced by a real run: each flow classed mixnet or clearnet with a reason, the echo-service source IP with and without Nym, a bypass check that fails CI, and latency for six flows.

Testnet only: BSC testnet (chain 97) and opBNB testnet (chain 5611). No real funds.

Live site: https://mixwall.sharmakartikey54.workers.dev
Video pitch (2:59): https://github.com/kartikey54/mixwall/releases/download/v0.1.0/mixwall-pitch.mp4
Latest CI report: the `routing-reports` branch, `latest/routing-report.md`

## Quick start

Node.js 22.17+ or 24.2+ (the bypass check needs `net.client.socket` for every socket).

```sh
git clone https://github.com/kartikey54/mixwall && cd mixwall
npm ci
npm test                          # offline unit and integration tests
./bin/mixwall.js report                # live: agent over Nym, then the Routing Report
./bin/mixwall.js proxy                 # local egress proxy on :8545
./bin/mixwall.js run -- node agent/via-proxy.js        # any Node program, guarded
./bin/mixwall.js run -- npx -y @bnb-chain/mcp@1.6.0    # BNB Chain's MCP server, guarded
```

With the proxy running, every tool speaks to localhost:

```sh
curl localhost:8545/rpc/bsc-testnet -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
cast block-number --rpc-url http://127.0.0.1:8545/rpc/bsc-testnet
curl localhost:8545/fetch/https://data-api.binance.vision/api/v3/ticker/price?symbol=BNBUSDT
websocat ws://127.0.0.1:8545/ws/bsc-testnet       # eth_subscribe over the mixnet
curl localhost:8545/mixwall/status                # tunnel, flows, lock summary
```

To let the agent send its testnet payout, give it a funded BSC testnet key: `MIXWALL_AGENT_KEY=0x... ./bin/mixwall.js report`. Without funds it still does every write step that needs none, over the mixnet: it simulates the payout and the WBNB wrap against live BSC testnet state with a balance override, signs the payout, and broadcasts it, so the BSC node itself answers ("insufficient funds"). The report marks this run as simulated. Our own runs are in this mode: every public BSC testnet faucet asks for a mainnet balance or a paid plan, and this project spends no real funds.

A full report from a real run: [docs/sample-routing-report.md](docs/sample-routing-report.md).

## The agent

`agent/agent.js` is a small oracle-checked payout bot. Each run it:

1. reads the chain heads of BSC testnet and opBNB testnet;
2. reads BNB/USD from the Binance market-data API and from the Chainlink feed on BSC testnet, and pays only if both agree within 2%;
3. reads its WBNB (BEP-20) balance and its tBNB balances on both chains;
4. waits for a new BSC block over a WebSocket subscription;
5. signs a small tBNB payout with an on-chain memo, broadcasts it, and waits for the receipt;
6. wraps the same amount into WBNB (a BEP-20 write) and reads its new token balance.

It imports nothing from Nym. mixwall hands it routed clients (`src/report.js`), or it is pointed at the proxy like any other tool (`agent/via-proxy.js`).

## How it works

```mermaid
flowchart LR
  subgraph host[Agent host]
    A[Agent wallet<br/>viem, ethers, fetch, WebSocket] -->|SDK: mixFetch, mixGetUrl, MixWebSocket| T
    B[Any tool<br/>curl, Foundry, Python, BNB MCP server] -->|http://127.0.0.1:8545| P[mixwall proxy]
    P --> T[Nym tunnel<br/>one per process]
    L[Egress lock<br/>socket, UDP, DNS] -. blocks .-> X((direct path))
  end
  T -->|Sphinx packets| G[Entry gateway] --> M[Mix nodes] --> E[Exit gateway]
  E --> R1[BSC testnet RPC]
  E --> R2[opBNB testnet RPC]
  E --> R3[Binance API]
  E --> R4[BSC WebSocket]
```

Three locks stop a leak, and CI tests each one:

| Lock | Where | What it does |
|---|---|---|
| In-process egress lock (`src/lock.js`) | the agent's Node process | After the tunnel is up, `Socket#connect`, `dgram` send, `dns.lookup`, `dns.resolve*` and `dns.Resolver` refuse any host but the tunnel's own and loopback. The `net.client.socket` diagnostics channel records every socket for the report. |
| Child-process guard (`src/guard.js`) | any Node program, via `mixwall run` or `NODE_OPTIONS=--import` | Rewrites global `fetch` to the proxy and applies the same lock. The program needs no change. BNB Chain's MCP server runs this way. |
| Operating-system lock (CI job `os-enforced`) | Linux, iptables owner match | The agent's user can reach loopback only, and no DNS. Only the proxy, as another user, can reach the network. `curl`, Python and DNS lookups fail when they try to go direct. |

The proxy fails closed. It refuses `CONNECT` and absolute-form proxy requests (it cannot tunnel raw TCP, and it will not open them directly), refuses plain `http://` targets (the exit gateway would read them), and never falls back to the clearnet. At start it sends one warm-up request, as Nym's guide advises, and exits non-zero if that fails.

## The Routing Report

`./bin/mixwall.js report` follows Nym's Routing Report guide (nym.com/docs/developers/routing-report) and its checklist. It runs in phases: tunnel setup, app (the agent and all mixnet flows), baseline (the same flows direct, after every app flow, so an app-phase leak cannot ride a baseline socket), and report (one public topology lookup to name the exit gateway). It writes `reports/routing-report.md` and `.json` and exits non-zero if any part fails.

| Part | What it shows | How mixwall gets it |
|---|---|---|
| 1. Outbound flows | Every destination, mixnet or clearnet, with a reason for each clearnet flow | Flow registry fed by the SDK, plus the lock's socket log. An undeclared host fails the part. |
| 2. Source IP | The address an echo service sees through Nym and direct | Three echo services in order. The mixnet address is also matched against the exit gateway's announced IP in Nym's topology, which proves a Nym exit carried it. The direct address is redacted to `203.0.113.7` (as Nym advises) unless `--no-redact`. The part passes only if the addresses differ and are the same family or the mixnet one is the exit gateway's. |
| 3. Bypass check | The check that catches or stops a request around the mixnet | `net.client.socket` and `udp.socket` diagnostics (detect) plus the egress lock (prevent). Limits are printed with the result. |
| 4. Latency | Each flow through the mixnet and direct, median of N runs | Six flows: BSC `eth_blockNumber` (viem), Chainlink `eth_call`, `eth_getBalance` (ethers), opBNB `eth_blockNumber`, Binance HTTPS, BSC `newHeads` over WSS. Tunnel setup and the cold first request on their own lines. |
| 5. End to end | The agent's run on BNB Chain | Passes only when the payout is confirmed on chain (or broadcasting is off on purpose). |

The report also lists what the destinations still see: request timing and content, and anything public on chain. On-chain address privacy is out of scope for this track, and for mixwall.

### Clearnet exceptions

| Flow | Why it stays on the clearnet |
|---|---|
| Nym topology (`validator.nymtech.net`) | The tunnel itself: the client needs the topology before it can send a packet. |
| Entry gateway WebSocket | The tunnel itself: it carries the Sphinx packets. It sees our IP, not our destinations. |
| Direct baselines | Measurement only, in their own phase, after every app flow. |
| Exit gateway lookup | Report tooling only, after the agent finished. |

## CI

`.github/workflows/ci.yml` runs on every push and daily:

- `unit`: the offline tests on Node 22.17 and 24.
- `routing-report`: the live report over the real mixnet from a GitHub runner, with the testnet payout on `main`. The report goes to the job summary, as an artifact, and to the `routing-reports` branch.
- `bypass-detector`: plants a direct RPC call. The report must fail and name `bsc-dataseed.bnbchain.org`, in enforce mode (blocked) and in detect mode (caught).
- `os-enforced`: the iptables lock, the agent and BNB Chain's MCP server run as a user with no direct egress.
- `secrets-scan`: gitleaks over the full history.

## BNB Chain stack used

- BSC testnet and opBNB testnet JSON-RPC, and BSC testnet WebSocket subscriptions.
- BEP-20 reads (WBNB) and the Chainlink BNB/USD feed on BSC testnet.
- viem's `bscTestnet` and `opBNBTestnet` chain definitions, and ethers v6.
- BNB Chain's official MCP server (`@bnb-chain/mcp`), unmodified, routed through mixwall.
- Explorer links on testnet.bscscan.com.

## Limits

- One tunnel per process, as the Nym SDK requires. The proxy shares one tunnel across tools.
- The proxy carries HTTP(S) and WebSocket. It cannot carry raw TCP, so it refuses `CONNECT` rather than open it directly.
- The in-process lock allows the tunnel's own hosts after setup; a socket opened before the app phase and reused later would not show. The OS lock (CI job `os-enforced`) does not depend on sockets being new.
- Latency through the mixnet is roughly 0.4 to 1 s per warm request against tens of milliseconds direct, and the first request after setup takes several seconds. Fine for an agent; not for latency-sensitive trading, which is out of scope here anyway.

## Layout

```
src/lock.js      egress lock: detect and prevent
src/tunnel.js    one tunnel per process, setup timing, exit gateway id
src/sdk.js       viem transport, ethers provider, WebSocket, global fetch
src/proxy.js     local egress proxy: /rpc, /fetch, /ws, /mixwall/status
src/guard.js     NODE_OPTIONS guard for child processes
src/report.js    the four-part Routing Report
agent/           the BNB agent wallet
examples/        BNB Chain MCP server through mixwall
site/            the demo site, with an in-browser check (leak guard and CSP)
test/            offline tests
```

## License

Apache-2.0.
