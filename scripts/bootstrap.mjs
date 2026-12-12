#!/usr/bin/env node
/**
 * One-command BaseVault bootstrap script.
 *
 * Generates two strictly role-separated EVM keys locally (never leaves your machine),
 * optionally deploys BaseVault + BaseVaultDepositRouter (deterministic same address across
 * all EVM chains) + BaseVaultCctpRouter via Foundry, patches `cloudflare.config.ts` (and
 * optionally D1 ID in `package.json`), migrates D1, builds via `cf build`, and deploys the
 * Cloudflare Worker + secrets atomically via `cf deploy --prebuilt --secrets-file`.
 *
 * Usage:
 *   pnpm bootstrap -- --generate-keys-only
 *   pnpm bootstrap -- --network base-sepolia --d1-id <D1_UUID>
 *   pnpm bootstrap -- --network mainnet --d1-id <D1_UUID>
 *   pnpm bootstrap -- --network mainnet --skip-deploy-worker
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const STATE_FILE = resolve(ROOT, '.basevault-bootstrap.json');
const CF_CONFIG_FILE = resolve(ROOT, 'cloudflare.config.ts');
const PKG_FILE = resolve(ROOT, 'package.json');
const PLACEHOLDER_D1_ID = '00000000-0000-4000-8000-000000000000';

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
  const args = {
    network: 'base-sepolia',
    d1Id: '',
    keysOnly: false,
    skipContracts: false,
    skipWorker: false,
    baseOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--network' && argv[i + 1]) args.network = argv[++i];
    else if (a === '--d1-id' && argv[i + 1]) args.d1Id = argv[++i].trim();
    else if (a === '--generate-keys-only') args.keysOnly = true;
    else if (a === '--skip-contracts') args.skipContracts = true;
    else if (a === '--skip-deploy-worker') args.skipWorker = true;
    else if (a === '--base-only') args.baseOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log(`BaseVault Bootstrap (Cloudflare cf CLI + Foundry)

Options:
  --network <base-sepolia|mainnet>  Target network profile (default: base-sepolia)
  --d1-id <uuid>                    Cloudflare D1 database UUID (patches cloudflare.config.ts & package.json)
  --base-only                       Deploy DepositRouter on Base only (skip spoke chains)
  --generate-keys-only              Only generate role-separated keys into .basevault-bootstrap.json
  --skip-contracts                  Skip Foundry contract deployment (reuse saved addresses)
  --skip-deploy-worker              Update cloudflare.config.ts but skip Cloudflare D1/secret/deploy
`);
      process.exit(0);
    }
  }
  return args;
}

function runForgeScript(scriptTarget, rpcUrl, privateKey, extraEnv) {
  return execFileSync(
    'forge',
    ['script', '--root', 'contracts', scriptTarget, '--rpc-url', rpcUrl, '--private-key', privateKey, '--broadcast'],
    {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
    },
  );
}

function extractFirstAddress(output, label) {
  const match = output.match(new RegExp(`${label}:\\s+contract\\s+\\w+\\s+(0x[0-9a-fA-F]{40})`));
  if (match) return match[1];
  const fallback = output.match(/0x[0-9a-fA-F]{40}/);
  if (!fallback) throw new Error(`Could not parse ${label} address from forge output:\n${output}`);
  return fallback[0];
}

function patchCloudflareConfigTextVars(updates) {
  let content = readFileSync(CF_CONFIG_FILE, 'utf8');
  for (const [key, val] of Object.entries(updates)) {
    const escaped = val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const pattern = new RegExp(`(${key}:\\s*bindings\\.text\\([\\s\\S]*?)'[^']*'([\\s\\S]*?\\))`);
    if (!pattern.test(content)) {
      throw new Error(`Key "${key}" not found in cloudflare.config.ts`);
    }
    content = content.replace(pattern, `$1'${escaped}'$2`);
  }
  writeFileSync(CF_CONFIG_FILE, content);
}

function patchD1DatabaseId(d1Id) {
  let cfConfig = readFileSync(CF_CONFIG_FILE, 'utf8');
  const d1Pattern = /(DB:\s*bindings\.d1\(\{\s*id:\s*)'[^']*'/;
  if (!d1Pattern.test(cfConfig)) {
    throw new Error('DB binding id not found in cloudflare.config.ts');
  }
  cfConfig = cfConfig.replace(d1Pattern, `$1'${d1Id}'`);
  writeFileSync(CF_CONFIG_FILE, cfConfig);

  let pkg = readFileSync(PKG_FILE, 'utf8');
  pkg = pkg.replace(/cf d1 migrations apply [0-9a-f-]+/g, `cf d1 migrations apply ${d1Id}`);
  writeFileSync(PKG_FILE, pkg);
}

function readConfiguredD1Id() {
  const cfConfig = readFileSync(CF_CONFIG_FILE, 'utf8');
  const match = cfConfig.match(/DB:\s*bindings\.d1\(\{\s*id:\s*'([^']+)'/);
  return match ? match[1] : PLACEHOLDER_D1_ID;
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

console.log(`  1. WITHDRAW_SIGNER_ADDRESS (Cashier / immutable SIGNER): ${state.keys.withdrawSignerAddress}`);
console.log('     -> Needs 0 ETH (off-chain EIP-712 signing only). HIGH RISK: controls all vault outflows & immutable; back up offline!');
console.log(`  2. RELAYER_ETH_ADDRESS     (Gas sponsor / RelayerDO):    ${state.keys.relayerEthAddress}`);
console.log('     -> Zero contract privileges. LOW RISK: fund with ~$2-$5 gas only; hot-swappable anytime via `cf workers secrets update`.');
console.log(`  3. APP API_KEY             (Bearer token for your app):  ${state.keys.apiKey}`);

if (args.keysOnly) {
  console.log('\nNext steps before deploying:');
  console.log('  1) Back up WITHDRAW_SIGNER_KEY offline (do NOT fund it with ETH).');
  console.log('  2) Fund RELAYER_ETH_ADDRESS with a tiny amount of native gas (or pass DEPLOYER_KEY for contract deploy).');
  console.log('  3) Log in to Cloudflare (`pnpm exec cf auth login`) & create a D1 DB (`pnpm exec cf d1 create --name basevault`).');
  console.log('  4) Run: pnpm bootstrap -- --network base-sepolia --d1-id <YOUR_D1_UUID>');
  process.exit(0);
}

if (args.d1Id) {
  patchD1DatabaseId(args.d1Id);
  console.log(`\nUpdated D1 database ID to ${args.d1Id} in cloudflare.config.ts and package.json.`);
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

patchCloudflareConfigTextVars({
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
console.log('\nUpdated cloudflare.config.ts with deployed contract addresses.');

if (args.skipWorker) {
  console.log('\nSkipped Cloudflare Worker deployment (--skip-deploy-worker).');
  process.exit(0);
}

const currentD1Id = readConfiguredD1Id();
if (currentD1Id === PLACEHOLDER_D1_ID) {
  console.error(
    '\nMissing real Cloudflare D1 database ID (still placeholder 00000000-0000-4000-8000-000000000000).\n' +
      'Run `pnpm exec cf d1 create --name basevault` first, then re-run:\n' +
      `  pnpm bootstrap -- --network ${args.network} --skip-contracts --d1-id <YOUR_D1_UUID>`,
  );
  process.exit(1);
}

console.log('\nApplying remote D1 migrations, building (`cf build`), and deploying Worker + secrets (`cf deploy`)...');
execFileSync('pnpm', ['db:migrate'], { cwd: ROOT, stdio: 'inherit' });
execFileSync('pnpm', ['build'], { cwd: ROOT, stdio: 'inherit' });

const tmpSecretsFile = resolve(ROOT, `.basevault-secrets-${process.pid}.json`);
writeFileSync(
  tmpSecretsFile,
  JSON.stringify({
    API_KEY: state.keys.apiKey,
    WITHDRAW_SIGNER_KEY: state.keys.withdrawSignerKey,
    RELAYER_ETH_KEY: state.keys.relayerEthKey,
    WEBHOOK_SECRET: state.keys.webhookSecret,
  }),
  { mode: 0o600 },
);
try {
  execFileSync('pnpm', ['exec', 'cf', 'deploy', '--prebuilt', '--secrets-file', tmpSecretsFile], {
    cwd: ROOT,
    stdio: 'inherit',
  });
} finally {
  if (existsSync(tmpSecretsFile)) unlinkSync(tmpSecretsFile);
}

console.log('\nBaseVault is live! Keep .basevault-bootstrap.json backed up offline and never commit it.');
