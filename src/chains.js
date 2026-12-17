// BNB Chain testnet endpoints used by the agent and the report. Testnet only.
import { bscTestnet, opBNBTestnet } from 'viem/chains';

export const BSC_TESTNET = {
  key: 'bsc-testnet',
  chain: bscTestnet,
  chainId: 97,
  rpc: process.env.MIXWALL_BSC_RPC || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  wss: process.env.MIXWALL_BSC_WSS || 'wss://bsc-testnet-rpc.publicnode.com',
  explorer: 'https://testnet.bscscan.com',
};

export const OPBNB_TESTNET = {
  key: 'opbnb-testnet',
  chain: opBNBTestnet,
  chainId: 5611,
  rpc: process.env.MIXWALL_OPBNB_RPC || 'https://opbnb-testnet-rpc.bnbchain.org',
  explorer: 'https://testnet.opbnbscan.com',
};

export const CHAINS = { [BSC_TESTNET.key]: BSC_TESTNET, [OPBNB_TESTNET.key]: OPBNB_TESTNET };

// Contracts on BSC testnet that the agent reads.
export const CONTRACTS = {
  // Chainlink BNB / USD price feed (AggregatorV3Interface), BSC testnet.
  chainlinkBnbUsd: '0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526',
  // Wrapped BNB, a BEP-20 token, BSC testnet.
  wbnb: '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd',
};

// Binance public market-data mirror (no key, read only).
export const PRICE_API = 'https://data-api.binance.vision/api/v3/ticker/price?symbol=BNBUSDT';
// Fallback when an exit gateway is refused by the first source.
export const PRICE_API_FALLBACK = 'https://api.coingecko.com/api/v3/simple/price?ids=binancecoin&vs_currencies=usd';

// Echo services for the source-IP check, tried in order.
export const ECHO_SERVICES = ['https://api.ipify.org', 'https://icanhazip.com', 'https://checkip.amazonaws.com'];

// The tunnel's own bootstrap endpoint (Nym mainnet topology).
export const NYM_API = 'https://validator.nymtech.net';
