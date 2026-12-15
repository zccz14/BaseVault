#!/usr/bin/env node
/**
 * Multi-instance, zero-fork-RPC BaseVault deployment (`pnpm launch`).
 *
 * Highlights:
 *   - Multi-instance clean repo: `--instance <name> --domain <host>` stores ONLY public
 *     metadata under `.basevault-instances/<name>.json` and drives `cf build` / `cf deploy`
 *     via environment variables without mutating Git-tracked `cloudflare.config.ts` or `package.json`.
 *   - Zero plaintext private keys on disk: reads `WITHDRAW_SIGNER_KEY` / `RELAYER_ETH_KEY`
 *     from env (or hidden TTY prompt), injects secrets via a temporary 0600 file deleted
 *     immediately in `finally`.
 *   - Zero-fork-RPC resilient contract deployment: deploys `BaseVault` and `BaseVaultCctpRouter`
 *     via `forge create --broadcast --json` and deterministically deploys `BaseVaultDepositRouter`
 *     via Nick's Factory (`0x4e59...956C`) using offline-computed calldata + `cast send`,
 *     with per-chain multi-RPC automatic failover and idempotent `eth_getCode` checks.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const LEGACY_STATE_FILE = resolve(ROOT, '.basevault-bootstrap.json');
const INSTANCES_DIR = resolve(ROOT, '.basevault-instances');
const ENV_FILE = resolve(ROOT, '.env');
const PLACEHOLDER_D1_ID = '00000000-0000-4000-8000-000000000000';
const DEFAULT_SWEEPER_INIT_CODE_HASH =
  '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const INSTANCE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

const enc = new TextEncoder();

export const NICK_FACTORY_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
export const DEFAULT_DEPOSIT_ROUTER_SALT =
  '0x' + Buffer.from(keccak_256(enc.encode('BASEVAULT_DEPOSIT_ROUTER_V1'))).toString('hex');

export const NETWORKS = {
  mainnet: {
    label: 'Base Mainnet + Arbitrum / OP / Polygon',
    hubChainId: '8453',
    hubRpcUrls: [
      'https://mainnet.base.org',
      'https://base.drpc.org',
      'https://1rpc.io/base',
    ],
    hubUsdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    hubExplorer: 'https://basescan.org',
    tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    messageTransmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
    irisApi: 'https://iris-api.circle.com',
    depositRails: [
      {
        rail: 'base-usdc',
        name: 'Base',
        symbol: 'ETH',
        envKey: 'BASE_RPC_URL',
        rpcUrls: ['https://mainnet.base.org', 'https://base.drpc.org', 'https://1rpc.io/base'],
      },
      {
        rail: 'arb-usdc',
        name: 'Arbitrum One',
        symbol: 'ETH',
        envKey: 'ARB_RPC_URL',
        rpcUrls: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org', 'https://1rpc.io/arb'],
      },
      {
        rail: 'op-usdc',
        name: 'OP Mainnet',
        symbol: 'ETH',
        envKey: 'OP_RPC_URL',
        rpcUrls: ['https://mainnet.optimism.io', 'https://optimism.drpc.org', 'https://1rpc.io/op'],
      },
      {
        rail: 'polygon-usdc',
        name: 'Polygon PoS',
        symbol: 'POL',
        envKey: 'POLYGON_RPC_URL',
        rpcUrls: ['https://polygon.drpc.org', 'https://polygon.gateway.tenderly.co'],
      },
    ],
  },
  'base-sepolia': {
    label: 'Base Sepolia (Testnet)',
    hubChainId: '84532',
    hubRpcUrls: [
      'https://sepolia.base.org',
      'https://base-sepolia.drpc.org',
    ],
    hubUsdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    hubExplorer: 'https://sepolia.basescan.org',
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    messageTransmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
    irisApi: 'https://iris-api-sandbox.circle.com',
    depositRails: [
      {
        rail: 'base-usdc',
        name: 'Base Sepolia',
        symbol: 'ETH',
        envKey: 'BASE_RPC_URL',
        rpcUrls: ['https://sepolia.base.org', 'https://base-sepolia.drpc.org'],
      },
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

export function checksumAddress(address) {
  const clean = address.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{40}$/.test(clean)) {
    throw new Error(`Invalid EVM address: ${address}`);
  }
  const lower = clean.toLowerCase();
  const hash = Buffer.from(keccak_256(enc.encode(lower))).toString('hex');
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    out += Number.parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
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

function hexToBytes(hex) {
  const clean = hex.trim().replace(/^0x/i, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: ${hex.slice(0, 24)}`);
  }
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function concatBytes(...parts) {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function parseCsvList(raw) {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeDomains(values) {
  const out = [];
  const seen = new Set();
  for (const raw of values) {
    for (const part of parseCsvList(raw)) {
      const host = part.toLowerCase();
      if (!DOMAIN_RE.test(host)) {
        throw new Error(`Invalid --domain hostname "${part}" (expected bare hostname like vault.example.com).`);
      }
      if (!seen.has(host)) {
        seen.add(host);
        out.push(host);
      }
    }
  }
  return out;
}

function formatEth(wei) {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${frac}`;
}

export function buildDepositRouterDeployment(
  vaultAddress,
  creationBytecodeHex,
  saltHex = DEFAULT_DEPOSIT_ROUTER_SALT,
) {
  const vault = checksumAddress(vaultAddress);
  const cleanSalt = saltHex.trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanSalt)) {
    throw new Error(`Invalid deposit router salt (expected 32-byte hex): ${saltHex}`);
  }
  const cleanBytecode = creationBytecodeHex.trim().replace(/^0x/i, '');
  if (cleanBytecode.length === 0 || cleanBytecode.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanBytecode)) {
    throw new Error('Invalid BaseVaultDepositRouter creation bytecode.');
  }

  const encodedArg = vault.slice(2).toLowerCase().padStart(64, '0');
  const initCode = `0x${cleanBytecode}${encodedArg}`;
  const initCodeHashBytes = keccak_256(hexToBytes(initCode));
  const create2Preimage = concatBytes(
    new Uint8Array([0xff]),
    hexToBytes(NICK_FACTORY_ADDRESS),
    hexToBytes(cleanSalt),
    initCodeHashBytes,
  );
  const predictedAddress = checksumAddress(bytesToHex(keccak_256(create2Preimage).subarray(12, 32)));
  const factoryCalldata = `0x${cleanSalt}${cleanBytecode}${encodedArg}`;

  return {
    factoryAddress: NICK_FACTORY_ADDRESS,
    salt: `0x${cleanSalt}`,
    initCode,
    predictedAddress,
    factoryCalldata,
  };
}

export function parseForgeCreateAddress(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  const jsonStart = text.lastIndexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
      if (parsed && typeof parsed.deployedTo === 'string' && /^0x[0-9a-fA-F]{40}$/.test(parsed.deployedTo)) {
        return checksumAddress(parsed.deployedTo);
      }
    } catch {
      // fall through to regex fallback
    }
  }
  const textMatch = text.match(/Deployed to:\s*(0x[0-9a-fA-F]{40})/i);
  if (textMatch) return checksumAddress(textMatch[1]);
  throw new Error(`Could not parse deployed contract address from forge create output:\n${text}`);
}

export async function rpcCallWithFailover(rpcUrls, method, params, fetcher = fetch) {
  const urls = (Array.isArray(rpcUrls) ? rpcUrls : [rpcUrls])
    .map((u) => String(u ?? '').trim())
    .filter((u) => u.length > 0);
  if (urls.length === 0) {
    throw new Error(`No RPC URLs configured for ${method}`);
  }
  const errors = [];
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      if (data?.error) {
        const msg = data.error.message || JSON.stringify(data.error);
        const code = data.error.code ?? -1;
        // Execution reverts (code 3) are deterministic across nodes; fail fast.
        if (code === 3 || /execution reverted/i.test(msg)) {
          throw new Error(`RPC ${method} reverted on ${url} (${code}): ${msg}`);
        }
        errors.push(`${url}: RPC (${code}) ${msg}`);
        continue;
      }
      return { result: data.result, rpcUrl: url };
    } catch (err) {
      if (err instanceof Error && /reverted on /.test(err.message)) {
        throw err;
      }
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`All RPC endpoints failed for ${method}: ${errors.join(' | ')}`);
}

async function hasContractCode(rpcUrls, address) {
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  try {
    const { result } = await rpcCallWithFailover(rpcUrls, 'eth_getCode', [address, 'latest']);
    return typeof result === 'string' && result.length > 2;
  } catch {
    return false;
  }
}

async function waitForContractCode(rpcUrls, address, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await hasContractCode(rpcUrls, address)) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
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

export function parseLaunchArgs(argv) {
  const args = {
    network: 'mainnet',
    instance: 'basevault',
    domains: [],
    d1Name: '',
    d1Id: '',
    keysOnly: false,
    skipContracts: false,
    skipWorker: false,
    baseOnly: false,
    dryRun: false,
  };
  const rawDomains = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--testnet' || a === '--sepolia') args.network = 'base-sepolia';
    else if (a === '--mainnet') args.network = 'mainnet';
    else if (a === '--network' && argv[i + 1]) args.network = argv[++i].trim();
    else if ((a === '--instance' || a === '--name') && argv[i + 1]) args.instance = argv[++i].trim().toLowerCase();
    else if ((a === '--domain' || a === '--domains') && argv[i + 1]) rawDomains.push(argv[++i]);
    else if (a === '--d1-name' && argv[i + 1]) args.d1Name = argv[++i].trim().toLowerCase();
    else if (a === '--d1-id' && argv[i + 1]) args.d1Id = argv[++i].trim();
    else if (a === '--generate-keys-only') args.keysOnly = true;
    else if (a === '--skip-contracts') args.skipContracts = true;
    else if (a === '--skip-deploy-worker') args.skipWorker = true;
    else if (a === '--base-only') args.baseOnly = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log(`BaseVault Multi-Instance Zero-Fork Deploy (pnpm launch)

Quickest usage:
  WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --instance my-vault --domain vault.example.com
  pnpm launch -- --instance my-vault --base-only     # Base mainnet only (add spoke chains later, same addresses)
  pnpm launch -- --instance my-vault --testnet       # Base Sepolia testnet dry-run
  pnpm launch -- --instance my-vault --dry-run       # Plan & validate without spending gas or deploying

Options:
  --instance <name>          Instance / Worker name slug (default: basevault; alias: --name)
  --domain <host[,host2]>    Custom domain(s) bound to this Worker (repeatable or comma-separated)
  --d1-name <name>           Cloudflare D1 database name (default: same as --instance)
  --d1-id <uuid>             Use an existing D1 UUID (otherwise reused from profile or auto-provisioned)
  --mainnet                  Deploy to Base mainnet + Arbitrum / OP / Polygon (default)
  --testnet                  Deploy to Base Sepolia testnet
  --base-only                Deploy Base only (skip spoke chains)
  --dry-run                  Resolve profile & print deployment plan without modifying chains or Cloudflare
  --generate-keys-only       Generate fresh keys to stdout ONLY (zero plaintext keys written to disk)
  --skip-contracts           Reuse already-deployed contract addresses from profile / env vars
  --skip-deploy-worker       Deploy contracts & save public instance profile, skip Cloudflare deploy
`);
      process.exit(0);
    }
  }
  if (!INSTANCE_SLUG_RE.test(args.instance)) {
    throw new Error(`Invalid --instance "${args.instance}" (expected lowercase slug /^[a-z0-9][a-z0-9-]{0,62}$/).`);
  }
  if (args.d1Name && !INSTANCE_SLUG_RE.test(args.d1Name)) {
    throw new Error(`Invalid --d1-name "${args.d1Name}" (expected lowercase slug /^[a-z0-9][a-z0-9-]{0,62}$/).`);
  }
  args.domains = normalizeDomains(rawDomains);
  return args;
}

export function resolveInstanceProfilePath(instanceName, rootDir = ROOT) {
  const slug = String(instanceName ?? 'basevault').trim().toLowerCase();
  if (!INSTANCE_SLUG_RE.test(slug)) {
    throw new Error(`Invalid instance name: ${instanceName}`);
  }
  return resolve(rootDir, '.basevault-instances', `${slug}.json`);
}

export function sanitizeInstanceProfile(profile) {
  const domains = normalizeDomains(Array.isArray(profile.domains) ? profile.domains : []);
  const enabledRails = Array.isArray(profile.contracts?.enabledRails)
    ? profile.contracts.enabledRails.map((r) => String(r).trim()).filter(Boolean)
    : [];
  return {
    version: 2,
    instance: String(profile.instance || 'basevault').trim().toLowerCase(),
    network: String(profile.network || 'mainnet').trim(),
    workerName: String(profile.workerName || profile.instance || 'basevault').trim().toLowerCase(),
    domains,
    d1DatabaseName: String(profile.d1DatabaseName || profile.workerName || profile.instance || 'basevault')
      .trim()
      .toLowerCase(),
    d1DatabaseId: String(profile.d1DatabaseId || '').trim(),
    addresses: {
      withdrawSignerAddress: String(profile.addresses?.withdrawSignerAddress || '').trim(),
      authorityAddress: String(profile.addresses?.authorityAddress || '').trim(),
      relayerEthAddress: String(profile.addresses?.relayerEthAddress || '').trim(),
      coldTreasuryAddress: String(profile.addresses?.coldTreasuryAddress || '').trim(),
    },
    contracts: {
      vaultAddress: String(profile.contracts?.vaultAddress || '').trim(),
      depositRouterAddress: String(profile.contracts?.depositRouterAddress || '').trim(),
      depositSweeperInitCodeHash:
        String(profile.contracts?.depositSweeperInitCodeHash || '').trim() || DEFAULT_SWEEPER_INIT_CODE_HASH,
      cctpRouterAddress: String(profile.contracts?.cctpRouterAddress || '').trim(),
      enabledRails,
    },
    config: {
      baseChainId: String(profile.config?.baseChainId || '8453').trim(),
      baseRpcUrl: String(profile.config?.baseRpcUrl || '').trim(),
      baseUsdcAddress: String(profile.config?.baseUsdcAddress || '').trim(),
      baseExplorerUrl: String(profile.config?.baseExplorerUrl || '').trim(),
      cctpTokenMessengerAddress: String(profile.config?.cctpTokenMessengerAddress || '').trim(),
      cctpMessageTransmitterAddress: String(profile.config?.cctpMessageTransmitterAddress || '').trim(),
      cctpIrisApiUrl: String(profile.config?.cctpIrisApiUrl || '').trim(),
      autoSweepThresholdRaw: String(profile.config?.autoSweepThresholdRaw || '').trim(),
      hotFloatMaxRaw: String(profile.config?.hotFloatMaxRaw || '').trim(),
      hotFloatTargetRaw: String(profile.config?.hotFloatTargetRaw || '').trim(),
      webhookUrl: String(profile.config?.webhookUrl || '').trim(),
      arbRpcUrl: String(profile.config?.arbRpcUrl || '').trim(),
      opRpcUrl: String(profile.config?.opRpcUrl || '').trim(),
      polygonRpcUrl: String(profile.config?.polygonRpcUrl || '').trim(),
      ethRpcUrl: String(profile.config?.ethRpcUrl || '').trim(),
      avaxRpcUrl: String(profile.config?.avaxRpcUrl || '').trim(),
    },
    updatedAt: String(profile.updatedAt || new Date().toISOString()),
  };
}

export function buildInstanceDeployEnv(profile, overrides = {}) {
  const clean = sanitizeInstanceProfile(profile);
  const env = {
    WORKER_NAME: clean.workerName,
    WORKER_DOMAINS: clean.domains.join(','),
    D1_DATABASE_NAME: clean.d1DatabaseName,
    D1_DATABASE_ID: clean.d1DatabaseId || PLACEHOLDER_D1_ID,
    BASE_CHAIN_ID: clean.config.baseChainId,
    BASE_RPC_URL: clean.config.baseRpcUrl,
    BASE_USDC_ADDRESS: clean.config.baseUsdcAddress,
    BASE_EXPLORER_URL: clean.config.baseExplorerUrl,
    BASE_VAULT_ADDRESS: clean.contracts.vaultAddress,
    DEPOSIT_ROUTER_ADDRESS: clean.contracts.depositRouterAddress,
    DEPOSIT_SWEEPER_INIT_CODE_HASH: clean.contracts.depositSweeperInitCodeHash,
    WITHDRAW_SIGNER_ADDRESS: clean.addresses.withdrawSignerAddress,
    CCTP_ROUTER_ADDRESS: clean.contracts.cctpRouterAddress,
    CCTP_TOKEN_MESSENGER_ADDRESS: clean.config.cctpTokenMessengerAddress,
    CCTP_MESSAGE_TRANSMITTER_ADDRESS: clean.config.cctpMessageTransmitterAddress,
    CCTP_IRIS_API_URL: clean.config.cctpIrisApiUrl,
    DEPOSIT_ENABLED_RAILS: clean.contracts.enabledRails.join(','),
    AUTO_SWEEP_THRESHOLD_RAW: clean.config.autoSweepThresholdRaw,
    COLD_TREASURY_ADDRESS: clean.addresses.coldTreasuryAddress,
    HOT_FLOAT_MAX_RAW: clean.config.hotFloatMaxRaw,
    HOT_FLOAT_TARGET_RAW: clean.config.hotFloatTargetRaw,
    WEBHOOK_URL: clean.config.webhookUrl,
    ARB_RPC_URL: clean.config.arbRpcUrl,
    OP_RPC_URL: clean.config.opRpcUrl,
    POLYGON_RPC_URL: clean.config.polygonRpcUrl,
    ETH_RPC_URL: clean.config.ethRpcUrl,
    AVAX_RPC_URL: clean.config.avaxRpcUrl,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null) env[k] = String(v).trim();
  }
  return env;
}

/**
 * Legacy helper kept for backwards compatibility; `pnpm launch` passes build-time
 * env vars to `cloudflare.config.ts` instead of mutating Git-tracked files in place.
 */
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

function loadJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function savePublicInstanceProfile(filePath, profile) {
  mkdirSync(INSTANCES_DIR, { recursive: true });
  const clean = sanitizeInstanceProfile({ ...profile, updatedAt: new Date().toISOString() });
  writeFileSync(filePath, JSON.stringify(clean, null, 2) + '\n', { mode: 0o644 });
  return clean;
}

async function readHiddenSecret(promptText) {
  return new Promise((resolvePrompt, rejectPrompt) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(promptText);
    const wasRaw = Boolean(stdin.isRaw);
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    let buffer = '';
    const onData = (chunk) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\u0003') {
          if (stdin.isTTY) stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          rejectPrompt(new Error('Aborted by user.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          if (stdin.isTTY) stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolvePrompt(buffer.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1);
        } else {
          buffer += ch;
        }
      }
    };
    stdin.on('data', onData);
  });
}

function buildContractsOffline() {
  execFileSync('forge', ['build', '--root', 'contracts'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

function readDepositRouterCreationBytecode() {
  const artifactPath = resolve(ROOT, 'contracts/out/BaseVaultDepositRouter.sol/BaseVaultDepositRouter.json');
  if (!existsSync(artifactPath)) {
    buildContractsOffline();
  }
  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
  const obj = artifact?.bytecode?.object;
  if (typeof obj !== 'string' || obj.length < 4) {
    throw new Error(`Missing bytecode.object in ${artifactPath}`);
  }
  return obj;
}

async function deployWithForgeCreate(contractTarget, constructorArgs, rpcUrls, privateKey) {
  const errors = [];
  for (const rpcUrl of rpcUrls) {
    const proc = spawnSync(
      'forge',
      [
        'create',
        '--root',
        'contracts',
        contractTarget,
        '--rpc-url',
        rpcUrl,
        '--private-key',
        privateKey,
        '--broadcast',
        '--json',
        '--constructor-args',
        ...constructorArgs,
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (proc.status === 0) {
      const address = parseForgeCreateAddress(proc.stdout);
      const confirmed = await waitForContractCode(rpcUrls, address);
      if (!confirmed) {
        throw new Error(`Deployed ${contractTarget} at ${address} but bytecode was not observed on-chain.`);
      }
      return address;
    }
    const detail = (proc.stderr || proc.stdout || `exit ${proc.status}`).trim().slice(0, 260);
    errors.push(`${rpcUrl}: ${detail}`);
    console.warn(`  [rpc failover] forge create ${contractTarget} failed on ${rpcUrl}; trying next RPC...`);
  }
  throw new Error(`Failed to deploy ${contractTarget} across all RPC endpoints:\n  ${errors.join('\n  ')}`);
}

async function deployDepositRouterDeterministic(vaultAddress, railName, rpcUrls, privateKey, saltHex) {
  const creationBytecode = readDepositRouterCreationBytecode();
  const plan = buildDepositRouterDeployment(vaultAddress, creationBytecode, saltHex);

  if (await hasContractCode(rpcUrls, plan.predictedAddress)) {
    console.log(`  DepositRouter on ${railName.padEnd(12)} (already deployed): ${plan.predictedAddress}`);
    return plan.predictedAddress;
  }

  const errors = [];
  for (const rpcUrl of rpcUrls) {
    const proc = spawnSync(
      'cast',
      ['send', plan.factoryAddress, plan.factoryCalldata, '--rpc-url', rpcUrl, '--private-key', privateKey],
      {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (proc.status === 0) {
      const confirmed = await waitForContractCode(rpcUrls, plan.predictedAddress);
      if (confirmed) {
        console.log(`  DepositRouter on ${railName.padEnd(12)} deployed:           ${plan.predictedAddress}`);
        return plan.predictedAddress;
      }
    }
    if (await hasContractCode(rpcUrls, plan.predictedAddress)) {
      console.log(`  DepositRouter on ${railName.padEnd(12)} deployed:           ${plan.predictedAddress}`);
      return plan.predictedAddress;
    }
    const detail = (proc.stderr || proc.stdout || `exit ${proc.status}`).trim().slice(0, 260);
    errors.push(`${rpcUrl}: ${detail}`);
    console.warn(`  [rpc failover] DepositRouter broadcast on ${railName} failed on ${rpcUrl}; trying next RPC...`);
  }
  throw new Error(`Failed to deploy BaseVaultDepositRouter on ${railName}:\n  ${errors.join('\n  ')}`);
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

function ensureD1Database(dbName, explicitD1Id, savedD1Id) {
  if (explicitD1Id) return explicitD1Id;
  if (savedD1Id && savedD1Id !== PLACEHOLDER_D1_ID) {
    console.log(`  Reusing D1 "${dbName}" from instance profile (${savedD1Id})`);
    return savedD1Id;
  }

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

function resolveRailRpcUrls(rail, mergedEnv, existingConfig) {
  const envCustom = parseCsvList(mergedEnv[rail.envKey]);
  if (envCustom.length > 0) return envCustom;
  const configKey =
    rail.rail === 'base-usdc'
      ? 'baseRpcUrl'
      : rail.rail === 'arb-usdc'
        ? 'arbRpcUrl'
        : rail.rail === 'op-usdc'
          ? 'opRpcUrl'
          : rail.rail === 'polygon-usdc'
            ? 'polygonRpcUrl'
            : '';
  const profileCustom = configKey ? parseCsvList(existingConfig?.[configKey]) : [];
  return profileCustom.length > 0 ? profileCustom : [...rail.rpcUrls];
}

async function resolveRuntimeKeys(mergedEnv, args, legacyKeys) {
  if (args.keysOnly) {
    const generated = resolveKeys(mergedEnv);
    console.log('\n============================================================');
    console.log('Generated BaseVault Credentials (SHOWN ONCE — NOT SAVED TO DISK)');
    console.log('============================================================');
    console.log(`WITHDRAW_SIGNER_KEY=${generated.withdrawSignerKey}`);
    console.log(`# Signer address (0 ETH, rotatable): ${checksumAddress(generated.withdrawSignerAddress)}`);
    console.log(`RELAYER_ETH_KEY=${generated.relayerEthKey}`);
    console.log(`# Relayer address (fund small gas):  ${checksumAddress(generated.relayerEthAddress)}`);
    console.log(`API_KEY=${generated.apiKey}`);
    console.log(`WEBHOOK_SECRET=${generated.webhookSecret}`);
    console.log('\nBack these up in your password manager, fund the relayer address, then run:');
    console.log(
      `  pnpm launch -- --instance ${args.instance}${args.domains.length ? ` --domain ${args.domains.join(',')}` : ''}`,
    );
    return null;
  }

  let signerInput = mergedEnv.WITHDRAW_SIGNER_KEY?.trim() || '';
  let relayerInput = mergedEnv.RELAYER_ETH_KEY?.trim() || '';

  if ((!signerInput || !relayerInput) && legacyKeys) {
    console.warn(
      `Warning: reading keys from deprecated ${LEGACY_STATE_FILE}. Move keys into your password manager / env vars and delete that file.`,
    );
    signerInput = signerInput || legacyKeys.withdrawSignerKey || '';
    relayerInput = relayerInput || legacyKeys.relayerEthKey || '';
  }

  let generatedEphemeral = false;
  if (!signerInput && !args.dryRun) {
    if (process.stdin.isTTY) {
      signerInput = await readHiddenSecret('Enter WITHDRAW_SIGNER_KEY (0x..., hidden, empty to auto-generate): ');
      if (!signerInput) {
        signerInput = bytesToHex(randomBytes(32));
        generatedEphemeral = true;
      }
    } else {
      throw new Error(
        'WITHDRAW_SIGNER_KEY is required in non-interactive mode. Pass via env var or run `pnpm launch -- --generate-keys-only`.',
      );
    }
  }
  if (!relayerInput && !args.dryRun) {
    if (process.stdin.isTTY) {
      relayerInput = await readHiddenSecret('Enter RELAYER_ETH_KEY (0x..., hidden, empty to auto-generate): ');
      if (!relayerInput) {
        relayerInput = bytesToHex(randomBytes(32));
        generatedEphemeral = true;
      }
    } else {
      throw new Error(
        'RELAYER_ETH_KEY is required in non-interactive mode. Pass via env var or run `pnpm launch -- --generate-keys-only`.',
      );
    }
  }

  if (args.dryRun && (!signerInput || !relayerInput)) {
    return {
      dryRunPlaceholder: true,
      withdrawSignerKey: '',
      withdrawSignerAddress: mergedEnv.WITHDRAW_SIGNER_ADDRESS?.trim() || '',
      relayerEthKey: '',
      relayerEthAddress: '',
      apiKey: mergedEnv.API_KEY?.trim() || '',
      webhookSecret: mergedEnv.WEBHOOK_SECRET?.trim() || '',
      generatedEphemeral: false,
    };
  }

  const resolved = resolveKeys(
    {
      ...mergedEnv,
      WITHDRAW_SIGNER_KEY: signerInput,
      RELAYER_ETH_KEY: relayerInput,
    },
    legacyKeys ?? {},
  );
  return {
    ...resolved,
    withdrawSignerAddress: checksumAddress(resolved.withdrawSignerAddress),
    relayerEthAddress: checksumAddress(resolved.relayerEthAddress),
    generatedEphemeral,
  };
}

async function main() {
  const args = parseLaunchArgs(process.argv.slice(2));
  const profileSpec = NETWORKS[args.network];
  if (!profileSpec) {
    console.error(`Unknown --network "${args.network}". Use --mainnet or --testnet.`);
    process.exit(1);
  }

  const dotEnv = existsSync(ENV_FILE) ? parseDotEnv(readFileSync(ENV_FILE, 'utf8')) : {};
  const mergedEnv = { ...dotEnv, ...process.env };
  const instanceFile = resolveInstanceProfilePath(args.instance);
  const existingProfile = loadJsonIfExists(instanceFile);
  const legacyState = args.instance === 'basevault' ? loadJsonIfExists(LEGACY_STATE_FILE) : null;

  const keys = await resolveRuntimeKeys(mergedEnv, args, legacyState?.keys ?? null);
  if (!keys) return;

  const deployerKey =
    !keys.dryRunPlaceholder && mergedEnv.DEPLOYER_KEY?.trim()
      ? normalizePrivateKey(mergedEnv.DEPLOYER_KEY, 'DEPLOYER_KEY')
      : keys.relayerEthKey;
  const deployerAddress = deployerKey ? checksumAddress(evmAddressFromKey(deployerKey)) : '';

  const effectiveSignerAddress =
    keys.withdrawSignerAddress || existingProfile?.addresses?.withdrawSignerAddress || '';
  const authorityAddress =
    (mergedEnv.AUTHORITY_ADDRESS || '').trim() ||
    existingProfile?.addresses?.authorityAddress ||
    effectiveSignerAddress;
  const coldTreasuryAddress =
    (mergedEnv.COLD_TREASURY_ADDRESS || '').trim() ||
    existingProfile?.addresses?.coldTreasuryAddress ||
    '';

  const domains =
    args.domains.length > 0
      ? args.domains
      : normalizeDomains([mergedEnv.WORKER_DOMAINS || '', ...(existingProfile?.domains ?? [])]);
  const d1DatabaseName = args.d1Name || existingProfile?.d1DatabaseName || args.instance;
  const d1DatabaseId = args.d1Id || mergedEnv.D1_DATABASE_ID?.trim() || existingProfile?.d1DatabaseId || '';

  const railsToDeploy = (args.baseOnly ? profileSpec.depositRails.slice(0, 1) : profileSpec.depositRails).map(
    (rail) => ({
      ...rail,
      rpcUrls: resolveRailRpcUrls(rail, mergedEnv, existingProfile?.config),
    }),
  );
  const hubRpcUrls = railsToDeploy[0].rpcUrls;

  console.log(`\nBaseVault Multi-Instance Deploy -> ${profileSpec.label}`);
  console.log(`  Instance / Worker:                 ${args.instance}`);
  console.log(`  Public Profile (no keys):          ${instanceFile}`);
  if (domains.length > 0) console.log(`  Custom Domain(s):                  ${domains.join(', ')}`);
  if (effectiveSignerAddress) console.log(`  Cashier Signer (0 ETH, rotatable): ${effectiveSignerAddress}`);
  if (authorityAddress && authorityAddress.toLowerCase() !== effectiveSignerAddress.toLowerCase()) {
    console.log(`  Signer Authority (cold address):   ${checksumAddress(authorityAddress)}`);
  }
  if (coldTreasuryAddress) console.log(`  Cold Treasury (public address):    ${checksumAddress(coldTreasuryAddress)}`);
  if (keys.relayerEthAddress) console.log(`  Gas Sponsor Relayer (low risk):    ${keys.relayerEthAddress}`);
  if (deployerAddress && deployerAddress.toLowerCase() !== keys.relayerEthAddress.toLowerCase()) {
    console.log(`  Contract Deployer (one-time):      ${deployerAddress}`);
  }

  if (args.dryRun) {
    console.log('\n[dry-run] Target chains & RPC failover pools:');
    for (const rail of railsToDeploy) {
      console.log(`  - ${rail.name.padEnd(14)} (${rail.rail}): ${rail.rpcUrls.join(' -> ')}`);
    }
    const previewProfile = sanitizeInstanceProfile({
      instance: args.instance,
      network: args.network,
      workerName: args.instance,
      domains,
      d1DatabaseName,
      d1DatabaseId,
      addresses: {
        withdrawSignerAddress: effectiveSignerAddress,
        authorityAddress,
        relayerEthAddress: keys.relayerEthAddress || existingProfile?.addresses?.relayerEthAddress || '',
        coldTreasuryAddress,
      },
      contracts: {
        vaultAddress: mergedEnv.BASE_VAULT_ADDRESS?.trim() || existingProfile?.contracts?.vaultAddress || '',
        depositRouterAddress:
          mergedEnv.DEPOSIT_ROUTER_ADDRESS?.trim() || existingProfile?.contracts?.depositRouterAddress || '',
        depositSweeperInitCodeHash:
          mergedEnv.DEPOSIT_SWEEPER_INIT_CODE_HASH?.trim() ||
          existingProfile?.contracts?.depositSweeperInitCodeHash ||
          DEFAULT_SWEEPER_INIT_CODE_HASH,
        cctpRouterAddress:
          mergedEnv.CCTP_ROUTER_ADDRESS?.trim() || existingProfile?.contracts?.cctpRouterAddress || '',
        enabledRails: railsToDeploy.map((r) => r.rail),
      },
      config: {
        baseChainId: profileSpec.hubChainId,
        baseRpcUrl: hubRpcUrls.join(','),
        baseUsdcAddress: profileSpec.hubUsdc,
        baseExplorerUrl: profileSpec.hubExplorer,
        cctpTokenMessengerAddress: profileSpec.tokenMessenger,
        cctpMessageTransmitterAddress: profileSpec.messageTransmitter,
        cctpIrisApiUrl: profileSpec.irisApi,
        autoSweepThresholdRaw:
          mergedEnv.AUTO_SWEEP_THRESHOLD_RAW?.trim() || existingProfile?.config?.autoSweepThresholdRaw || '50000000',
        hotFloatMaxRaw: mergedEnv.HOT_FLOAT_MAX_RAW?.trim() || existingProfile?.config?.hotFloatMaxRaw || '',
        hotFloatTargetRaw: mergedEnv.HOT_FLOAT_TARGET_RAW?.trim() || existingProfile?.config?.hotFloatTargetRaw || '',
        webhookUrl: mergedEnv.WEBHOOK_URL?.trim() || existingProfile?.config?.webhookUrl || '',
      },
    });
    console.log('\n[dry-run] Public build-time env vars (cloudflare.config.ts stays untouched):');
    console.log(JSON.stringify(buildInstanceDeployEnv(previewProfile), null, 2));
    return;
  }

  if (!args.skipWorker) {
    console.log('\n[1/5] Checking Cloudflare authentication...');
    ensureCloudflareAuth();
  }

  if (!args.skipContracts) {
    console.log(`\n[2/5] Pre-flight checking gas balances for ${deployerAddress}...`);
    const emptyChains = [];
    for (const rail of railsToDeploy) {
      const { result: hexBal, rpcUrl } = await rpcCallWithFailover(rail.rpcUrls, 'eth_getBalance', [
        deployerAddress,
        'latest',
      ]);
      const wei = BigInt(hexBal);
      const ok = wei > 0n;
      console.log(`  ${ok ? 'OK  ' : 'MISS'} ${rail.name.padEnd(14)} ${formatEth(wei)} ${rail.symbol} (${rpcUrl})`);
      if (!ok) emptyChains.push(rail);
    }
    if (emptyChains.length > 0) {
      const names = emptyChains.map((c) => `${c.name} (${c.symbol})`).join(', ');
      console.error(`\nMissing gas on: ${names}`);
      console.error(`Send a small amount of native gas to ${deployerAddress} and re-run the exact same command.`);
      if (args.network === 'mainnet' && !args.baseOnly && !emptyChains.some((c) => c.rail === 'base-usdc')) {
        console.error(
          `Tip: Base already has gas — run \`pnpm launch -- --instance ${args.instance} --base-only\` now and add spoke chains later.`,
        );
      }
      process.exit(1);
    }
  }

  const prevContracts =
    existingProfile?.network === args.network
      ? existingProfile.contracts || {}
      : legacyState?.contracts?.network === args.network
        ? legacyState.contracts
        : {};

  let vaultAddress = mergedEnv.BASE_VAULT_ADDRESS?.trim() || prevContracts.vaultAddress || '';
  let depositRouterAddress = mergedEnv.DEPOSIT_ROUTER_ADDRESS?.trim() || prevContracts.depositRouterAddress || '';
  let cctpRouterAddress = mergedEnv.CCTP_ROUTER_ADDRESS?.trim() || prevContracts.cctpRouterAddress || '';
  const deploySalt = mergedEnv.DEPLOY_SALT?.trim() || DEFAULT_DEPOSIT_ROUTER_SALT;

  if (!args.skipContracts) {
    console.log('\n[3/5] Deploying immutable contracts (0 fork RPC, multi-RPC failover)...');
    buildContractsOffline();

    const prevSigner =
      existingProfile?.addresses?.withdrawSignerAddress || legacyState?.contracts?.withdrawSignerAddress || '';
    if (
      vaultAddress &&
      (!prevSigner || prevSigner.toLowerCase() === keys.withdrawSignerAddress.toLowerCase()) &&
      (await hasContractCode(hubRpcUrls, vaultAddress))
    ) {
      vaultAddress = checksumAddress(vaultAddress);
      console.log(`  BaseVault (already deployed): ${vaultAddress}`);
    } else {
      vaultAddress = await deployWithForgeCreate(
        'src/BaseVault.sol:BaseVault',
        [profileSpec.hubUsdc, keys.withdrawSignerAddress, checksumAddress(authorityAddress)],
        hubRpcUrls,
        deployerKey,
      );
      console.log(`  BaseVault deployed:           ${vaultAddress}`);
      depositRouterAddress = '';
      cctpRouterAddress = '';
    }

    for (const rail of railsToDeploy) {
      const addr = await deployDepositRouterDeterministic(
        vaultAddress,
        rail.name,
        rail.rpcUrls,
        deployerKey,
        deploySalt,
      );
      if (depositRouterAddress && addr.toLowerCase() !== depositRouterAddress.toLowerCase()) {
        throw new Error(`DepositRouter address mismatch on ${rail.name}: ${addr} !== ${depositRouterAddress}`);
      }
      depositRouterAddress = addr;
    }

    if (cctpRouterAddress && (await hasContractCode(hubRpcUrls, cctpRouterAddress))) {
      cctpRouterAddress = checksumAddress(cctpRouterAddress);
      console.log(`  CctpRouter (already deployed): ${cctpRouterAddress}`);
    } else {
      cctpRouterAddress = await deployWithForgeCreate(
        'src/BaseVaultCctpRouter.sol:BaseVaultCctpRouter',
        [vaultAddress, depositRouterAddress, profileSpec.tokenMessenger],
        hubRpcUrls,
        deployerKey,
      );
      console.log(`  CctpRouter deployed:           ${cctpRouterAddress}`);
    }
  }

  if (!vaultAddress || !depositRouterAddress) {
    throw new Error('No deployed contract addresses found. Run without --skip-contracts first.');
  }

  console.log('\n[4/5] Preparing instance profile & Cloudflare D1 (zero repo pollution)...');
  const resolvedD1Id = args.skipWorker
    ? d1DatabaseId
    : ensureD1Database(d1DatabaseName, args.d1Id, d1DatabaseId);

  const instanceProfile = savePublicInstanceProfile(instanceFile, {
    instance: args.instance,
    network: args.network,
    workerName: args.instance,
    domains,
    d1DatabaseName,
    d1DatabaseId: resolvedD1Id,
    addresses: {
      withdrawSignerAddress: keys.withdrawSignerAddress,
      authorityAddress: checksumAddress(authorityAddress),
      relayerEthAddress: keys.relayerEthAddress,
      coldTreasuryAddress: coldTreasuryAddress ? checksumAddress(coldTreasuryAddress) : '',
    },
    contracts: {
      vaultAddress: checksumAddress(vaultAddress),
      depositRouterAddress: checksumAddress(depositRouterAddress),
      depositSweeperInitCodeHash:
        mergedEnv.DEPOSIT_SWEEPER_INIT_CODE_HASH?.trim() ||
        existingProfile?.contracts?.depositSweeperInitCodeHash ||
        DEFAULT_SWEEPER_INIT_CODE_HASH,
      cctpRouterAddress: cctpRouterAddress ? checksumAddress(cctpRouterAddress) : '',
      enabledRails: railsToDeploy.map((r) => r.rail),
    },
    config: {
      baseChainId: profileSpec.hubChainId,
      baseRpcUrl: hubRpcUrls.join(','),
      baseUsdcAddress: profileSpec.hubUsdc,
      baseExplorerUrl: profileSpec.hubExplorer,
      cctpTokenMessengerAddress: profileSpec.tokenMessenger,
      cctpMessageTransmitterAddress: profileSpec.messageTransmitter,
      cctpIrisApiUrl: profileSpec.irisApi,
      autoSweepThresholdRaw:
        mergedEnv.AUTO_SWEEP_THRESHOLD_RAW?.trim() || existingProfile?.config?.autoSweepThresholdRaw || '50000000',
      hotFloatMaxRaw: mergedEnv.HOT_FLOAT_MAX_RAW?.trim() || existingProfile?.config?.hotFloatMaxRaw || '',
      hotFloatTargetRaw: mergedEnv.HOT_FLOAT_TARGET_RAW?.trim() || existingProfile?.config?.hotFloatTargetRaw || '',
      webhookUrl: mergedEnv.WEBHOOK_URL?.trim() || existingProfile?.config?.webhookUrl || '',
      arbRpcUrl: mergedEnv.ARB_RPC_URL?.trim() || existingProfile?.config?.arbRpcUrl || '',
      opRpcUrl: mergedEnv.OP_RPC_URL?.trim() || existingProfile?.config?.opRpcUrl || '',
      polygonRpcUrl: mergedEnv.POLYGON_RPC_URL?.trim() || existingProfile?.config?.polygonRpcUrl || '',
      ethRpcUrl: mergedEnv.ETH_RPC_URL?.trim() || existingProfile?.config?.ethRpcUrl || '',
      avaxRpcUrl: mergedEnv.AVAX_RPC_URL?.trim() || existingProfile?.config?.avaxRpcUrl || '',
    },
  });

  if (args.skipWorker) {
    console.log(`\nSaved public instance profile to ${instanceFile} and skipped Cloudflare deploy (--skip-deploy-worker).`);
    return;
  }

  console.log('\n[5/5] Migrating D1, building (`cf build`), and deploying Worker + secrets...');
  const deployEnv = {
    ...process.env,
    ...buildInstanceDeployEnv(instanceProfile),
  };

  execFileSync('pnpm', ['exec', 'cf', 'd1', 'migrations', 'apply', resolvedD1Id, '--dir', 'migrations'], {
    cwd: ROOT,
    env: deployEnv,
    stdio: 'inherit',
  });
  execFileSync('pnpm', ['exec', 'cf', 'build'], {
    cwd: ROOT,
    env: deployEnv,
    stdio: 'inherit',
  });

  const tmpSecretsFile = resolve(ROOT, `.basevault-secrets-${args.instance}-${process.pid}.json`);
  writeFileSync(
    tmpSecretsFile,
    JSON.stringify({
      API_KEY: keys.apiKey,
      WITHDRAW_SIGNER_KEY: keys.withdrawSignerKey,
      RELAYER_ETH_KEY: keys.relayerEthKey,
      WEBHOOK_SECRET: keys.webhookSecret,
    }),
    { mode: 0o600 },
  );
  try {
    execFileSync('pnpm', ['exec', 'cf', 'deploy', '--prebuilt', '--secrets-file', tmpSecretsFile], {
      cwd: ROOT,
      env: deployEnv,
      stdio: 'inherit',
    });
  } finally {
    if (existsSync(tmpSecretsFile)) unlinkSync(tmpSecretsFile);
  }

  console.log('\n============================================================');
  console.log(`BaseVault instance "${args.instance}" is LIVE!`);
  console.log('============================================================');
  console.log(`  Instance profile: ${instanceFile} (public metadata only; zero keys on disk)`);
  if (domains.length > 0) console.log(`  Domain(s):        ${domains.map((d) => `https://${d}`).join(', ')}`);
  console.log(`  API_KEY:          ${keys.apiKey}`);
  console.log(`  WEBHOOK_SECRET:   ${keys.webhookSecret}`);
  console.log(`  BaseVault:        ${instanceProfile.contracts.vaultAddress}`);
  console.log(`  DepositRouter:    ${instanceProfile.contracts.depositRouterAddress}`);
  console.log(`  CctpRouter:       ${instanceProfile.contracts.cctpRouterAddress}`);
  console.log(`  Enabled rails:    ${instanceProfile.contracts.enabledRails.join(', ')}`);
  console.log(`  D1 database ID:   ${resolvedD1Id}`);
  if (keys.generatedEphemeral) {
    console.log('\n============================================================');
    console.log('AUTO-GENERATED PRIVATE KEYS (BACK UP OFFLINE NOW — SHOWN ONCE):');
    console.log(`  WITHDRAW_SIGNER_KEY=${keys.withdrawSignerKey}`);
    console.log(`  RELAYER_ETH_KEY=${keys.relayerEthKey}`);
    console.log('============================================================');
  }
  console.log('\nSecurity note: no private keys were written to disk and `cloudflare.config.ts` remains clean.');
  console.log('  - WITHDRAW_SIGNER_KEY needs 0 ETH and can be rotated zero-downtime anytime via `pnpm rotate-signer`.');
  console.log('  - RELAYER_ETH_KEY holds zero privileges and can be hot-swapped anytime.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nDeploy failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
