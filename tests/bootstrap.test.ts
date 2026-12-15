import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  evmAddressFromKey,
  parseD1UuidFromOutput,
  parseDotEnv,
  patchCloudflareConfig,
  resolveKeys,
} from '../scripts/bootstrap.mjs';
import { computeRotationPlan, parseRotateArgs } from '../scripts/rotate-signer.mjs';

const CF_CONFIG_PATH = fileURLToPath(new URL('../cloudflare.config.ts', import.meta.url).href);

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

  it('patches all expected bindings.text vars in cloudflare.config.ts', () => {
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

    const args = parseRotateArgs(['--generate', '--onchain-only', '--url', 'https://vault.example.com/']);
    expect(args).toEqual({
      generate: true,
      onchainOnly: true,
      newAuthority: '',
      vaultUrl: 'https://vault.example.com',
    });
  });
});
