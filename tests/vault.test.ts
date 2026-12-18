import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env';
import app from '../src/index';
import { processWithdrawal } from '../src/relayer';
import { createWithdrawal, quoteCctpWithdrawal } from '../src/vault';
import {
  EvmRpcClient,
  computeCreate2Address,
  encodeRotateSignerBySigCall,
  encodeWithdrawCall,
  evmAddressFromPrivateKey,
  signEip1559Transaction,
  signRotateSigner,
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
const NEW_SIGNER_KEY = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const NEW_SIGNER_ADDR = evmAddressFromPrivateKey(NEW_SIGNER_KEY);
const COLD_TREASURY_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
const COLD_TREASURY_ADDR = evmAddressFromPrivateKey(COLD_TREASURY_KEY);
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
    vaultAddress = deployContract(rpcUrl, 'src/BaseVault.sol:BaseVault', [mockUsdc, SIGNER_ADDR, SIGNER_ADDR]);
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

  async function waitWithdrawalConfirmed(id: string, env: Env): Promise<{ status: string; tx_hash: string | null }> {
    for (let i = 0; i < 20; i += 1) {
      const res = await app.request(
        `http://localhost/api/v1/withdrawals/${encodeURIComponent(id)}/refresh`,
        { method: 'POST', headers: authedHeaders() },
        env,
      );
      const data = (await res.json()) as { withdrawal: { status: string; tx_hash: string | null } };
      if (data.withdrawal.status === 'confirmed') return data.withdrawal;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Withdrawal ${id} did not confirm in time`);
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
      const w1Confirmed =
        w1Json.withdrawal.status === 'confirmed'
          ? w1Json.withdrawal
          : await waitWithdrawalConfirmed('wd-order-001', env);
      expect(w1Confirmed.status).toBe('confirmed');
      expect(w1Confirmed.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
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
      if (tickJson.pending_withdrawals > 0) {
        await waitWithdrawalConfirmed('wd-order-async', env);
      }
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

  it.skipIf(!foundryAvailable)(
    'supports zero-downtime gasless signer rotation + resign-pending + hot/cold treasury float cap with exact reserve conservation',
    async () => {
      // Deploy a dedicated isolated BaseVault + DepositRouter on the same Anvil instance so balances start at 0.
      const isoVault = deployContract(rpcUrl, 'src/BaseVault.sol:BaseVault', [mockUsdc, SIGNER_ADDR, SIGNER_ADDR]);
      const isoRouter = deployContract(rpcUrl, 'src/BaseVaultDepositRouter.sol:BaseVaultDepositRouter', [isoVault]);
      const isoSweeperHash = execFileSync(
        'cast',
        ['call', isoRouter, 'SWEEPER_INIT_CODE_HASH()(bytes32)', '--rpc-url', rpcUrl],
        { encoding: 'utf8' },
      ).trim();

      const db = new DatabaseSync(':memory:');
      migrate(db);
      const rpc = new EvmRpcClient(rpcUrl);

      const baseOverrides: Partial<Env> = {
        BASE_VAULT_ADDRESS: isoVault,
        DEPOSIT_ROUTER_ADDRESS: isoRouter,
        DEPOSIT_SWEEPER_INIT_CODE_HASH: isoSweeperHash,
        CCTP_ROUTER_ADDRESS: '',
        COLD_TREASURY_ADDRESS: COLD_TREASURY_ADDR,
        HOT_FLOAT_MAX_RAW: '5000000', // $5.00 max hot exposure
        HOT_FLOAT_TARGET_RAW: '2000000', // $2.00 target hot float after draining
      };
      const oldEnv = buildEnv(db, baseOverrides);

      // 1. User deposits $8.00 to keyless deposit slot -> sync observes $8.00 unswept.
      const slotRes = await app.request('http://localhost/api/v1/deposits/user_whale', { headers: authedHeaders() }, oldEnv);
      const slotBefore = (await slotRes.json()) as { deposit_address: string };
      execFileSync(
        'cast',
        ['send', mockUsdc, 'mint(address,uint256)', slotBefore.deposit_address, '8000000', '--rpc-url', rpcUrl, '--private-key', SIGNER_KEY],
        { stdio: 'ignore' },
      );
      const syncRes = await app.request(
        'http://localhost/api/v1/deposits/user_whale/sync',
        { method: 'POST', headers: authedHeaders() },
        oldEnv,
      );
      expect(syncRes.status).toBe(200);

      // 2. Hot/cold rebalance: $8.00 hot exposure > $5.00 cap -> atomically sweeps & drains $6.00 to COLD_TREASURY_ADDR, leaving $2.00 hot!
      const rebalRes = await app.request(
        'http://localhost/api/v1/treasury/rebalance',
        { method: 'POST', headers: authedHeaders() },
        oldEnv,
      );
      expect(rebalRes.status).toBe(200);
      const rebalJson = (await rebalRes.json()) as {
        triggered: boolean;
        reason: string;
        drain_amount_raw: number;
        withdrawal: { id: string; kind: string; status: string } | null;
      };
      expect(rebalJson.triggered).toBe(true);
      expect(rebalJson.reason).toBe('rebalanced');
      expect(rebalJson.drain_amount_raw).toBe(6_000_000);
      expect(rebalJson.withdrawal?.kind).toBe('rebalance');
      expect(['submitted', 'confirmed']).toContain(rebalJson.withdrawal?.status);
      if (rebalJson.withdrawal && rebalJson.withdrawal.status !== 'confirmed') {
        const settled = await waitWithdrawalConfirmed(rebalJson.withdrawal.id, oldEnv);
        expect(settled.status).toBe('confirmed');
      }
      expect(await rpc.getErc20Balance(mockUsdc, COLD_TREASURY_ADDR)).toBe(6_000_000n);
      expect(await rpc.getErc20Balance(mockUsdc, isoVault)).toBe(2_000_000n);

      // Calling rebalance again is a no-op within cap.
      const rebalAgain = await app.request(
        'http://localhost/api/v1/treasury/rebalance',
        { method: 'POST', headers: authedHeaders() },
        oldEnv,
      );
      expect(((await rebalAgain.json()) as { triggered: boolean; reason: string })).toMatchObject({
        triggered: false,
        reason: 'within_cap',
      });

      // Reserve conservation stays exact (delta = 0): $8 deposited, $0 user withdrawals, $2 hot + $6 cold = $8 on-chain.
      const resv1 = await app.request('http://localhost/api/v1/reserve', {}, oldEnv);
      const resv1Json = (await resv1.json()) as {
        signer_address: string;
        authority_address: string;
        hot_cold_cap_enabled: boolean;
        reserve: { total_issued_withdrawals_raw: number; total_rebalanced_to_cold_raw: number };
        onchain: { vault_usdc_raw: string; cold_usdc_raw: string; hot_exposure_raw: string; delta_vs_expected_raw: string };
      };
      expect(resv1Json.hot_cold_cap_enabled).toBe(true);
      expect(resv1Json.signer_address).toBe(SIGNER_ADDR);
      expect(resv1Json.authority_address).toBe(SIGNER_ADDR);
      expect(resv1Json.reserve.total_issued_withdrawals_raw).toBe(0);
      expect(resv1Json.reserve.total_rebalanced_to_cold_raw).toBe(6_000_000);
      expect(resv1Json.onchain.vault_usdc_raw).toBe('2000000');
      expect(resv1Json.onchain.cold_usdc_raw).toBe('6000000');
      expect(resv1Json.onchain.hot_exposure_raw).toBe('2000000');
      expect(resv1Json.onchain.delta_vs_expected_raw).toBe('0');

      // 3. Queue a user withdrawal while relayer lease is held (signed with OLD signer key), then rotate signer gaslessly!
      const farFuture = Math.floor(Date.now() / 1000) + 600;
      db.prepare('UPDATE relayer_chains SET lease_owner = ?, lease_until = ? WHERE chain_id = 31337').run(
        'other-worker',
        farFuture,
      );
      const queuedRes = await app.request(
        'http://localhost/api/v1/withdrawals',
        {
          method: 'POST',
          headers: authedHeaders(),
          body: JSON.stringify({
            id: 'wd-during-rotation',
            rail: 'base-usdc',
            mode: 'relay',
            recipient: RECIPIENT_B,
            amount_usdc_raw: 1_000_000,
          }),
        },
        oldEnv,
      );
      expect(queuedRes.status).toBe(201);
      expect(((await queuedRes.json()) as { withdrawal: { status: string } }).withdrawal.status).toBe('pending');

      // Gasless atomic rotation via rotateSignerBySig (2-wallet mode: swaps both signer & authority to NEW_SIGNER_ADDR).
      const nonceBefore = await rpc.getVaultSignerNonce(isoVault);
      expect(nonceBefore).toBe(0n);
      const rotSig = signRotateSigner(SIGNER_KEY, {
        chainId: 31337n,
        vaultAddress: isoVault,
        newSigner: NEW_SIGNER_ADDR,
        newAuthority: NEW_SIGNER_ADDR,
        nonce: nonceBefore,
      });
      const rotCalldata = encodeRotateSignerBySigCall(NEW_SIGNER_ADDR, NEW_SIGNER_ADDR, nonceBefore, rotSig);
      const relayerAddr = evmAddressFromPrivateKey(RELAYER_KEY);
      const relayerNonce = await rpc.getTransactionCount(relayerAddr, 'pending');
      const fees = await rpc.getFeeParams();
      const { rawTx: rotRawTx } = signEip1559Transaction(RELAYER_KEY, {
        chainId: 31337n,
        nonce: relayerNonce,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 120_000n,
        to: isoVault,
        data: rotCalldata,
      });
      const rotTxHash = await rpc.sendRawTransaction(rotRawTx);
      let rotReceipt = await rpc.getTransactionReceipt(rotTxHash);
      for (let i = 0; i < 20 && !rotReceipt; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        rotReceipt = await rpc.getTransactionReceipt(rotTxHash);
      }
      expect(rotReceipt?.status).toBe('0x1');
      expect(await rpc.getVaultSigner(isoVault)).toBe(NEW_SIGNER_ADDR);
      expect(await rpc.getVaultAuthority(isoVault)).toBe(NEW_SIGNER_ADDR);

      // Release lease and verify the old-signer voucher is rejected on-chain (remains pending with error).
      db.prepare('UPDATE relayer_chains SET lease_owner = NULL, lease_until = 0 WHERE chain_id = 31337').run();
      await app.request('http://localhost/api/v1/relayer/tick', { method: 'POST', headers: authedHeaders() }, oldEnv);
      const rejectedW = await app.request(
        'http://localhost/api/v1/withdrawals/wd-during-rotation',
        { headers: authedHeaders() },
        oldEnv,
      );
      const rejectedJson = (await rejectedW.json()) as { withdrawal: { status: string; last_error: string | null } };
      expect(rejectedJson.withdrawal.status).toBe('pending');
      expect(rejectedJson.withdrawal.last_error).toBeTruthy();

      // Switch Worker secret to NEW_SIGNER_KEY -> deposit address is 100% unchanged!
      const newEnv = buildEnv(db, {
        ...baseOverrides,
        WITHDRAW_SIGNER_KEY: NEW_SIGNER_KEY,
        WITHDRAW_SIGNER_ADDRESS: NEW_SIGNER_ADDR,
      });
      const slotAfterRes = await app.request('http://localhost/api/v1/deposits/user_whale', { headers: authedHeaders() }, newEnv);
      expect(((await slotAfterRes.json()) as { deposit_address: string }).deposit_address).toBe(slotBefore.deposit_address);

      // Re-sign pending voucher with the active on-chain signer and advance relayer -> confirms cleanly!
      const resignRes = await app.request(
        'http://localhost/api/v1/withdrawals/resign-pending',
        { method: 'POST', headers: authedHeaders() },
        newEnv,
      );
      expect(resignRes.status).toBe(200);
      expect(await resignRes.json()).toMatchObject({
        onchain_signer: NEW_SIGNER_ADDR,
        resigned_count: 1,
        resigned_ids: ['wd-during-rotation'],
      });

      const tickAfter = await app.request(
        'http://localhost/api/v1/relayer/tick',
        { method: 'POST', headers: authedHeaders() },
        newEnv,
      );
      expect(tickAfter.status).toBe(200);
      const settledW = await waitWithdrawalConfirmed('wd-during-rotation', newEnv);
      expect(settledW.status).toBe('confirmed');

      // Final reserve conservation check: $8 in - $1 user out = $7 expected == $1 hot + $6 cold (delta = 0)!
      const finalResv = await app.request('http://localhost/api/v1/reserve', {}, newEnv);
      const finalJson = (await finalResv.json()) as {
        signer_address: string;
        authority_address: string;
        onchain: { vault_usdc_raw: string; cold_usdc_raw: string; delta_vs_expected_raw: string };
      };
      expect(finalJson.signer_address).toBe(NEW_SIGNER_ADDR);
      expect(finalJson.authority_address).toBe(NEW_SIGNER_ADDR);
      expect(finalJson.onchain.vault_usdc_raw).toBe('1000000');
      expect(finalJson.onchain.cold_usdc_raw).toBe('6000000');
      expect(finalJson.onchain.delta_vs_expected_raw).toBe('0');
    },
  );

  it(
    'executes 0-fee self-relayed Standard CCTP withdrawal (maxFee=0, hookData=0x) with exact destination mint via Relayer',
    { timeout: 30_000 },
    async () => {
      const db = new DatabaseSync(':memory:');
      migrate(db);

      const env = buildEnv(db, {
        DEPOSIT_ENABLED_RAILS: 'base-usdc,arb-usdc',
        ARB_RPC_URL: 'https://mock-arb-rpc.test',
      });

      // Fund vault with 25 USDC on Anvil
      execFileSync(
        'cast',
        ['send', mockUsdc, 'mint(address,uint256)', vaultAddress, '25000000', '--rpc-url', rpcUrl, '--private-key', SIGNER_KEY],
        { stdio: 'pipe' },
      );

      // 1. Default quote for enabled relayer rail (arb-usdc) returns 0-fee self-relayed exact receive (zero Iris calls).
      const quoteRes = await app.request(
        'http://localhost/api/v1/cctp/quote?rail=arb-usdc&amount_usdc_raw=10000000',
        {},
        env,
      );
      expect(quoteRes.status).toBe(200);
      expect(await quoteRes.json()).toEqual({
        rail: 'arb-usdc',
        speed: 'standard',
        delivery: 'relayer',
        destination_domain: 3,
        amount_usdc_raw: 10_000_000,
        protocol_fee_bps: 0,
        protocol_fee_usdc_raw: 0,
        forward_fee_usdc_raw: 0,
        estimated_cctp_fee_usdc_raw: 0,
        max_fee_usdc_raw: 0,
        min_finality_threshold: 2000,
        estimated_receive_usdc_raw: 10_000_000,
        min_receive_usdc_raw: 10_000_000,
        estimated_seconds: 900,
      });

      // 2. Explicit speed=fast or non-relayer rail (eth-usdc) still routes through Circle Forwarding Service.
      const mockIrisFees: typeof fetch = async () =>
        new Response(
          JSON.stringify([
            { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 50_000, med: 60_000, high: 70_000 } },
            { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 50_000, med: 60_000, high: 70_000 } },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      const fastQuote = await quoteCctpWithdrawal(
        env,
        { rail: 'arb-usdc', amount_usdc_raw: 10_000_000, speed: 'fast' },
        { fetcher: mockIrisFees },
      );
      expect(fastQuote.delivery).toBe('forwarding');
      expect(fastQuote.speed).toBe('fast');
      expect(fastQuote.protocol_fee_bps).toBe(1.3);
      expect(fastQuote.min_finality_threshold).toBe(1000);

      const ethStandardQuote = await quoteCctpWithdrawal(
        env,
        { rail: 'eth-usdc', amount_usdc_raw: 10_000_000 },
        { fetcher: mockIrisFees },
      );
      expect(ethStandardQuote.delivery).toBe('forwarding');
      expect(ethStandardQuote.speed).toBe('standard');
      expect(ethStandardQuote.protocol_fee_bps).toBe(0);
      expect(ethStandardQuote.min_finality_threshold).toBe(2000);

      // 3. Create self-relayed arb-usdc withdrawal: voucher commits maxFee=0, minFinality=2000, hookData=0x.
      const recipient = '0x1111111111111111111111111111111111111111';
      const created = await createWithdrawal(env, {
        id: 'wd-cctp-self-relayed-1',
        rail: 'arb-usdc',
        mode: 'relay',
        recipient,
        amount_usdc_raw: 10_000_000,
      });
      expect(created.idempotent_replay).toBe(false);
      expect(created.withdrawal.cctp_max_fee_raw).toBe(0);
      expect(created.withdrawal.cctp_min_finality).toBe(2000);
      expect(created.withdrawal.cctp_hook_data).toBe('0x');

      // 4. Advance step 1: Base burn via real Anvil BaseVaultCctpRouter.withdrawViaCctp + Iris pending attestation.
      let irisReady = false;
      const destTxHash = '0x' + 'ab'.repeat(32);
      const sentDestCalls: string[] = [];

      const mockIrisAttestation: typeof fetch = async (input) => {
        const url = String(input);
        expect(url).toContain('/v2/messages/6?transactionHash=');
        if (!irisReady) {
          return new Response(JSON.stringify({ messages: [{ status: 'pending_confirmations' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            messages: [
              {
                status: 'complete',
                message: '0x12345678',
                attestation: '0xdeadbeef',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const destRpcStub = {
        estimateGas: async () => 140_000n,
        getFeeParams: async () => ({ maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 5_000_000n }),
        getTransactionCount: async () => 7n,
        sendRawTransaction: async (rawTx: string) => {
          sentDestCalls.push(rawTx);
          return destTxHash;
        },
        getTransactionReceipt: async (hash: string) =>
          hash === destTxHash ? { status: '0x1', blockNumber: '0x10', transactionHash: destTxHash } : null,
      } as unknown as EvmRpcClient;

      const rpcFactory = (url: string | string[]): EvmRpcClient => {
        const urls = Array.isArray(url) ? url : [url];
        if (urls.includes('https://mock-arb-rpc.test')) return destRpcStub;
        return new EvmRpcClient(urls);
      };

      const step1 = await processWithdrawal(env, 'wd-cctp-self-relayed-1', {
        rpcFactory,
        fetcher: mockIrisAttestation,
      });
      expect(step1.status).toBe('submitted');
      expect(step1.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(sentDestCalls.length).toBe(0);

      // Verify on-chain MockTokenMessengerV2 received depositForBurn with maxFee=0, minFinality=2000, empty hookData!
      const lastMaxFee = execFileSync('cast', ['call', cctpMessenger, 'lastMaxFee()(uint256)', '--rpc-url', rpcUrl], {
        encoding: 'utf8',
      }).trim();
      const lastFinality = execFileSync(
        'cast',
        ['call', cctpMessenger, 'lastMinFinalityThreshold()(uint32)', '--rpc-url', rpcUrl],
        { encoding: 'utf8' },
      ).trim();
      expect(lastMaxFee).toBe('0');
      expect(lastFinality).toBe('2000');

      // 5. Advance step 2: Iris attestation becomes complete -> Relayer broadcasts receiveMessage on Arbitrum -> confirmed!
      irisReady = true;
      const step2 = await processWithdrawal(env, 'wd-cctp-self-relayed-1', {
        rpcFactory,
        fetcher: mockIrisAttestation,
      });
      expect(step2.status).toBe('confirmed');
      expect(step2.last_error).toBeNull();
      expect(sentDestCalls.length).toBe(1);

      const finalRow = db
        .prepare('SELECT status, cctp_dest_tx_hash, cctp_forward_state FROM withdrawals WHERE id = ?')
        .get('wd-cctp-self-relayed-1') as {
        status: string;
        cctp_dest_tx_hash: string | null;
        cctp_forward_state: string | null;
      };
      expect(finalRow).toEqual({
        status: 'confirmed',
        cctp_dest_tx_hash: destTxHash,
        cctp_forward_state: 'CONFIRMED',
      });
    },
  );
});
