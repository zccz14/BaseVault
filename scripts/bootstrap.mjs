#!/usr/bin/env node
/**
 * Zero-breakpoint one-command BaseVault deployment (`pnpm launch`).
 *
 * Prepare 2 wallets (`WITHDRAW_SIGNER_KEY` with 0 ETH + `RELAYER_ETH_KEY` with small gas),
 * pass them via environment variables or `.env`, and run ONE command:
 *
 *   WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch
 *   pnpm launch -- --base-only
 *   pnpm launch -- --testnet
 *
 * Everything else happens automatically in one resumable run:
 *   1. Loads `.env` / env vars / `.basevault-bootstrap.json` (auto-generates API_KEY & WEBHOOK_SECRET)
 *   2. Checks Cloudflare login (auto-launches `cf auth login` if needed)
 *   3. Pre-flight checks native gas balances on every target chain before spending any gas
 *   4. Deploys (or resumes) BaseVault + deterministic BaseVaultDepositRouter + BaseVaultCctpRouter
 *   5. Auto-finds or creates the Cloudflare D1 database (`cf d1 list` / `cf d1 create`) — no UUID copy-paste
 *   6. Patches `cloudflare.config.ts` & `package.json`, applies D1 migrations, builds (`cf build`),
 *      and deploys Worker + all secrets atomically (`cf deploy --prebuilt --secrets-file`)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const STATE_FILE = resolve(ROOT, '.basevault-bootstrap.json');
const ENV_FILE = resolve(ROOT, '.env');
const CF_CONFIG_FILE = resolve(ROOT, 'cloudflare.config.ts');
const PKG_FILE = resolve(ROOT, 'package.json');
const PLACEHOLDER_D1_ID = '00000000-0000-4000-8000-000000000000';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const NETWORKS = {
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
      { rail: 'base-usdc', name: 'Base', symbol: 'ETH', rpc: 'https://mainnet.base.org' },
      { rail: 'arb-usdc', name: 'Arbitrum One', symbol: 'ETH', rpc: 'https://arb1.arbitrum.io/rpc' },
      { rail: 'op-usdc', name: 'OP Mainnet', symbol: 'ETH', rpc: 'https://mainnet.optimism.io' },
      { rail: 'polygon-usdc', name: 'Polygon PoS', symbol: 'POL', rpc: 'https://polygon-bor-rpc.publicnode.com' },
    ],
  },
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
      { rail: 'base-usdc', name: 'Base Sepolia', symbol: 'ETH', rpc: 'https://sepolia.base.org' },
    ],
  },
};

export function parseDotEnv(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) out[key] = val;
  }
  return out;
}

export function normalizePrivateKey(raw, label) {
  const clean = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error(`${label} must be a 32-byte hex private key (64 hex chars, optional 0x prefix).`);
  }
  return `0x${clean.toLowerCase()}`;
}

export function evmAddressFromKey(privHex) {
  const clean = privHex.replace(/^0x/i, '');
  const uncompressed = secp256k1.getPublicKey(Buffer.from(clean, 'hex'), false);
  const hash = keccak_256(uncompressed.subarray(1));
  return '0x' + Buffer.from(hash.subarray(12)).toString('hex');
}

export function parseD1UuidFromOutput(raw, dbName) {
  // Strip cf CLI leading metadata line (e.g. `result_info: {"count":1,...}`) before parsing the JSON payload.
  const trimmed = raw.replace(/^result_info:.*\r?\n/m, '').trim();
  const start = trimmed.search(/[\[{]/);
  if (start !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(start));
      if (Array.isArray(parsed)) {
        const exact = parsed.find((item) => item && item.name === dbName && typeof item.uuid === 'string');
        if (exact) return exact.uuid;
      } else if (parsed && typeof parsed === 'object') {
        if (typeof parsed.uuid === 'string') return parsed.uuid;
        if (parsed.result && typeof parsed.result.uuid === 'string') return parsed.result.uuid;
        if (Array.isArray(parsed.result)) {
          const exact = parsed.result.find((item) => item && item.name === dbName && typeof item.uuid === 'string');
          if (exact) return exact.uuid;
        }
      }
    } catch {
      // fall through to regex extraction for non-JSON CLI summary output
    }
  }
  const match = trimmed.match(UUID_RE);
  return match ? match[0] : null;
}

function bytesToHex(bytes) {
  return '0x' + Buffer.from(bytes).toString('hex');
}

function formatEth(wei) {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${frac}`;
}

async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} on ${rpcUrl} returned HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`RPC ${method} error: ${data.error.message || JSON.stringify(data.error)}`);
  return data.result;
}

async function hasContractCode(rpcUrl, address) {
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  const code = await rpcCall(rpcUrl, 'eth_getCode', [address, 'latest']).catch(() => '0x');
  return typeof code === 'string' && code.length > 2;
}

export function resolveKeys(envVars, savedKeys = {}) {
  const rawSigner = envVars.WITHDRAW_SIGNER_KEY || savedKeys.withdrawSignerKey || bytesToHex(randomBytes(32));
  const rawRelayer = envVars.RELAYER_ETH_KEY || savedKeys.relayerEthKey || bytesToHex(randomBytes(32));

  const withdrawSignerKey = normalizePrivateKey(rawSigner, 'WITHDRAW_SIGNER_KEY');
  const relayerEthKey = normalizePrivateKey(rawRelayer, 'RELAYER_ETH_KEY');

  if (withdrawSignerKey === relayerEthKey) {
    throw new Error(
      'WITHDRAW_SIGNER_KEY and RELAYER_ETH_KEY must be two DIFFERENT wallets (cashier key vs gas sponsor key).',
    );
  }

  return {
    withdrawSignerKey,
    withdrawSignerAddress: evmAddressFromKey(withdrawSignerKey),
    relayerEthKey,
    relayerEthAddress: evmAddressFromKey(relayerEthKey),
    apiKey: envVars.API_KEY || savedKeys.apiKey || `bv_${randomBytes(24).toString('base64url')}`,
    webhookSecret: envVars.WEBHOOK_SECRET || savedKeys.webhookSecret || `whsec_${randomBytes(24).toString('base64url')}`,
  };
}

function parseArgs(argv) {
  const args = {
    network: 'mainnet',
    name: 'basevault',
    d1Id: '',
    keysOnly: false,
    skipContracts: false,
    skipWorker: false,
    baseOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--testnet' || a === '--sepolia') args.network = 'base-sepolia';
    else if (a === '--mainnet') args.network = 'mainnet';
    else if (a === '--network' && argv[i + 1]) args.network = argv[++i];
    else if (a === '--name' && argv[i + 1]) args.name = argv[++i].trim();
    else if (a === '--d1-id' && argv[i + 1]) args.d1Id = argv[++i].trim();
    else if (a === '--generate-keys-only') args.keysOnly = true;
    else if (a === '--skip-contracts') args.skipContracts = true;
    else if (a === '--skip-deploy-worker') args.skipWorker = true;
    else if (a === '--base-only') args.baseOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log(`BaseVault One-Command Deploy (pnpm launch)

Quickest usage:
  WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch
  pnpm launch -- --base-only     # Base mainnet only (add Arbitrum/OP/Polygon later without changing addresses)
  pnpm launch -- --testnet       # Base Sepolia testnet dry-run

Options:
  --mainnet                  Deploy to Base mainnet + Arbitrum / OP / Polygon (default)
  --testnet                  Deploy to Base Sepolia testnet
  --base-only                Deploy Base only (skip spoke chains)
  --name <name>              Cloudflare Worker & D1 database name (default: basevault)
  --d1-id <uuid>             Use an existing D1 UUID (otherwise auto-found or auto-created)
  --generate-keys-only       Only generate wallets into .basevault-bootstrap.json and exit
  --skip-contracts           Reuse already-deployed contract addresses
  --skip-deploy-worker       Deploy contracts & update config, skip Cloudflare deploy
`);
      process.exit(0);
    }
  }
  return args;
}

function runForgeScript(scriptTarget, rpcUrl, privateKey, extraEnv) {
  return execFileSync(
    'forge',
    ['script', scriptTarget, '--rpc-url', rpcUrl, '--private-key', privateKey, '--broadcast'],
    {
      cwd: resolve(ROOT, 'contracts'),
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

export function patchCloudflareConfig(content, updates) {
  let out = content;
  for (const [key, val] of Object.entries(updates)) {
    const escaped = val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const pattern = new RegExp(`(${key}:\\s*bindings\\.text\\([\\s\\S]*?)'[^']*'([\\s\\S]*?\\))`);
    if (!pattern.test(out)) {
      throw new Error(`Key "${key}" not found in cloudflare.config.ts`);
    }
    out = out.replace(pattern, `$1'${escaped}'$2`);
  }
  return out;
}

function patchWorkerAndD1Config(workerName, d1Id) {
  let cfConfig = readFileSync(CF_CONFIG_FILE, 'utf8');
  cfConfig = cfConfig.replace(/(worker:\s*\{\s*name:\s*)'[^']*'/, `$1'${workerName}'`);
  cfConfig = cfConfig.replace(/(DB:\s*bindings\.d1\(\{\s*id:\s*)'[^']*'/, `$1'${d1Id}'`);
  cfConfig = cfConfig.replace(/(DB:\s*bindings\.d1\(\{[\s\S]*?name:\s*)'[^']*'/, `$1'${workerName}'`);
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

function ensureCloudflareAuth() {
  if (process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    return;
  }
  const whoami = spawnSync('pnpm', ['exec', 'cf', 'auth', 'whoami', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (whoami.status === 0) return;

  console.log('\nCloudflare login required — launching `cf auth login`...');
  const login = spawnSync('pnpm', ['exec', 'cf', 'auth', 'login'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (login.status !== 0) {
    throw new Error('Cloudflare authentication failed. Run `pnpm exec cf auth login` or set CLOUDFLARE_API_TOKEN.');
  }
}

function ensureD1Database(dbName, explicitD1Id) {
  if (explicitD1Id) return explicitD1Id;
  const configured = readConfiguredD1Id();
  if (configured && configured !== PLACEHOLDER_D1_ID) return configured;

  const list = spawnSync('pnpm', ['exec', 'cf', 'd1', 'list', '--name', dbName], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (list.status === 0) {
    const existing = parseD1UuidFromOutput(list.stdout, dbName);
    if (existing) {
      console.log(`  Reusing existing Cloudflare D1 "${dbName}" (${existing})`);
      return existing;
    }
  }

  console.log(`  Creating Cloudflare D1 database "${dbName}"...`);
  const created = spawnSync('pnpm', ['exec', 'cf', 'd1', 'create', '--name', dbName], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (created.status !== 0) {
    throw new Error(`cf d1 create failed:\n${created.stderr || created.stdout}`);
  }
  const uuid = parseD1UuidFromOutput(`${created.stdout}\n${created.stderr}`, dbName);
  if (!uuid) {
    throw new Error(`Created D1 "${dbName}" but could not parse its UUID:\n${created.stdout}`);
  }
  console.log(`  Created D1 "${dbName}" (${uuid})`);
  return uuid;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const profile = NETWORKS[args.network];
  if (!profile) {
    console.error(`Unknown --network "${args.network}". Use --mainnet or --testnet.`);
    process.exit(1);
  }

  const dotEnv = existsSync(ENV_FILE) ? parseDotEnv(readFileSync(ENV_FILE, 'utf8')) : {};
  const mergedEnv = { ...dotEnv, ...process.env };
  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};

  state.keys = resolveKeys(mergedEnv, state.keys);
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });

  const deployerKey = mergedEnv.DEPLOYER_KEY?.trim()
    ? normalizePrivateKey(mergedEnv.DEPLOYER_KEY, 'DEPLOYER_KEY')
    : state.keys.relayerEthKey;
  const deployerAddress = evmAddressFromKey(deployerKey);

  console.log(`\nBaseVault Deploy -> ${profile.label}`);
  const authorityAddress = (mergedEnv.AUTHORITY_ADDRESS || "").trim() || state.keys.withdrawSignerAddress;
  console.log(`  Cashier Signer (0 ETH, rotatable): ${state.keys.withdrawSignerAddress}`);
  if (authorityAddress.toLowerCase() !== state.keys.withdrawSignerAddress.toLowerCase()) {
    console.log(`  Signer Authority (cold address):   ${authorityAddress}`);
  }
  if (mergedEnv.COLD_TREASURY_ADDRESS?.trim()) {
    console.log(`  Cold Treasury (public address):    ${mergedEnv.COLD_TREASURY_ADDRESS.trim()}`);
  }
  console.log(`  Gas Sponsor Relayer (low risk):    ${state.keys.relayerEthAddress}`);
  if (deployerAddress.toLowerCase() !== state.keys.relayerEthAddress.toLowerCase()) {
    console.log(`  Contract Deployer (one-time):      ${deployerAddress}`);
  }

  if (args.keysOnly) {
    console.log(`\nSaved wallets to ${STATE_FILE} (mode 0600, gitignored).`);
    console.log(`Fund ${state.keys.relayerEthAddress} with small gas, then run: pnpm launch`);
    return;
  }

  // 1. Check Cloudflare login before spending any on-chain gas
  if (!args.skipWorker) {
    console.log('\n[1/5] Checking Cloudflare authentication...');
    ensureCloudflareAuth();
  }

  const railsToDeploy = args.baseOnly ? profile.depositRails.slice(0, 1) : profile.depositRails;

  // 2. Pre-flight check native gas balances on every target chain
  if (!args.skipContracts) {
    console.log(`\n[2/5] Pre-flight checking gas balances for ${deployerAddress}...`);
    const emptyChains = [];
    for (const rail of railsToDeploy) {
      const hexBal = await rpcCall(rail.rpc, 'eth_getBalance', [deployerAddress, 'latest']);
      const wei = BigInt(hexBal);
      const ok = wei > 0n;
      console.log(`  ${ok ? 'OK  ' : 'MISS'} ${rail.name.padEnd(14)} ${formatEth(wei)} ${rail.symbol}`);
      if (!ok) emptyChains.push(rail);
    }
    if (emptyChains.length > 0) {
      const names = emptyChains.map((c) => `${c.name} (${c.symbol})`).join(', ');
      console.error(`\nMissing gas on: ${names}`);
      console.error(`Send a small amount of native gas to ${deployerAddress} and re-run the exact same command.`);
      if (args.network === 'mainnet' && !args.baseOnly && !emptyChains.some((c) => c.rail === 'base-usdc')) {
        console.error('Tip: Base already has gas — run `pnpm launch -- --base-only` to launch on Base now and add spoke chains later.');
      }
      process.exit(1);
    }
  }

  // 3. Deploy (or safely resume) the 3 immutable contracts
  if (!args.skipContracts) {
    console.log('\n[3/5] Deploying immutable contracts (resumable)...');
    const prev = state.contracts?.network === args.network ? state.contracts : {};

    let vaultAddress = prev.vaultAddress || '';
    if (
      vaultAddress &&
      prev.withdrawSignerAddress?.toLowerCase() === state.keys.withdrawSignerAddress.toLowerCase() &&
      (await hasContractCode(profile.hubRpc, vaultAddress))
    ) {
      console.log(`  BaseVault (already deployed): ${vaultAddress}`);
    } else {
      const vaultOut = runForgeScript('script/DeployBaseVault.s.sol:DeployBaseVault', profile.hubRpc, deployerKey, {
        USDC_ADDRESS: profile.hubUsdc,
        WITHDRAW_SIGNER_ADDRESS: state.keys.withdrawSignerAddress,
        AUTHORITY_ADDRESS: authorityAddress,
      });
      vaultAddress = extractFirstAddress(vaultOut, 'vault');
      console.log(`  BaseVault deployed:           ${vaultAddress}`);
    }

    let depositRouterAddress = prev.vaultAddress === vaultAddress ? prev.depositRouterAddress || '' : '';
    for (const rail of railsToDeploy) {
      if (depositRouterAddress && (await hasContractCode(rail.rpc, depositRouterAddress))) {
        console.log(`  DepositRouter on ${rail.name.padEnd(12)} (already deployed): ${depositRouterAddress}`);
        continue;
      }
      const routerOut = runForgeScript('script/DeployDepositRouter.s.sol:DeployDepositRouter', rail.rpc, deployerKey, {
        VAULT_ADDRESS: vaultAddress,
      });
      const addr = extractFirstAddress(routerOut, 'router');
      if (depositRouterAddress && addr.toLowerCase() !== depositRouterAddress.toLowerCase()) {
        throw new Error(`DepositRouter address mismatch on ${rail.name}: ${addr} !== ${depositRouterAddress}`);
      }
      depositRouterAddress = addr;
      console.log(`  DepositRouter on ${rail.name.padEnd(12)} deployed:           ${addr}`);
    }

    let cctpRouterAddress =
      prev.vaultAddress === vaultAddress && prev.depositRouterAddress === depositRouterAddress
        ? prev.cctpRouterAddress || ''
        : '';
    if (cctpRouterAddress && (await hasContractCode(profile.hubRpc, cctpRouterAddress))) {
      console.log(`  CctpRouter (already deployed): ${cctpRouterAddress}`);
    } else {
      const cctpOut = runForgeScript('script/DeployCctpRouter.s.sol:DeployCctpRouter', profile.hubRpc, deployerKey, {
        VAULT_ADDRESS: vaultAddress,
        DEPOSIT_ROUTER_ADDRESS: depositRouterAddress,
        TOKEN_MESSENGER_V2_ADDRESS: profile.tokenMessenger,
      });
      cctpRouterAddress = extractFirstAddress(cctpOut, 'router');
      console.log(`  CctpRouter deployed:           ${cctpRouterAddress}`);
    }

    state.contracts = {
      network: args.network,
      withdrawSignerAddress: state.keys.withdrawSignerAddress,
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

  // 4. Patch cloudflare.config.ts (+ auto-provision D1)
  console.log('\n[4/5] Configuring Cloudflare Worker & D1...');
  const updatedConfig = patchCloudflareConfig(readFileSync(CF_CONFIG_FILE, 'utf8'), {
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
    ...(mergedEnv.COLD_TREASURY_ADDRESS ? { COLD_TREASURY_ADDRESS: mergedEnv.COLD_TREASURY_ADDRESS.trim() } : {}),
    ...(mergedEnv.HOT_FLOAT_MAX_RAW ? { HOT_FLOAT_MAX_RAW: mergedEnv.HOT_FLOAT_MAX_RAW.trim() } : {}),
    ...(mergedEnv.HOT_FLOAT_TARGET_RAW ? { HOT_FLOAT_TARGET_RAW: mergedEnv.HOT_FLOAT_TARGET_RAW.trim() } : {}),
    ...(mergedEnv.WEBHOOK_URL ? { WEBHOOK_URL: mergedEnv.WEBHOOK_URL.trim() } : {}),
  });
  writeFileSync(CF_CONFIG_FILE, updatedConfig);

  if (args.skipWorker) {
    console.log('\nUpdated cloudflare.config.ts and skipped Cloudflare deploy (--skip-deploy-worker).');
    return;
  }

  const d1Id = ensureD1Database(args.name, args.d1Id);
  patchWorkerAndD1Config(args.name, d1Id);

  // 5. Migrate D1, build, and deploy Worker + secrets in one atomic command
  console.log('\n[5/5] Migrating D1, building (`cf build`), and deploying Worker + secrets...');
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

  console.log('\n============================================================');
  console.log('BaseVault is LIVE!');
  console.log('============================================================');
  console.log(`  API_KEY:         ${state.keys.apiKey}`);
  console.log(`  BaseVault:       ${state.contracts.vaultAddress}`);
  console.log(`  DepositRouter:   ${state.contracts.depositRouterAddress}`);
  console.log(`  CctpRouter:      ${state.contracts.cctpRouterAddress}`);
  console.log(`  Enabled rails:   ${(state.contracts.enabledRails ?? ['base-usdc']).join(', ')}`);
  console.log(`  D1 database ID:  ${d1Id}`);
  console.log(`\nBackup reminder: keep ${STATE_FILE} backed up offline (gitignored, mode 0600).`);
  console.log('  - WITHDRAW_SIGNER_KEY needs 0 ETH and can be rotated zero-downtime anytime via `pnpm rotate-signer`.');
  console.log('  - RELAYER_ETH_KEY holds zero privileges and can be hot-swapped anytime.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nDeploy failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
