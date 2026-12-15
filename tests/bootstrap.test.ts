import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEPOSIT_ROUTER_SALT,
  NICK_FACTORY_ADDRESS,
  buildDepositRouterDeployment,
  buildInstanceDeployEnv,
  checksumAddress,
  evmAddressFromKey,
  parseD1UuidFromOutput,
  parseDotEnv,
  parseForgeCreateAddress,
  parseLaunchArgs,
  patchCloudflareConfig,
  resolveInstanceProfilePath,
  resolveKeys,
  rpcCallWithFailover,
  sanitizeInstanceProfile,
} from '../scripts/bootstrap.mjs';
import { computeRotationPlan, parseRotateArgs } from '../scripts/rotate-signer.mjs';

const CF_CONFIG_PATH = fileURLToPath(new URL('../cloudflare.config.ts', import.meta.url).href);
const ROUTER_ARTIFACT_PATH = fileURLToPath(
  new URL('../contracts/out/BaseVaultDepositRouter.sol/BaseVaultDepositRouter.json', import.meta.url).href,
);

const KEY_A = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KEY_B = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe('bootstrap (pnpm launch) helpers', () => {
  it('parses .env files with comments, blank lines, and optional quotes', () => {
    const parsed = parseDotEnv(`
      # comment
      WITHDRAW_SIGNER_KEY="${KEY_A}"
      RELAYER_ETH_KEY='${KEY_B}'
      WEBHOOK_URL=https://app.example.com/hook
      EMPTY_VAL=
    `);
    expect(parsed).toEqual({
      WITHDRAW_SIGNER_KEY: KEY_A,
      RELAYER_ETH_KEY: KEY_B,
      WEBHOOK_URL: 'https://app.example.com/hook',
    });
  });

  it('resolves role-separated keys, derives addresses, and rejects identical signer/relayer keys', () => {
    const keys = resolveKeys({ WITHDRAW_SIGNER_KEY: KEY_A.slice(2), RELAYER_ETH_KEY: KEY_B });
    expect(keys.withdrawSignerKey).toBe(KEY_A);
    expect(keys.relayerEthKey).toBe(KEY_B);
    expect(keys.withdrawSignerAddress).toBe(evmAddressFromKey(KEY_A));
    expect(keys.relayerEthAddress).toBe(evmAddressFromKey(KEY_B));
    expect(keys.apiKey).toMatch(/^bv_/);
    expect(keys.webhookSecret).toMatch(/^whsec_/);

    expect(() => resolveKeys({ WITHDRAW_SIGNER_KEY: KEY_A, RELAYER_ETH_KEY: KEY_A })).toThrow(/DIFFERENT wallets/);
  });

  it('parses multi-instance launch arguments, validates slugs and domains', () => {
    const args = parseLaunchArgs([
      '--instance',
      'Norm-Vault',
      '--domain',
      'norm-vault.ntnl.io,vault2.ntnl.io',
      '--domain',
      'NORM-VAULT.ntnl.io',
      '--d1-name',
      'norm-vault-db',
      '--base-only',
      '--dry-run',
    ]);
    expect(args).toEqual({
      network: 'mainnet',
      instance: 'norm-vault',
      domains: ['norm-vault.ntnl.io', 'vault2.ntnl.io'],
      d1Name: 'norm-vault-db',
      d1Id: '',
      keysOnly: false,
      skipContracts: false,
      skipWorker: false,
      baseOnly: true,
      dryRun: true,
    });

    expect(() => parseLaunchArgs(['--instance', '../bad'])).toThrow(/Invalid --instance/);
    expect(() => parseLaunchArgs(['--domain', 'https://vault.example.com'])).toThrow(/Invalid --domain/);
    expect(resolveInstanceProfilePath('norm-vault')).toMatch(/\.basevault-instances\/norm-vault\.json$/);
  });

  it('strips all private keys and secrets from saved instance profiles and builds deploy env vars', () => {
    const clean = sanitizeInstanceProfile({
      instance: 'norm-vault',
      network: 'mainnet',
      domains: ['norm-vault.ntnl.io'],
      d1DatabaseId: 'be636af6-1a09-4da4-9625-77c0ced93353',
      keys: { withdrawSignerKey: KEY_A, relayerEthKey: KEY_B, apiKey: 'bv_secret' },
      withdrawSignerKey: KEY_A,
      apiKey: 'bv_secret',
      addresses: {
        withdrawSignerAddress: '0xAb601a7087B04Cb93a02adC601fb758ddD805DEA',
        authorityAddress: '0xfD1f0484efEc76236b9DD457876381b6C94B183E',
        relayerEthAddress: '0x1111111111111111111111111111111111111111',
        coldTreasuryAddress: '0x056fcd786E381d6bb883C2DCd93f09851981FCA3',
      },
      contracts: {
        vaultAddress: '0x4C19A4f28AeEBad40C3341f1697c5C50DC5cC476',
        depositRouterAddress: '0xFb11DC1C55221379eC4a5E786C309F2244A42fF6',
        cctpRouterAddress: '0xC8B9b40141339cFcDFf47801873be6553bA01E3A',
        enabledRails: ['base-usdc', 'arb-usdc', 'op-usdc', 'polygon-usdc'],
      },
      config: {
        baseChainId: '8453',
        baseRpcUrl: 'https://mainnet.base.org,https://base.drpc.org,https://1rpc.io/base',
        hotFloatMaxRaw: '500000000',
        hotFloatTargetRaw: '250000000',
      },
    });

    const serialized = JSON.stringify(clean);
    expect(serialized).not.toContain(KEY_A);
    expect(serialized).not.toContain(KEY_B);
    expect(serialized).not.toContain('bv_secret');
    expect((clean as Record<string, unknown>).keys).toBeUndefined();

    const env = buildInstanceDeployEnv(clean);
    expect(env.WORKER_NAME).toBe('norm-vault');
    expect(env.WORKER_DOMAINS).toBe('norm-vault.ntnl.io');
    expect(env.D1_DATABASE_ID).toBe('be636af6-1a09-4da4-9625-77c0ced93353');
    expect(env.BASE_VAULT_ADDRESS).toBe('0x4C19A4f28AeEBad40C3341f1697c5C50DC5cC476');
    expect(env.DEPOSIT_ROUTER_ADDRESS).toBe('0xFb11DC1C55221379eC4a5E786C309F2244A42fF6');
    expect(env.WITHDRAW_SIGNER_ADDRESS).toBe('0xAb601a7087B04Cb93a02adC601fb758ddD805DEA');
    expect(env.DEPOSIT_ENABLED_RAILS).toBe('base-usdc,arb-usdc,op-usdc,polygon-usdc');
    expect(env.HOT_FLOAT_MAX_RAW).toBe('500000000');
  });

  it('computes offline Nick Factory calldata & deterministic CREATE2 address for DepositRouter', () => {
    const plan = buildDepositRouterDeployment('0x4c19a4f28aeebad40c3341f1697c5c50dc5cc476', '0x6080604052');
    expect(plan.factoryAddress).toBe(NICK_FACTORY_ADDRESS);
    expect(plan.salt).toBe(DEFAULT_DEPOSIT_ROUTER_SALT);
    expect(plan.initCode).toBe(
      '0x60806040520000000000000000000000004c19a4f28aeebad40c3341f1697c5c50dc5cc476',
    );
    expect(plan.factoryCalldata).toBe(
      `${DEFAULT_DEPOSIT_ROUTER_SALT}60806040520000000000000000000000004c19a4f28aeebad40c3341f1697c5c50dc5cc476`,
    );
    expect(plan.predictedAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);

    // When Foundry build artifact is present, verify byte-exact match against live Base/Arb/OP/Polygon deployment.
    if (existsSync(ROUTER_ARTIFACT_PATH)) {
      const artifact = JSON.parse(readFileSync(ROUTER_ARTIFACT_PATH, 'utf8'));
      const realPlan = buildDepositRouterDeployment(
        '0x4C19A4f28AeEBad40C3341f1697c5C50DC5cC476',
        artifact.bytecode.object,
      );
      expect(realPlan.predictedAddress).toBe('0xFb11DC1C55221379eC4a5E786C309F2244A42fF6');
    }
  });

  it('parses forge create --json and plain text deployed addresses', () => {
    const noisyJson = `Compiling 3 files...\n{"deployer":"0x1111111111111111111111111111111111111111","deployedTo":"0x4c19a4f28aeebad40c3341f1697c5c50dc5cc476","transactionHash":"0x${'ab'.repeat(32)}"}`;
    expect(parseForgeCreateAddress(noisyJson)).toBe(checksumAddress('0x4c19a4f28aeebad40c3341f1697c5c50dc5cc476'));
    expect(
      parseForgeCreateAddress('Deployer: 0x1111111111111111111111111111111111111111\nDeployed to: 0x4c19a4f28aeebad40c3341f1697c5c50dc5cc476'),
    ).toBe('0x4C19A4f28AeEBad40C3341f1697c5C50DC5cC476');
  });

  it('fails over across RPC pools on 403/408/429/-32001 but stops immediately on execution revert', async () => {
    const tried: string[] = [];
    const { result, rpcUrl } = await rpcCallWithFailover(
      ['https://r1.test', 'https://r2.test', 'https://r3.test', 'https://r4.test'],
      'eth_getCode',
      ['0x4C19A4f28AeEBad40C3341f1697c5C50DC5cC476', 'latest'],
      async (input) => {
        const u = String(input);
        tried.push(u);
        if (u === 'https://r1.test') return new Response('forbidden', { status: 403 });
        if (u === 'https://r2.test') return new Response('timeout', { status: 408 });
        if (u === 'https://r3.test') {
          return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'block not found' } });
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x6001' });
      },
    );
    expect(result).toBe('0x6001');
    expect(rpcUrl).toBe('https://r4.test');
    expect(tried).toEqual(['https://r1.test', 'https://r2.test', 'https://r3.test', 'https://r4.test']);

    let revertAttempts = 0;
    await expect(
      rpcCallWithFailover(['https://a.test', 'https://b.test'], 'eth_call', [], async () => {
        revertAttempts += 1;
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
      }),
    ).rejects.toThrow(/reverted/);
    expect(revertAttempts).toBe(1);
  });

  it('extracts D1 database UUID from cf JSON array, JSON object, and plain CLI text', () => {
    const uuid = '12345678-1234-4123-8123-123456789abc';
    expect(parseD1UuidFromOutput(JSON.stringify([{ name: 'other', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, { name: 'basevault', uuid }]), 'basevault')).toBe(uuid);
    expect(parseD1UuidFromOutput(JSON.stringify({ result: { name: 'basevault', uuid } }), 'basevault')).toBe(uuid);
    expect(parseD1UuidFromOutput(`Created D1 database basevault (${uuid})`, 'basevault')).toBe(uuid);
    const realCfList = `result_info: {"count":2,"page":1,"per_page":100,"total_count":2}
[
  {"uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "basevault-staging"},
  {"uuid": "${uuid}", "name": "basevault"}
]`;
    expect(parseD1UuidFromOutput(realCfList, 'basevault')).toBe(uuid);
  });

  it('patches all expected bindings.text vars in cloudflare.config.ts (legacy helper)', () => {
    const raw = readFileSync(CF_CONFIG_PATH, 'utf8');
    const patched = patchCloudflareConfig(raw, {
      BASE_CHAIN_ID: '84532',
      BASE_RPC_URL: 'https://sepolia.base.org',
      BASE_USDC_ADDRESS: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      BASE_EXPLORER_URL: 'https://sepolia.basescan.org',
      BASE_VAULT_ADDRESS: '0x1111111111111111111111111111111111111111',
      DEPOSIT_ROUTER_ADDRESS: '0x2222222222222222222222222222222222222222',
      WITHDRAW_SIGNER_ADDRESS: '0x3333333333333333333333333333333333333333',
      CCTP_ROUTER_ADDRESS: '0x4444444444444444444444444444444444444444',
      CCTP_TOKEN_MESSENGER_ADDRESS: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
      CCTP_MESSAGE_TRANSMITTER_ADDRESS: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
      CCTP_IRIS_API_URL: 'https://iris-api-sandbox.circle.com',
      DEPOSIT_ENABLED_RAILS: 'base-usdc',
      COLD_TREASURY_ADDRESS: '0x5555555555555555555555555555555555555555',
      HOT_FLOAT_MAX_RAW: '5000000000',
      HOT_FLOAT_TARGET_RAW: '2000000000',
      WEBHOOK_URL: 'https://example.com/hook',
    });
    expect(patched).toContain("BASE_VAULT_ADDRESS: bindings.text(process.env.BASE_VAULT_ADDRESS?.trim() || '0x1111111111111111111111111111111111111111')");
    expect(patched).toContain("process.env.DEPOSIT_ENABLED_RAILS?.trim() || 'base-usdc'");
    expect(patched).toContain("COLD_TREASURY_ADDRESS: bindings.text(process.env.COLD_TREASURY_ADDRESS?.trim() || '0x5555555555555555555555555555555555555555')");
    expect(patched).toContain("HOT_FLOAT_MAX_RAW: bindings.text(process.env.HOT_FLOAT_MAX_RAW?.trim() || '5000000000')");
    expect(patched).toContain("WEBHOOK_URL: bindings.text(process.env.WEBHOOK_URL?.trim() || 'https://example.com/hook')");
  });

  it('plans signer rotation atomically in 2-wallet mode and preserves separate cold authority', () => {
    const oldSigner = '0x1111111111111111111111111111111111111111';
    const newSigner = '0x2222222222222222222222222222222222222222';
    const coldAuth = '0x3333333333333333333333333333333333333333';

    const twoWallet = computeRotationPlan({
      onchainSigner: oldSigner,
      onchainAuthority: oldSigner,
      newSigner,
    });
    expect(twoWallet.mode).toBe('two-wallet-atomic');
    expect(twoWallet.newAuthorityParam).toBe(newSigner);
    expect(twoWallet.effectiveAuthorityAfter).toBe(newSigner);

    const coldPreserved = computeRotationPlan({
      onchainSigner: oldSigner,
      onchainAuthority: coldAuth,
      newSigner,
    });
    expect(coldPreserved.mode).toBe('cold-authority-preserved');
    expect(coldPreserved.newAuthorityParam).toBe('0x0000000000000000000000000000000000000000');
    expect(coldPreserved.effectiveAuthorityAfter).toBe(coldAuth);

    const args = parseRotateArgs([
      '--instance',
      'norm-vault',
      '--generate',
      '--onchain-only',
      '--url',
      'https://vault.example.com/',
    ]);
    expect(args).toEqual({
      instance: 'norm-vault',
      generate: true,
      onchainOnly: true,
      newAuthority: '',
      vaultUrl: 'https://vault.example.com',
    });
  });
});
