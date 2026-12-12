import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env';
import app from '../src/index';
import {
  EvmRpcClient,
  computeCreate2Address,
  encodeWithdrawCall,
  evmAddressFromPrivateKey,
  signEip1559Transaction,
} from '../src/evm';
import { signWebhookPayload } from '../src/webhook';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url).href);
const CONTRACTS_DIR = fileURLToPath(new URL('../contracts', import.meta.url).href);

// Public Anvil default test keys (never used in production)
const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SIGNER_ADDR = evmAddressFromPrivateKey(SIGNER_KEY);
const RELAYER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SELF_CLAIMER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const RECIPIENT_A = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const RECIPIENT_B = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const API_KEY = 'bv_test_secret_key_0123456789';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function makeD1(db: DatabaseSync): Env['DB'] {
  function makeStmt(sql: string, params: (string | number | null)[]) {
    return {
      sql,
      params,
      bind(...next: (string | number | null)[]) {
        return makeStmt(sql, next);
      },
      async first<T>() {
        return ((db.prepare(sql).get(...params) as T | undefined) ?? null);
      },
      async all<T>() {
        const results = db.prepare(sql).all(...params) as T[];
        return { results, meta: { changes: 0, rows_written: 0, rows_read: results.length } };
      },
      async run() {
        const res = db.prepare(sql).run(...params);
        return {
          success: true as const,
          meta: { changes: Number(res.changes), rows_written: Number(res.changes), rows_read: 0 },
        };
      },
    };
  }

  return {
    prepare(sql: string) {
      return makeStmt(sql, []);
    },
    async batch(stmts: Array<{ sql: string; params: (string | number | null)[]; run: () => Promise<unknown> }>) {
      const results = [];
      db.exec('BEGIN');
      try {
        for (const s of stmts) results.push(await s.run());
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return results;
    },
  } as unknown as Env['DB'];
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function waitForRpc(url: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for anvil');
}

function hasFoundry(): boolean {
  try {
    execFileSync('anvil', ['--version'], { stdio: 'ignore' });
    execFileSync('forge', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function deployContract(rpcUrl: string, artifactPath: string, args: string[] = []): string {
  const out = execFileSync(
    'forge',
    ['create', artifactPath, '--rpc-url', rpcUrl, '--private-key', SIGNER_KEY, '--broadcast', '--json', ...(args.length ? ['--constructor-args', ...args] : [])],
    { cwd: CONTRACTS_DIR, encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as { deployedTo: string };
  return parsed.deployedTo;
}

describe('BaseVault end-to-end (Stateless Worker + SQLite D1 + Anvil, zero DO)', () => {
  const foundryAvailable = hasFoundry();
  let anvilProc: ChildProcess | null = null;
  let rpcUrl = '';
  let mockUsdc = '';
  let vaultAddress = '';
  let depositRouterAddress = '';
  let cctpMessenger = '';
  let cctpRouterAddress = '';
  let sweeperInitCodeHash = '';

  beforeAll(async () => {
    if (!foundryAvailable) return;
    if (!existsSync(join(CONTRACTS_DIR, 'out'))) {
      execFileSync('forge', ['build'], { cwd: CONTRACTS_DIR, stdio: 'ignore' });
    }
    const port = await getFreePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    anvilProc = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'], {
      stdio: 'ignore',
    });
    await waitForRpc(rpcUrl);

    mockUsdc = deployContract(rpcUrl, 'test/BaseVaultCctpRouter.t.sol:MockCctpUSDC');
    vaultAddress = deployContract(rpcUrl, 'src/BaseVault.sol:BaseVault', [mockUsdc, SIGNER_ADDR]);
    depositRouterAddress = deployContract(rpcUrl, 'src/BaseVaultDepositRouter.sol:BaseVaultDepositRouter', [
      vaultAddress,
    ]);
    cctpMessenger = deployContract(rpcUrl, 'test/BaseVaultCctpRouter.t.sol:MockTokenMessengerV2', [mockUsdc]);
    cctpRouterAddress = deployContract(rpcUrl, 'src/BaseVaultCctpRouter.sol:BaseVaultCctpRouter', [
      vaultAddress,
      depositRouterAddress,
      cctpMessenger,
    ]);
    sweeperInitCodeHash = execFileSync(
      'cast',
      ['call', depositRouterAddress, 'SWEEPER_INIT_CODE_HASH()(bytes32)', '--rpc-url', rpcUrl],
      { encoding: 'utf8' },
    ).trim();
  });

  afterAll(() => {
    if (anvilProc) anvilProc.kill('SIGTERM');
  });

  function buildEnv(db: DatabaseSync, overrides: Partial<Env> = {}): Env {
    return {
      DB: makeD1(db),
      API_KEY,
      WITHDRAW_SIGNER_KEY: SIGNER_KEY,
      RELAYER_ETH_KEY: RELAYER_KEY,
      BASE_CHAIN_ID: '31337',
      BASE_RPC_URL: rpcUrl,
      BASE_USDC_ADDRESS: mockUsdc,
      BASE_CONFIRMATION_TAG: 'latest',
      BASE_VAULT_ADDRESS: vaultAddress,
      DEPOSIT_ROUTER_ADDRESS: depositRouterAddress,
      DEPOSIT_SWEEPER_INIT_CODE_HASH: sweeperInitCodeHash,
      WITHDRAW_SIGNER_ADDRESS: SIGNER_ADDR,
      CCTP_ROUTER_ADDRESS: cctpRouterAddress,
      CCTP_TOKEN_MESSENGER_ADDRESS: cctpMessenger,
      DEPOSIT_ENABLED_RAILS: 'base-usdc',
      AUTO_SWEEP_THRESHOLD_RAW: '50000000',
      ...overrides,
    };
  }

  function authedHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
  }

  it('enforces Bearer authentication and serves public health/reserve unauthenticated', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = buildEnv(db, { BASE_VAULT_ADDRESS: '', DEPOSIT_ROUTER_ADDRESS: '' });

    const health = await app.request('http://localhost/api/v1/health', {}, env);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { enabled: boolean }).enabled).toBe(false);

    const unauth = await app.request('http://localhost/api/v1/deposits/user-1', {}, env);
    expect(unauth.status).toBe(401);

    const wrong = await app.request(
      'http://localhost/api/v1/deposits/user-1',
      { headers: { Authorization: 'Bearer wrong' } },
      env,
    );
    expect(wrong.status).toBe(401);
  });

  it('produces verifiable HMAC-SHA256 webhook signatures', async () => {
    const sig = await signWebhookPayload('whsec_test', 1700000000, '{"event":"deposit.synced"}');
    expect(sig).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
  });

  it.skipIf(!foundryAvailable)(
    'runs full on-chain lifecycle with stateless D1 lease relayer: deposit -> sync -> sweepAndWithdraw -> async lease poll -> self-claim -> reserve check',
    async () => {
      const db = new DatabaseSync(':memory:');
      migrate(db);
      const env = buildEnv(db);
      const rpc = new EvmRpcClient(rpcUrl);

      // 1. Offline CREATE2 address matches on-chain depositAddress(slot)
      const slotRes = await app.request('http://localhost/api/v1/deposits/user_alice', { headers: authedHeaders() }, env);
      expect(slotRes.status).toBe(200);
      const slotData = (await slotRes.json()) as { slot_hex: string; deposit_address: string };
      expect(slotData.deposit_address).toBe(
        computeCreate2Address(depositRouterAddress, slotData.slot_hex, sweeperInitCodeHash),
      );
      const onchainAddr = execFileSync(
        'cast',
        ['call', depositRouterAddress, 'depositAddress(bytes32)(address)', slotData.slot_hex, '--rpc-url', rpcUrl],
        { encoding: 'utf8' },
      ).trim();
      expect(slotData.deposit_address.toLowerCase()).toBe(onchainAddr.toLowerCase());

      // 2. Mint $10 USDC directly to the keyless deposit address (simulating an exchange withdrawal)
      execFileSync(
        'cast',
        ['send', mockUsdc, 'mint(address,uint256)', slotData.deposit_address, '10000000', '--rpc-url', rpcUrl, '--private-key', SIGNER_KEY],
        { stdio: 'ignore' },
      );

      // 3. Monotonic watermark sync observes $10.00 (10_000_000 raw) unswept
      const sync1 = await app.request(
        'http://localhost/api/v1/deposits/user_alice/sync',
        { method: 'POST', headers: authedHeaders() },
        env,
      );
      expect(sync1.status).toBe(200);
      const sync1Json = (await sync1.json()) as {
        total_cumulative_usdc_raw: number;
        total_unswept_usdc_raw: number;
        total_observed_delta_raw: number;
      };
      expect(sync1Json.total_cumulative_usdc_raw).toBe(10_000_000);
      expect(sync1Json.total_unswept_usdc_raw).toBe(10_000_000);
      expect(sync1Json.total_observed_delta_raw).toBe(10_000_000);

      // Re-syncing with no new deposit yields 0 delta
      const sync2 = await app.request(
        'http://localhost/api/v1/deposits/user_alice/sync',
        { method: 'POST', headers: authedHeaders() },
        env,
      );
      expect(((await sync2.json()) as { total_observed_delta_raw: number }).total_observed_delta_raw).toBe(0);

      // 4. Relay withdrawal of $6.00 while BaseVault balance is $0 -> stateless relayer atomically calls sweepAndWithdraw!
      const w1Res = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-order-001',
            rail: 'base-usdc',
            mode: 'relay',
            recipient: RECIPIENT_A,
            amount_usdc_raw: 6_000_000,
          }),
        },
        env,
      );
      expect(w1Res.status).toBe(201);
      const w1Json = (await w1Res.json()) as {
        idempotent_replay: boolean;
        withdrawal: { status: string; tx_hash: string; withdraw_id_hex: string };
      };
      expect(w1Json.idempotent_replay).toBe(false);
      expect(w1Json.withdrawal.status).toBe('confirmed');
      expect(w1Json.withdrawal.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(await rpc.getErc20Balance(mockUsdc, RECIPIENT_A)).toBe(6_000_000n);
      expect(await rpc.getErc20Balance(mockUsdc, vaultAddress)).toBe(4_000_000n);

      // Relayer status reads stored_next_nonce directly from D1 relayer_chains
      const statusRes = await app.request('http://localhost/api/v1/relayer/status', { headers: authedHeaders() }, env);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        enabled: boolean;
        balances: Array<{ chain_id: number; stored_next_nonce: string | null }>;
      };
      expect(statusJson.enabled).toBe(true);
      expect(statusJson.balances[0]?.stored_next_nonce).toBe('1');

      // 5. Async pull-driven progression: simulate another Worker holding the per-chain lease -> returns pending non-blockingly,
      //    then releasing the lease and polling POST /api/v1/relayer/tick advances & confirms cleanly!
      const farFuture = Math.floor(Date.now() / 1000) + 600;
      db.prepare('UPDATE relayer_chains SET lease_owner = ?, lease_until = ? WHERE chain_id = 31337').run(
        'other-worker',
        farFuture,
      );
      const wContended = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-order-async',
            rail: 'base-usdc',
            mode: 'relay',
            recipient: RECIPIENT_A,
            amount_usdc_raw: 500_000,
          }),
        },
        env,
      );
      expect(wContended.status).toBe(201);
      expect(((await wContended.json()) as { withdrawal: { status: string } }).withdrawal.status).toBe('pending');

      // Release lease -> caller polls /relayer/tick -> confirms
      db.prepare('UPDATE relayer_chains SET lease_owner = NULL, lease_until = 0 WHERE chain_id = 31337').run();
      const tickRes = await app.request(
        'http://localhost/api/v1/relayer/tick',
        { method: 'POST', headers: authedHeaders() },
        env,
      );
      expect(tickRes.status).toBe(200);
      const tickJson = (await tickRes.json()) as { withdrawals_processed: number; pending_withdrawals: number };
      expect(tickJson.withdrawals_processed).toBe(1);
      expect(tickJson.pending_withdrawals).toBe(0);
      expect(await rpc.getErc20Balance(mockUsdc, RECIPIENT_A)).toBe(6_500_000n);

      // 6. Idempotency: repeating the exact same `id` returns HTTP 200 and same voucher; mutating params returns 409
      const w1Replay = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-order-001',
            rail: 'base-usdc',
            mode: 'relay',
            recipient: RECIPIENT_A,
            amount_usdc_raw: 6_000_000,
          }),
        },
        env,
      );
      expect(w1Replay.status).toBe(200);
      expect(((await w1Replay.json()) as { idempotent_replay: boolean }).idempotent_replay).toBe(true);

      const w1Conflict = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-order-001',
            rail: 'base-usdc',
            mode: 'relay',
            recipient: RECIPIENT_A,
            amount_usdc_raw: 7_000_000,
          }),
        },
        env,
      );
      expect(w1Conflict.status).toBe(409);

      // 7. Self-claim escape hatch: issue $1.50 voucher, user claims directly on-chain with their own wallet
      const w2Res = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-self-002',
            rail: 'base-usdc',
            mode: 'self',
            recipient: RECIPIENT_B,
            amount_usdc_raw: 1_500_000,
          }),
        },
        env,
      );
      expect(w2Res.status).toBe(201);
      const w2Json = (await w2Res.json()) as {
        withdrawal: {
          status: string;
          voucher: { withdraw_id: string; recipient: string; amount_usdc_raw: string; signature: string };
        };
      };
      expect(w2Json.withdrawal.status).toBe('self_claim');

      const selfClaimerAddr = evmAddressFromPrivateKey(SELF_CLAIMER_KEY);
      const calldata = encodeWithdrawCall(
        w2Json.withdrawal.voucher.withdraw_id,
        w2Json.withdrawal.voucher.recipient,
        BigInt(w2Json.withdrawal.voucher.amount_usdc_raw),
        w2Json.withdrawal.voucher.signature,
      );
      const nonce = await rpc.getTransactionCount(selfClaimerAddr, 'pending');
      const fees = await rpc.getFeeParams();
      const { rawTx } = signEip1559Transaction(SELF_CLAIMER_KEY, {
        chainId: 31337n,
        nonce,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 150_000n,
        to: vaultAddress,
        data: calldata,
      });
      const selfTxHash = await rpc.sendRawTransaction(rawTx);
      let selfReceipt = await rpc.getTransactionReceipt(selfTxHash);
      for (let i = 0; i < 20 && !selfReceipt; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        selfReceipt = await rpc.getTransactionReceipt(selfTxHash);
      }
      expect(selfReceipt?.status).toBe('0x1');
      expect(await rpc.getErc20Balance(mockUsdc, RECIPIENT_B)).toBe(1_500_000n);

      // Refresh converges self_claim -> confirmed
      const refreshRes = await app.request(
        'http://localhost/api/v1/withdrawals/wd-self-002/refresh',
        { method: 'POST', headers: authedHeaders() },
        env,
      );
      expect(((await refreshRes.json()) as { withdrawal: { status: string } }).withdrawal.status).toBe('confirmed');

      // 8. Public reserve check: $10 deposited - ($6 + $0.50 + $1.50) withdrawn = $2.00 exact on-chain balance (delta = 0)
      const reserveRes = await app.request('http://localhost/api/v1/reserve', {}, env);
      expect(reserveRes.status).toBe(200);
      const reserveJson = (await reserveRes.json()) as {
        reserve: {
          total_observed_deposits_raw: number;
          total_issued_withdrawals_raw: number;
          expected_onchain_usdc_raw: number;
        };
        onchain: { vault_usdc_raw: string; total_onchain_usdc_raw: string; delta_vs_expected_raw: string };
      };
      expect(reserveJson.reserve.total_observed_deposits_raw).toBe(10_000_000);
      expect(reserveJson.reserve.total_issued_withdrawals_raw).toBe(8_000_000);
      expect(reserveJson.reserve.expected_onchain_usdc_raw).toBe(2_000_000);
      expect(reserveJson.onchain.vault_usdc_raw).toBe('2000000');
      expect(reserveJson.onchain.delta_vs_expected_raw).toBe('0');
    },
  );
});
