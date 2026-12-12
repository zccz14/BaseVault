#!/usr/bin/env node
/**
 * One-command BaseVault bootstrap script.
 *
 * Generates role-separated keys locally (never leaves your machine), optionally deploys
 * BaseVault + BaseVaultDepositRouter (deterministic same address across all EVM chains) +
 * BaseVaultCctpRouter via Foundry, patches `wrangler.jsonc`, migrates D1, uploads Worker
 * secrets, and deploys the Cloudflare Worker.
 *
 * Usage:
 *   pnpm bootstrap -- --network base-sepolia
 *   pnpm bootstrap -- --network mainnet
 *   pnpm bootstrap -- --network mainnet --skip-deploy-worker
 *   pnpm bootstrap -- --generate-keys-only
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const STATE_FILE = resolve(ROOT, '.basevault-bootstrap.json');
const WRANGLER_FILE = resolve(ROOT, 'wrangler.jsonc');

const NETWORKS = {
  'base-sepolia': {
    label: 'Base Sepolia (Testnet)',
    hubChainId: '84532',
    hubRpc: 'https://sepolia.base.org',
    hubUsdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    hubExplorer: 'https://sepolia.basescan.org',
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    messageTransmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
    irisApi: 'https://iris-api-sandbox.circle.com',
    depositRails: [
      { rail: 'base-usdc', name: 'Base Sepolia', rpc: 'https://sepolia.base.org' },
    ],
  },
  mainnet: {
    label: 'Base Mainnet + Arbitrum / OP / Polygon',
    hubChainId: '8453',
    hubRpc: 'https://mainnet.base.org',
    hubUsdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    hubExplorer: 'https://basescan.org',
    tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    messageTransmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
    irisApi: 'https://iris-api.circle.com',
    depositRails: [
      { rail: 'base-usdc', name: 'Base', rpc: 'https://mainnet.base.org' },
      { rail: 'arb-usdc', name: 'Arbitrum One', rpc: 'https://arb1.arbitrum.io/rpc' },
      { rail: 'op-usdc', name: 'OP Mainnet', rpc: 'https://mainnet.optimism.io' },
      { rail: 'polygon-usdc', name: 'Polygon PoS', rpc: 'https://polygon-bor-rpc.publicnode.com' },
    ],
  },
};

function bytesToHex(bytes) {
  return '0x' + Buffer.from(bytes).toString('hex');
}

function evmAddressFromKey(privHex) {
  const clean = privHex.replace(/^0x/, '');
  const uncompressed = secp256k1.getPublicKey(Buffer.from(clean, 'hex'), false);
  const hash = keccak_256(uncompressed.subarray(1));
  return '0x' + Buffer.from(hash.subarray(12)).toString('hex');
}

function generateKeys() {
  const withdrawSignerKey = bytesToHex(randomBytes(32));
  const relayerEthKey = bytesToHex(randomBytes(32));
  const apiKey = `bv_${randomBytes(24).toString('base64url')}`;
  const webhookSecret = `whsec_${randomBytes(24).toString('base64url')}`;
  return {
    withdrawSignerKey,
    withdrawSignerAddress: evmAddressFromKey(withdrawSignerKey),
    relayerEthKey,
    relayerEthAddress: evmAddressFromKey(relayerEthKey),
    apiKey,
    webhookSecret,
  };
}

function parseArgs(argv) {
  const args = { network: 'base-sepolia', keysOnly: false, skipContracts: false, skipWorker: false, baseOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--network' && argv[i + 1]) args.network = argv[++i];
    else if (a === '--generate-keys-only') args.keysOnly = true;
    else if (a === '--skip-contracts') args.skipContracts = true;
    else if (a === '--skip-deploy-worker') args.skipWorker = true;
    else if (a === '--base-only') args.baseOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log(`BaseVault Bootstrap

Options:
  --network <base-sepolia|mainnet>  Target network profile (default: base-sepolia)
  --base-only                       Deploy DepositRouter on Base only (skip spoke chains)
  --generate-keys-only              Only generate role-separated keys into .basevault-bootstrap.json
  --skip-contracts                  Skip Foundry contract deployment (reuse saved addresses)
  --skip-deploy-worker              Update wrangler.jsonc but skip Cloudflare D1/secret/deploy
`);
      process.exit(0);
    }
  }
  return args;
}

function runForgeScript(scriptTarget, rpcUrl, privateKey, extraEnv) {
  const out = execFileSync(
    'forge',
    ['script', '--root', 'contracts', scriptTarget, '--rpc-url', rpcUrl, '--private-key', privateKey, '--broadcast'],
    {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
    },
  );
  return out;
}

function extractFirstAddress(output, label) {
  const match = output.match(new RegExp(`${label}:\\s+contract\\s+\\w+\\s+(0x[0-9a-fA-F]{40})`));
  if (match) return match[1];
  const fallback = output.match(/0x[0-9a-fA-F]{40}/);
  if (!fallback) throw new Error(`Could not parse ${label} address from forge output:\n${output}`);
  return fallback[0];
}

function putWranglerSecret(name, value) {
  const res = spawnSync('pnpm', ['exec', 'wrangler', 'secret', 'put', name], {
    cwd: ROOT,
    input: `${value}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (res.status !== 0) {
    throw new Error(`wrangler secret put ${name} failed`);
  }
}

function patchWranglerVars(updates) {
  let content = readFileSync(WRANGLER_FILE, 'utf8');
  for (const [key, val] of Object.entries(updates)) {
    const pattern = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
    if (!pattern.test(content)) {
      throw new Error(`Key "${key}" not found in wrangler.jsonc`);
    }
    content = content.replace(pattern, `$1"${val}"`);
  }
  writeFileSync(WRANGLER_FILE, content);
}

const args = parseArgs(process.argv.slice(2));
const profile = NETWORKS[args.network];
if (!profile) {
  console.error(`Unknown --network "${args.network}". Expected one of: ${Object.keys(NETWORKS).join(', ')}`);
  process.exit(1);
}

let state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
if (!state.keys) {
  state.keys = generateKeys();
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  console.log(`\nGenerated role-separated keys in ${STATE_FILE} (gitignored, mode 0600):`);
} else {
  console.log(`\nReusing existing keys from ${STATE_FILE}:`);
}

console.log(`  WITHDRAW_SIGNER_ADDRESS (immutable SIGNER, needs 0 ETH): ${state.keys.withdrawSignerAddress}`);
console.log(`  RELAYER_ETH_ADDRESS     (permissionless gas payer):      ${state.keys.relayerEthAddress}`);
console.log(`  APP API_KEY             (Bearer token for your app):     ${state.keys.apiKey}`);

if (args.keysOnly) {
  console.log('\nDone (--generate-keys-only). Fund RELAYER_ETH_ADDRESS (or set DEPLOYER_KEY) before deploying contracts.');
  process.exit(0);
}

const deployerKey = process.env.DEPLOYER_KEY?.trim() || state.keys.relayerEthKey;
const railsToDeploy = args.baseOnly ? profile.depositRails.slice(0, 1) : profile.depositRails;

if (!args.skipContracts) {
  console.log(`\n[1/4] Running Foundry contract tests...`);
  execFileSync('forge', ['test', '--root', 'contracts'], { cwd: ROOT, stdio: 'inherit' });

  console.log(`\n[2/4] Deploying BaseVault on ${profile.label}...`);
  const vaultOut = runForgeScript('script/DeployBaseVault.s.sol:DeployBaseVault', profile.hubRpc, deployerKey, {
    USDC_ADDRESS: profile.hubUsdc,
    WITHDRAW_SIGNER_ADDRESS: state.keys.withdrawSignerAddress,
  });
  const vaultAddress = extractFirstAddress(vaultOut, 'vault');
  console.log(`  BaseVault deployed: ${vaultAddress}`);

  console.log(`\n[3/4] Deploying deterministic BaseVaultDepositRouter across ${railsToDeploy.length} chain(s)...`);
  let depositRouterAddress = '';
  for (const rail of railsToDeploy) {
    console.log(`  -> ${rail.name} (${rail.rpc})`);
    const routerOut = runForgeScript('script/DeployDepositRouter.s.sol:DeployDepositRouter', rail.rpc, deployerKey, {
      VAULT_ADDRESS: vaultAddress,
    });
    const addr = extractFirstAddress(routerOut, 'router');
    if (depositRouterAddress && addr.toLowerCase() !== depositRouterAddress.toLowerCase()) {
      throw new Error(`DepositRouter address mismatch on ${rail.name}: ${addr} !== ${depositRouterAddress}`);
    }
    depositRouterAddress = addr;
    console.log(`     BaseVaultDepositRouter: ${addr}`);
  }

  console.log(`\n[4/4] Deploying BaseVaultCctpRouter on Base...`);
  const cctpOut = runForgeScript('script/DeployCctpRouter.s.sol:DeployCctpRouter', profile.hubRpc, deployerKey, {
    VAULT_ADDRESS: vaultAddress,
    DEPOSIT_ROUTER_ADDRESS: depositRouterAddress,
    TOKEN_MESSENGER_V2_ADDRESS: profile.tokenMessenger,
  });
  const cctpRouterAddress = extractFirstAddress(cctpOut, 'router');
  console.log(`  BaseVaultCctpRouter deployed: ${cctpRouterAddress}`);

  state.contracts = {
    network: args.network,
    vaultAddress,
    depositRouterAddress,
    cctpRouterAddress,
    enabledRails: railsToDeploy.map((r) => r.rail),
  };
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

if (!state.contracts?.vaultAddress || !state.contracts?.depositRouterAddress) {
  throw new Error('No deployed contract addresses found. Run without --skip-contracts first.');
}

patchWranglerVars({
  BASE_CHAIN_ID: profile.hubChainId,
  BASE_RPC_URL: profile.hubRpc,
  BASE_USDC_ADDRESS: profile.hubUsdc,
  BASE_EXPLORER_URL: profile.hubExplorer,
  BASE_VAULT_ADDRESS: state.contracts.vaultAddress,
  DEPOSIT_ROUTER_ADDRESS: state.contracts.depositRouterAddress,
  WITHDRAW_SIGNER_ADDRESS: state.keys.withdrawSignerAddress,
  CCTP_ROUTER_ADDRESS: state.contracts.cctpRouterAddress ?? '',
  CCTP_TOKEN_MESSENGER_ADDRESS: profile.tokenMessenger,
  CCTP_MESSAGE_TRANSMITTER_ADDRESS: profile.messageTransmitter,
  CCTP_IRIS_API_URL: profile.irisApi,
  DEPOSIT_ENABLED_RAILS: (state.contracts.enabledRails ?? ['base-usdc']).join(','),
});
console.log('\nUpdated wrangler.jsonc with deployed contract addresses.');

if (args.skipWorker) {
  console.log('\nSkipped Cloudflare Worker deployment (--skip-deploy-worker).');
  process.exit(0);
}

console.log('\nApplying D1 migrations, pushing Worker secrets, building & deploying...');
execFileSync('pnpm', ['db:migrate:remote'], { cwd: ROOT, stdio: 'inherit' });
putWranglerSecret('API_KEY', state.keys.apiKey);
putWranglerSecret('WITHDRAW_SIGNER_KEY', state.keys.withdrawSignerKey);
putWranglerSecret('RELAYER_ETH_KEY', state.keys.relayerEthKey);
putWranglerSecret('WEBHOOK_SECRET', state.keys.webhookSecret);
execFileSync('pnpm', ['deploy'], { cwd: ROOT, stdio: 'inherit' });

console.log('\nBaseVault is live! Keep .basevault-bootstrap.json backed up offline and never commit it.');
