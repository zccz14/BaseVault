#!/usr/bin/env node
/**
 * Zero-downtime BaseVault cashier signer rotation (`pnpm rotate-signer`).
 *
 * Rotates `BaseVault.signer` (and optionally `authority`) on-chain without changing any
 * deposit address or redeploying BaseVault / BaseVaultDepositRouter / BaseVaultCctpRouter:
 *   - Multi-instance aware (`--instance <name>`): reads public metadata from
 *     `.basevault-instances/<name>.json` and deploys via build-time env vars without
 *     mutating Git-tracked `cloudflare.config.ts` or writing private keys to disk.
 *   - Multi-RPC automatic failover across Base RPC endpoints.
 *   - 2-wallet mode (`authority == oldSigner`): atomically swaps BOTH `signer` and `authority`
 *     to the new key in 1 gasless `rotateSignerBySig` tx paid by `RELAYER_ETH_KEY`.
 *   - Cold-authority mode (`authority != oldSigner`): keeps the cold `authority` unchanged
 *     (passes `newAuthority = 0x000...000`) and evicts the leaked hot `signer` in 1 tx.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  buildInstanceDeployEnv,
  checksumAddress,
  evmAddressFromKey,
  normalizePrivateKey,
  parseDotEnv,
  resolveInstanceProfilePath,
  rpcCallWithFailover,
  sanitizeInstanceProfile,
} from './bootstrap.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const LEGACY_STATE_FILE = resolve(ROOT, '.basevault-bootstrap.json');
const ENV_FILE = resolve(ROOT, '.env');
const CF_CONFIG_FILE = resolve(ROOT, 'cloudflare.config.ts');
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const DEFAULT_BASE_RPCS = ['https://mainnet.base.org', 'https://base.drpc.org', 'https://1rpc.io/base'];

const enc = new TextEncoder();

function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, '');
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function bytesToHex(bytes) {
  return '0x' + Buffer.from(bytes).toString('hex');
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

function padUint256(value) {
  return hexToBytes(BigInt(value).toString(16).padStart(64, '0'));
}

function padAddress(addr) {
  const out = new Uint8Array(32);
  out.set(hexToBytes(addr), 12);
  return out;
}

function selectorOf(sig) {
  return keccak_256(enc.encode(sig)).subarray(0, 4);
}

function decodeAddress(hex) {
  const bytes = hexToBytes(hex);
  return checksumAddress(bytesToHex(bytes.subarray(12, 32)));
}

function bigintToMinimalBytes(value) {
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return hexToBytes(hex);
}

function encodeRlpLength(len, offset) {
  if (len < 56) return new Uint8Array([len + offset]);
  const lenBytes = bigintToMinimalBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

function rlpEncode(item) {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] < 0x80) return item;
    return concatBytes(encodeRlpLength(item.length, 0x80), item);
  }
  const encoded = concatBytes(...item.map((x) => rlpEncode(x)));
  return concatBytes(encodeRlpLength(encoded.length, 0xc0), encoded);
}

function signEip1559Tx(privateKeyHex, tx) {
  const priv = hexToBytes(privateKeyHex);
  const fields = [
    bigintToMinimalBytes(tx.chainId),
    bigintToMinimalBytes(tx.nonce),
    bigintToMinimalBytes(tx.maxPriorityFeePerGas),
    bigintToMinimalBytes(tx.maxFeePerGas),
    bigintToMinimalBytes(tx.gasLimit),
    hexToBytes(tx.to),
    bigintToMinimalBytes(0n),
    hexToBytes(tx.data),
    [],
  ];
  const unsigned = concatBytes(new Uint8Array([0x02]), rlpEncode(fields));
  const sigHash = keccak_256(unsigned);
  const rec = secp256k1.sign(sigHash, priv, { prehash: false, format: 'recovered', lowS: true });
  const signed = concatBytes(
    new Uint8Array([0x02]),
    rlpEncode([
      ...fields,
      bigintToMinimalBytes(BigInt(rec[0])),
      bigintToMinimalBytes(BigInt(bytesToHex(rec.subarray(1, 33)))),
      bigintToMinimalBytes(BigInt(bytesToHex(rec.subarray(33, 65)))),
    ]),
  );
  return { rawTx: bytesToHex(signed), txHash: bytesToHex(keccak_256(signed)) };
}

const DOMAIN_TYPEHASH = keccak_256(
  enc.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const NAME_HASH = keccak_256(enc.encode('BaseVault'));
const VERSION_HASH = keccak_256(enc.encode('1'));
const ROTATE_SIGNER_TYPEHASH = keccak_256(
  enc.encode('RotateSigner(address newSigner,address newAuthority,uint256 nonce)'),
);

const SEL_SIGNER = selectorOf('signer()');
const SEL_AUTHORITY = selectorOf('authority()');
const SEL_SIGNER_NONCE = selectorOf('signerNonce()');
const SEL_ROTATE_SIGNER = selectorOf('rotateSigner(address,address)');
const SEL_ROTATE_SIGNER_BY_SIG = selectorOf('rotateSignerBySig(address,address,uint256,bytes)');

function signRotateEip712(authorityKeyHex, { chainId, vaultAddress, newSigner, newAuthority, nonce }) {
  const domainSep = keccak_256(
    concatBytes(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, padUint256(chainId), padAddress(vaultAddress)),
  );
  const structHash = keccak_256(
    concatBytes(ROTATE_SIGNER_TYPEHASH, padAddress(newSigner), padAddress(newAuthority), padUint256(nonce)),
  );
  const digest = keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), domainSep, structHash));
  const rec = secp256k1.sign(digest, hexToBytes(authorityKeyHex), {
    prehash: false,
    format: 'recovered',
    lowS: true,
  });
  const sig = new Uint8Array(65);
  sig.set(rec.subarray(1, 65), 0);
  sig[64] = rec[0] + 27;
  return bytesToHex(sig);
}

function encodeRotateSignerBySig(newSigner, newAuthority, nonce, sigHex) {
  const paddedSig = new Uint8Array(96);
  paddedSig.set(hexToBytes(sigHex), 0);
  return bytesToHex(
    concatBytes(
      SEL_ROTATE_SIGNER_BY_SIG,
      padAddress(newSigner),
      padAddress(newAuthority),
      padUint256(nonce),
      padUint256(128n),
      padUint256(65n),
      paddedSig,
    ),
  );
}

function encodeRotateSignerDirect(newSigner, newAuthority) {
  return bytesToHex(concatBytes(SEL_ROTATE_SIGNER, padAddress(newSigner), padAddress(newAuthority)));
}

export function parseRotateArgs(argv) {
  const args = {
    instance: 'basevault',
    generate: false,
    onchainOnly: false,
    newAuthority: '',
    vaultUrl: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === '--instance' || a === '--name') && argv[i + 1]) args.instance = argv[++i].trim().toLowerCase();
    else if (a === '--generate') args.generate = true;
    else if (a === '--onchain-only') args.onchainOnly = true;
    else if (a === '--new-authority' && argv[i + 1]) args.newAuthority = argv[++i].trim();
    else if (a === '--url' && argv[i + 1]) args.vaultUrl = argv[++i].trim().replace(/\/+$/, '');
    else if (a === '--help' || a === '-h') {
      console.log(`BaseVault Zero-Downtime Signer Rotation (pnpm rotate-signer)

Usage:
  AUTHORITY_KEY=0x... NEW_WITHDRAW_SIGNER_KEY=0x... pnpm rotate-signer -- --instance my-vault
  AUTHORITY_KEY=0x... pnpm rotate-signer -- --instance my-vault --generate

Options:
  --instance <name>        Instance profile name under .basevault-instances/<name>.json (default: basevault)
  --generate               Generate a brand-new 32-byte WITHDRAW_SIGNER_KEY automatically
  --new-authority <0x...>  Explicitly set BaseVault.authority (defaults to newSigner in 2-wallet mode,
                           or unchanged 0x000...000 when a separate cold authority is already configured)
  --onchain-only           Only execute the on-chain rotation tx (skip Worker redeploy)
  --url <https://...>      BaseVault Worker URL; if provided with API_KEY, calls /api/v1/withdrawals/resign-pending
`);
      process.exit(0);
    }
  }
  return args;
}

export function computeRotationPlan({ onchainSigner, onchainAuthority, newSigner, explicitNewAuthority }) {
  const normSigner = checksumAddress(onchainSigner);
  const normAuth = checksumAddress(onchainAuthority);
  const normNewSigner = checksumAddress(newSigner);

  if (explicitNewAuthority) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(explicitNewAuthority)) {
      throw new Error(`Invalid --new-authority address: ${explicitNewAuthority}`);
    }
    const target = checksumAddress(explicitNewAuthority);
    return {
      newSigner: normNewSigner,
      newAuthorityParam: target,
      effectiveAuthorityAfter: target === ZERO_ADDRESS ? normAuth : target,
      mode: 'explicit',
    };
  }

  if (normAuth.toLowerCase() === normSigner.toLowerCase()) {
    return {
      newSigner: normNewSigner,
      newAuthorityParam: normNewSigner,
      effectiveAuthorityAfter: normNewSigner,
      mode: 'two-wallet-atomic',
    };
  }

  return {
    newSigner: normNewSigner,
    newAuthorityParam: ZERO_ADDRESS,
    effectiveAuthorityAfter: normAuth,
    mode: 'cold-authority-preserved',
  };
}

function readConfigText(content, key) {
  const re = new RegExp(`${key}:\\s*bindings\\.text\\([\\s\\S]*?'([^']*)'`);
  const m = content.match(re);
  return m ? m[1] : '';
}

function parseRpcCsv(raw) {
  return (raw ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

async function waitForReceipt(rpcUrls, txHash, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { result: receipt } = await rpcCallWithFailover(rpcUrls, 'eth_getTransactionReceipt', [txHash]);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timed out waiting for rotation tx receipt: ${txHash}`);
}

async function main() {
  const args = parseRotateArgs(process.argv.slice(2));
  const dotEnv = existsSync(ENV_FILE) ? parseDotEnv(readFileSync(ENV_FILE, 'utf8')) : {};
  const mergedEnv = { ...dotEnv, ...process.env };
  const instanceFile = resolveInstanceProfilePath(args.instance);
  const instanceProfile = existsSync(instanceFile) ? JSON.parse(readFileSync(instanceFile, 'utf8')) : null;
  const legacyState =
    args.instance === 'basevault' && existsSync(LEGACY_STATE_FILE)
      ? JSON.parse(readFileSync(LEGACY_STATE_FILE, 'utf8'))
      : {};
  const cfText = existsSync(CF_CONFIG_FILE) ? readFileSync(CF_CONFIG_FILE, 'utf8') : '';

  const vaultAddress = (
    mergedEnv.BASE_VAULT_ADDRESS ||
    instanceProfile?.contracts?.vaultAddress ||
    legacyState.contracts?.vaultAddress ||
    readConfigText(cfText, 'BASE_VAULT_ADDRESS')
  ).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddress)) {
    throw new Error(
      `BASE_VAULT_ADDRESS not found (set env var or deploy instance "${args.instance}" first).`,
    );
  }

  const rpcUrls = parseRpcCsv(
    mergedEnv.BASE_RPC_URL || instanceProfile?.config?.baseRpcUrl || readConfigText(cfText, 'BASE_RPC_URL'),
  );
  const effectiveRpcUrls = rpcUrls.length > 0 ? rpcUrls : DEFAULT_BASE_RPCS;
  const chainId = BigInt(
    (
      mergedEnv.BASE_CHAIN_ID ||
      instanceProfile?.config?.baseChainId ||
      readConfigText(cfText, 'BASE_CHAIN_ID') ||
      '8453'
    ).trim(),
  );

  const rawAuthorityKey = mergedEnv.AUTHORITY_KEY || mergedEnv.WITHDRAW_SIGNER_KEY || legacyState.keys?.withdrawSignerKey;
  if (!rawAuthorityKey) {
    throw new Error('Provide AUTHORITY_KEY (or current WITHDRAW_SIGNER_KEY in 2-wallet mode).');
  }
  const authorityKey = normalizePrivateKey(rawAuthorityKey, 'AUTHORITY_KEY');
  const authorityCallerAddress = checksumAddress(evmAddressFromKey(authorityKey));

  const generated = !mergedEnv.NEW_WITHDRAW_SIGNER_KEY && args.generate;
  const rawNewSignerKey = mergedEnv.NEW_WITHDRAW_SIGNER_KEY || (args.generate ? bytesToHex(randomBytes(32)) : '');
  if (!rawNewSignerKey) {
    throw new Error('Provide NEW_WITHDRAW_SIGNER_KEY=0x... or pass --generate to create a new cashier key.');
  }
  const newSignerKey = normalizePrivateKey(rawNewSignerKey, 'NEW_WITHDRAW_SIGNER_KEY');
  const newSignerAddress = checksumAddress(evmAddressFromKey(newSignerKey));

  const rawRelayerKey = mergedEnv.RELAYER_ETH_KEY || legacyState.keys?.relayerEthKey || '';
  const relayerKey = rawRelayerKey ? normalizePrivateKey(rawRelayerKey, 'RELAYER_ETH_KEY') : null;

  const [signerRes, authorityRes, nonceRes] = await Promise.all([
    rpcCallWithFailover(effectiveRpcUrls, 'eth_call', [{ to: vaultAddress, data: bytesToHex(SEL_SIGNER) }, 'latest']),
    rpcCallWithFailover(effectiveRpcUrls, 'eth_call', [{ to: vaultAddress, data: bytesToHex(SEL_AUTHORITY) }, 'latest']),
    rpcCallWithFailover(effectiveRpcUrls, 'eth_call', [{ to: vaultAddress, data: bytesToHex(SEL_SIGNER_NONCE) }, 'latest']),
  ]);
  const onchainSigner = decodeAddress(signerRes.result);
  const onchainAuthority = decodeAddress(authorityRes.result);
  const signerNonce = BigInt(nonceRes.result);

  if (authorityCallerAddress.toLowerCase() !== onchainAuthority.toLowerCase()) {
    throw new Error(
      `AUTHORITY_KEY (${authorityCallerAddress}) does not match live on-chain BaseVault.authority() (${onchainAuthority}).`,
    );
  }

  const plan = computeRotationPlan({
    onchainSigner,
    onchainAuthority,
    newSigner: newSignerAddress,
    explicitNewAuthority: args.newAuthority || mergedEnv.NEW_AUTHORITY_ADDRESS || '',
  });

  console.log('\nBaseVault Zero-Downtime Signer Rotation');
  console.log(`  Instance:           ${args.instance}`);
  console.log(`  BaseVault:          ${vaultAddress} (chain ${chainId})`);
  console.log(`  Current signer:     ${onchainSigner}`);
  console.log(`  New signer:         ${plan.newSigner}`);
  console.log(`  Current authority:  ${onchainAuthority}`);
  console.log(`  Authority after:    ${plan.effectiveAuthorityAfter} (${plan.mode})`);
  console.log(`  On-chain nonce:     ${signerNonce}`);

  const senderKey = relayerKey ?? authorityKey;
  const senderAddress = checksumAddress(evmAddressFromKey(senderKey));
  const useGaslessSig = senderAddress.toLowerCase() !== onchainAuthority.toLowerCase();

  let calldata;
  if (useGaslessSig) {
    const sig = signRotateEip712(authorityKey, {
      chainId,
      vaultAddress,
      newSigner: plan.newSigner,
      newAuthority: plan.newAuthorityParam,
      nonce: signerNonce,
    });
    calldata = encodeRotateSignerBySig(plan.newSigner, plan.newAuthorityParam, signerNonce, sig);
    console.log(`  Broadcast mode:     gasless rotateSignerBySig via relayer ${senderAddress}`);
  } else {
    calldata = encodeRotateSignerDirect(plan.newSigner, plan.newAuthorityParam);
    console.log(`  Broadcast mode:     direct rotateSigner from authority ${senderAddress}`);
  }

  const [txNonceRes, blockRes, priorityRes, estGasRes] = await Promise.all([
    rpcCallWithFailover(effectiveRpcUrls, 'eth_getTransactionCount', [senderAddress, 'pending']),
    rpcCallWithFailover(effectiveRpcUrls, 'eth_getBlockByNumber', ['latest', false]),
    rpcCallWithFailover(effectiveRpcUrls, 'eth_maxPriorityFeePerGas', []).catch(() => ({ result: '0x5f5e100' })),
    rpcCallWithFailover(effectiveRpcUrls, 'eth_estimateGas', [{ from: senderAddress, to: vaultAddress, data: calldata }]),
  ]);

  const baseFee = blockRes.result?.baseFeePerGas ? BigInt(blockRes.result.baseFeePerGas) : 100_000_000n;
  const priority = BigInt(priorityRes.result) > 5_000_000n ? BigInt(priorityRes.result) : 5_000_000n;
  const estGas = BigInt(estGasRes.result);
  const { rawTx, txHash } = signEip1559Tx(senderKey, {
    chainId,
    nonce: BigInt(txNonceRes.result),
    maxPriorityFeePerGas: priority,
    maxFeePerGas: baseFee * 2n + priority,
    gasLimit: estGas + estGas / 3n + 30_000n,
    to: vaultAddress,
    data: calldata,
  });

  const sentRes = await rpcCallWithFailover(effectiveRpcUrls, 'eth_sendRawTransaction', [rawTx]);
  const sentHash = sentRes.result || txHash;
  console.log(`  Broadcasted tx:     ${sentHash}`);
  const receipt = await waitForReceipt(effectiveRpcUrls, sentHash);
  if (receipt.status !== '0x1') {
    throw new Error(`Rotation transaction reverted: ${sentHash}`);
  }

  const verifiedRes = await rpcCallWithFailover(effectiveRpcUrls, 'eth_call', [
    { to: vaultAddress, data: bytesToHex(SEL_SIGNER) },
    'latest',
  ]);
  const verifiedSigner = decodeAddress(verifiedRes.result);
  if (verifiedSigner.toLowerCase() !== plan.newSigner.toLowerCase()) {
    throw new Error(`On-chain signer mismatch after rotation: ${verifiedSigner}`);
  }
  console.log(`  Confirmed on-chain: BaseVault.signer() == ${verifiedSigner}`);

  if (generated) {
    console.log('\n============================================================');
    console.log('NEW WITHDRAW_SIGNER_KEY (BACK UP OFFLINE NOW — SHOWN ONCE):');
    console.log(`  ${newSignerKey}`);
    console.log('============================================================');
  }

  if (args.onchainOnly) {
    console.log('\nOn-chain rotation complete (--onchain-only). Update Cloudflare WITHDRAW_SIGNER_KEY & WITHDRAW_SIGNER_ADDRESS next.');
    return;
  }

  let deployEnv = {
    ...process.env,
    WORKER_NAME: args.instance,
    WITHDRAW_SIGNER_ADDRESS: plan.newSigner,
  };
  if (instanceProfile) {
    const updated = sanitizeInstanceProfile({
      ...instanceProfile,
      addresses: {
        ...(instanceProfile.addresses || {}),
        withdrawSignerAddress: plan.newSigner,
        authorityAddress: plan.effectiveAuthorityAfter,
      },
      updatedAt: new Date().toISOString(),
    });
    mkdirSync(dirname(instanceFile), { recursive: true });
    writeFileSync(instanceFile, JSON.stringify(updated, null, 2) + '\n', { mode: 0o644 });
    deployEnv = { ...process.env, ...buildInstanceDeployEnv(updated) };
  }

  console.log('\nBuilding and deploying updated Worker + new WITHDRAW_SIGNER_KEY secret (zero repo mutation)...');
  execFileSync('pnpm', ['exec', 'cf', 'build'], { cwd: ROOT, env: deployEnv, stdio: 'inherit' });
  const tmpSecrets = resolve(ROOT, `.basevault-rotate-secret-${args.instance}-${process.pid}.json`);
  writeFileSync(tmpSecrets, JSON.stringify({ WITHDRAW_SIGNER_KEY: newSignerKey }), { mode: 0o600 });
  try {
    execFileSync('pnpm', ['exec', 'cf', 'deploy', '--prebuilt', '--secrets-file', tmpSecrets], {
      cwd: ROOT,
      env: deployEnv,
      stdio: 'inherit',
    });
  } finally {
    if (existsSync(tmpSecrets)) unlinkSync(tmpSecrets);
  }

  const primaryDomain = instanceProfile?.domains?.[0] ? `https://${instanceProfile.domains[0]}` : '';
  const vaultUrl = args.vaultUrl || (mergedEnv.BASEVAULT_URL || primaryDomain).trim().replace(/\/+$/, '');
  const apiKey = (mergedEnv.API_KEY || legacyState.keys?.apiKey || '').trim();
  if (vaultUrl && apiKey) {
    console.log(`\nRe-signing any pending vouchers at ${vaultUrl}/api/v1/withdrawals/resign-pending ...`);
    const res = await fetch(`${vaultUrl}/api/v1/withdrawals/resign-pending`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const body = await res.json().catch(() => ({}));
    console.log(`  resign-pending -> HTTP ${res.status}:`, JSON.stringify(body));
  } else {
    console.log(
      '\nOptional final step: if any unbroadcast withdrawals were queued during rotation, run:\n' +
        '  curl -X POST -H "Authorization: Bearer $API_KEY" https://<your-worker>/api/v1/withdrawals/resign-pending',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nSigner rotation failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
