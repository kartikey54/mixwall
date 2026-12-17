#!/usr/bin/env node
// BNB Chain's official MCP server (@bnb-chain/mcp), unmodified, used by an agent through
// mixwall. Run: mixwall run -- node examples/bnbchain-mcp.js
// The guard is inherited by the MCP server process through NODE_OPTIONS, so its viem RPC
// calls are rewritten to the local proxy and its direct sockets are blocked.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: process.env.BNBCHAIN_MCP_CMD || 'npx',
  args: process.env.BNBCHAIN_MCP_CMD ? [] : ['-y', '@bnb-chain/mcp@1.6.0'],
  env: { ...process.env, LOG_LEVEL: 'ERROR' }, // pass NODE_OPTIONS (the guard) to the server
  stderr: 'ignore',
});
const client = new Client({ name: 'mixwall-example', version: '0.1.0' });
await client.connect(transport);

const call = async (name, args) => {
  const t0 = performance.now();
  let r;
  try { r = await client.callTool({ name, arguments: args }); } catch (e) { r = { isError: true, content: [{ text: e.message }] }; }
  const text = r.content?.map((c) => c.text).join('') ?? '';
  console.log(`mcp ${name} ${Math.round(performance.now() - t0)} ms ${r.isError ? 'ERROR ' : ''}${text.replace(/\s+/g, ' ').slice(0, 160)}`);
  return r;
};

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log(`mcp server exposes ${tools.length} tools`);
const results = [
  await call('get_chain_info', { network: 'bsc-testnet' }),
  await call('get_latest_block', { network: 'bsc-testnet', includeTransactionHashes: false }),
  await call('get_erc20_token_info', { tokenAddress: '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd', network: 'bsc-testnet' }),
  await call('get_chain_info', { network: 'opbnb-testnet' }),
];
await client.close();
const failed = results.filter((r) => r.isError).length;
console.log(JSON.stringify({ ok: failed === 0, calls: results.length, failed }));
process.exit(failed ? 1 : 0);
