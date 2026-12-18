/**
 * Stateless permissionless BaseVault Relayer backed purely by Cloudflare D1 (zero Durable Objects, zero Cron).
 *
 * Security & concurrency model:
 *   - `RELAYER_ETH_KEY` holds ZERO contract privileges: it only pays tiny gas fees to broadcast
 *     already-signed EIP-712 withdrawal vouchers and permissionless `sweepBatch` calls. It can be
 *     hot-swapped at any time without touching any contract.
 *   - Per-chain short lease lock (`relayer_chains`) in D1's single-primary SQLite prevents
 *     concurrent nonce collisions when multiple stateless Worker invocations race on the same chain.
 *   - Fully pull-driven & asynchronous: `POST /api/v1/withdrawals` attempts one non-blocking
 *     broadcast (never sleeps for block confirmation), and downstream callers advance finality by
 *     polling `POST /api/v1/withdrawals/:id/refresh` or `POST /api/v1/relayer/tick`.
 */
import {
  BASE_CCTP_DOMAIN,
  BASE_USDC_RAIL,
  CCTP_FORWARD_HOOK_DATA,
  CCTP_SELF_RELAYED_HOOK_DATA,
  fetchCctpAttestation,
  fetchCctpForwardStatus,
} from './cctp';
import { vaultConfig, type Env, type ResolvedDepositRail, type VaultConfig } from './env';
import {
  EvmRpcClient,
  encodeReceiveMessageCall,
  encodeSweepAndWithdrawCall,
  encodeSweepAndWithdrawViaCctpCall,
  encodeSweepBatchCall,
  encodeWithdrawCall,
  encodeWithdrawViaCctpCall,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  signEip1559Transaction,
} from './evm';
import { nowSeconds, uuidv7 } from './ids';
import { errorSummary, logError } from './log';
import type { CctpSweepRow, WithdrawalRow, WithdrawalStatus } from './vault';
import { emitWebhook } from './webhook';

export type RelayerDeps = {
  rpcFactory?: (url: string | string[]) => EvmRpcClient;
  fetcher?: typeof fetch;
};

export type SubmitResult = {
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
};

export type RelayerTickResult = {
  withdrawals_processed: number;
  sweeps_processed: number;
  pending_withdrawals: number;
  pending_sweeps: number;
};

const MAX_SWEEP_BATCH = 20;
const RESUBMIT_TIMEOUT_SECONDS = 60;
const CHAIN_LEASE_SECONDS = 20;
const CCTP_WITHDRAW_MAX_AGE_SECONDS = 7_200;
const CCTP_SWEEP_MAX_AGE_SECONDS = 7_200;

function defaultRpcFactory(url: string | string[]): EvmRpcClient {
  return new EvmRpcClient(url);
}

function defaultFetcher(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function isNonceAlreadyUsedCctpError(msg: string): boolean {
  return msg.toLowerCase().includes('nonce already used');
}

function isNonceOrMempoolError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('nonce too low') ||
    lower.includes('already known') ||
    lower.includes('replacement transaction underpriced') ||
    lower.includes('nonce has already been used')
  );
}

function isCctpRow(row: WithdrawalRow): boolean {
  return (
    row.cctp_dest_domain !== null &&
    Boolean(row.cctp_salt_hex) &&
    row.cctp_max_fee_raw !== null &&
    row.cctp_min_finality !== null
  );
}

function isSelfRelayedCctpRow(row: WithdrawalRow): boolean {
  return isCctpRow(row) && (row.cctp_hook_data === CCTP_SELF_RELAYED_HOOK_DATA || row.cctp_hook_data === '');
}

async function acquireChainLease(db: D1Database, chainId: bigint): Promise<string | null> {
  const owner = uuidv7();
  const now = nowSeconds();
  const until = now + CHAIN_LEASE_SECONDS;
  const res = await db
    .prepare(
      `INSERT INTO relayer_chains (chain_id, next_nonce, lease_owner, lease_until, updated_at)
       VALUES (?, NULL, ?, ?, ?)
       ON CONFLICT(chain_id) DO UPDATE SET
         lease_owner = excluded.lease_owner,
         lease_until = excluded.lease_until,
         updated_at  = excluded.updated_at
       WHERE relayer_chains.lease_until <= excluded.updated_at`,
    )
    .bind(Number(chainId), owner, until, now)
    .run();
  return (res.meta?.changes ?? 0) === 1 ? owner : null;
}

async function releaseChainLease(db: D1Database, chainId: bigint, owner: string): Promise<void> {
  await db
    .prepare(
      `UPDATE relayer_chains
          SET lease_owner = NULL, lease_until = 0, updated_at = ?
        WHERE chain_id = ? AND lease_owner = ?`,
    )
    .bind(nowSeconds(), Number(chainId), owner)
    .run();
}

async function withChainLease<T>(
  db: D1Database,
  chainId: bigint,
  task: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const owner = await acquireChainLease(db, chainId);
  if (!owner) return { acquired: false };
  try {
    return { acquired: true, value: await task() };
  } finally {
    await releaseChainLease(db, chainId, owner);
  }
}

async function allocateNonce(
  db: D1Database,
  rpc: EvmRpcClient,
  relayerAddress: string,
  chainId: bigint,
): Promise<bigint> {
  const [chainNonce, storedRow] = await Promise.all([
    rpc.getTransactionCount(relayerAddress, 'pending'),
    db
      .prepare('SELECT next_nonce FROM relayer_chains WHERE chain_id = ?')
      .bind(Number(chainId))
      .first<{ next_nonce: string | null }>(),
  ]);
  const storedRaw = storedRow?.next_nonce ?? null;
  if (storedRaw && /^\d+$/.test(storedRaw)) {
    const stored = BigInt(storedRaw);
    if (stored > chainNonce) return stored;
  }
  return chainNonce;
}

async function recordNonceUsed(db: D1Database, nonce: bigint, chainId: bigint): Promise<void> {
  await db
    .prepare('UPDATE relayer_chains SET next_nonce = ?, updated_at = ? WHERE chain_id = ?')
    .bind((nonce + 1n).toString(), nowSeconds(), Number(chainId))
    .run();
}

async function resetStoredNonce(db: D1Database, chainId: bigint): Promise<void> {
  await db
    .prepare('UPDATE relayer_chains SET next_nonce = NULL, updated_at = ? WHERE chain_id = ?')
    .bind(nowSeconds(), Number(chainId))
    .run();
}

async function recordSweptTx(db: D1Database, txHash: string, rail: string, slotHexes: string[]): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO relayer_swept_txs (tx_hash, rail, slot_hexes_json, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(txHash.toLowerCase(), rail, JSON.stringify(slotHexes), nowSeconds())
    .run();
}

async function deleteSweptTx(db: D1Database, txHash: string | null): Promise<void> {
  if (!txHash) return;
  await db.prepare('DELETE FROM relayer_swept_txs WHERE tx_hash = ?').bind(txHash.toLowerCase()).run();
}

async function markSweptConfirmed(
  db: D1Database,
  txHash: string | null,
  extraStatements: D1PreparedStatement[] = [],
): Promise<void> {
  const key = txHash ? txHash.toLowerCase() : null;
  const row = key
    ? await db
        .prepare('SELECT rail, slot_hexes_json FROM relayer_swept_txs WHERE tx_hash = ?')
        .bind(key)
        .first<{ rail: string; slot_hexes_json: string }>()
    : null;

  const rail = row?.rail ?? BASE_USDC_RAIL;
  const slotHexes = row ? (JSON.parse(row.slot_hexes_json) as string[]) : [];
  const now = nowSeconds();
  const statements: D1PreparedStatement[] = [
    ...slotHexes.map((slotHex) =>
      db
        .prepare('UPDATE deposit_slots SET unswept_usdc_raw = 0, updated_at = ? WHERE slot_hex = ? AND rail = ?')
        .bind(now, slotHex, rail),
    ),
    ...(key && row ? [db.prepare('DELETE FROM relayer_swept_txs WHERE tx_hash = ?').bind(key)] : []),
    ...extraStatements,
  ];
  if (statements.length > 0) {
    await db.batch(statements);
  }
}

async function selectUnsweptForRail(
  db: D1Database,
  rail: string,
  deficitRaw: bigint,
): Promise<{ slotHexes: string[]; totalRaw: bigint }> {
  const { results } = await db
    .prepare(
      `SELECT slot_hex, unswept_usdc_raw
         FROM deposit_slots
        WHERE rail = ? AND unswept_usdc_raw > 0
        ORDER BY unswept_usdc_raw DESC
        LIMIT ?`,
    )
    .bind(rail, MAX_SWEEP_BATCH)
    .all<{ slot_hex: string; unswept_usdc_raw: number }>();

  if (results.length === 0) return { slotHexes: [], totalRaw: 0n };
  const chosen: string[] = [];
  let covered = 0n;
  for (const row of results) {
    chosen.push(row.slot_hex);
    covered += BigInt(row.unswept_usdc_raw);
    if (deficitRaw > 0n && covered >= deficitRaw && chosen.length >= 4) {
      break;
    }
  }
  return { slotHexes: chosen, totalRaw: covered };
}

async function loadWithdrawalRow(db: D1Database, id: string): Promise<WithdrawalRow | null> {
  return db.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
}

async function updateWithdrawalRow(
  db: D1Database,
  id: string,
  patch: {
    status: WithdrawalStatus;
    txHash: string | null;
    lastError: string | null;
    cctpDestTxHash?: string | null;
    clearCctpDestTxHash?: boolean;
    cctpForwardState?: string | null;
  },
): Promise<void> {
  const now = nowSeconds();
  if (patch.clearCctpDestTxHash) {
    await db
      .prepare(
        `UPDATE withdrawals
            SET status = ?, tx_hash = ?, last_error = ?,
                cctp_dest_tx_hash = NULL,
                cctp_forward_state = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .bind(patch.status, patch.txHash, patch.lastError, patch.cctpForwardState ?? null, now, id)
      .run();
    return;
  }
  if (patch.cctpDestTxHash !== undefined || patch.cctpForwardState !== undefined) {
    await db
      .prepare(
        `UPDATE withdrawals
            SET status = ?, tx_hash = ?, last_error = ?,
                cctp_dest_tx_hash = COALESCE(?, cctp_dest_tx_hash),
                cctp_forward_state = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .bind(
        patch.status,
        patch.txHash,
        patch.lastError,
        patch.cctpDestTxHash ?? null,
        patch.cctpForwardState ?? null,
        now,
        id,
      )
      .run();
    return;
  }
  await db
    .prepare('UPDATE withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?')
    .bind(patch.status, patch.txHash, patch.lastError, now, id)
    .run();
}

async function notifyConfirmed(
  env: Env,
  row: WithdrawalRow,
  txHash: string | null,
  destTxHash: string | null,
  fetcher: typeof fetch,
): Promise<void> {
  await emitWebhook(
    env,
    'withdrawal.confirmed',
    {
      id: row.id,
      rail: row.rail,
      recipient: row.recipient,
      amount_usdc_raw: row.amount_usdc_raw,
      tx_hash: txHash,
      cctp_dest_tx_hash: destTxHash,
    },
    fetcher,
  );
}

async function syncCctpForwarding(
  env: Env,
  row: WithdrawalRow,
  cfg: VaultConfig,
  sourceTxHash: string,
  fetcher: typeof fetch,
): Promise<SubmitResult> {
  const forward = await fetchCctpForwardStatus(cfg.cctpIrisApiUrl, sourceTxHash, fetcher);
  if (forward.forwardState === 'CONFIRMED') {
    await updateWithdrawalRow(env.DB, row.id, {
      status: 'confirmed',
      txHash: sourceTxHash,
      lastError: null,
      cctpDestTxHash: forward.forwardTxHash,
      cctpForwardState: 'CONFIRMED',
    });
    await notifyConfirmed(env, row, sourceTxHash, forward.forwardTxHash, fetcher);
    return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
  }
  if (forward.forwardState === 'FAILED') {
    const msg =
      'Circle Forwarding Service failed; user can still claim permissionlessly on the destination chain via Iris attestation';
    await updateWithdrawalRow(env.DB, row.id, {
      status: 'submitted',
      txHash: sourceTxHash,
      lastError: msg,
      cctpForwardState: 'FAILED',
    });
    await emitWebhook(
      env,
      'withdrawal.forward_failed',
      { id: row.id, rail: row.rail, tx_hash: sourceTxHash, error: msg },
      fetcher,
    );
    return { status: 'submitted', tx_hash: sourceTxHash, last_error: msg };
  }
  await updateWithdrawalRow(env.DB, row.id, {
    status: 'submitted',
    txHash: sourceTxHash,
    lastError: null,
    cctpForwardState: 'PENDING',
  });
  return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
}

/**
 * Advance a 0-fee self-relayed Standard CCTP withdrawal after the Base burn tx confirms:
 *   1. If destination receiveMessage tx is already broadcast, check receipt (confirm or retry on revert/timeout).
 *   2. Poll Circle Iris for the Standard attestation on Base (domain 6).
 *   3. Acquire the destination chain D1 lease and broadcast MessageTransmitterV2.receiveMessage(message, attestation).
 */
async function syncSelfRelayedCctpMint(
  env: Env,
  row: WithdrawalRow,
  cfg: VaultConfig,
  sourceTxHash: string,
  relayerKey: string,
  rpcFactory: (url: string | string[]) => EvmRpcClient,
  fetcher: typeof fetch,
): Promise<SubmitResult> {
  const destRail = cfg.depositRails.find((r) => !r.isBase && r.rail === row.rail);
  if (!destRail) {
    const msg = `Destination rail "${row.rail}" is not enabled for self-relaying; user can still claim permissionlessly via Iris attestation`;
    await updateWithdrawalRow(env.DB, row.id, {
      status: 'submitted',
      txHash: sourceTxHash,
      lastError: msg,
      cctpForwardState: 'PENDING',
    });
    return { status: 'submitted', tx_hash: sourceTxHash, last_error: msg };
  }

  const destRpc = rpcFactory(destRail.rpcUrls);
  let currentDestHash = row.cctp_dest_tx_hash;

  try {
    if (currentDestHash) {
      const receipt = await destRpc.getTransactionReceipt(currentDestHash);
      if (receipt) {
        if (receipt.status === '0x1') {
          await updateWithdrawalRow(env.DB, row.id, {
            status: 'confirmed',
            txHash: sourceTxHash,
            lastError: null,
            cctpDestTxHash: currentDestHash,
            cctpForwardState: 'CONFIRMED',
          });
          await notifyConfirmed(env, row, sourceTxHash, currentDestHash, fetcher);
          return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
        }
        await resetStoredNonce(env.DB, destRail.chainId);
        await updateWithdrawalRow(env.DB, row.id, {
          status: 'submitted',
          txHash: sourceTxHash,
          lastError: 'destination_mint_reverted',
          clearCctpDestTxHash: true,
          cctpForwardState: 'PENDING',
        });
        currentDestHash = null;
      } else if (nowSeconds() - row.updated_at < RESUBMIT_TIMEOUT_SECONDS) {
        return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
      } else {
        await resetStoredNonce(env.DB, destRail.chainId);
        await updateWithdrawalRow(env.DB, row.id, {
          status: 'submitted',
          txHash: sourceTxHash,
          lastError: null,
          clearCctpDestTxHash: true,
          cctpForwardState: 'PENDING',
        });
        currentDestHash = null;
      }
    }

    const att = await fetchCctpAttestation(cfg.cctpIrisApiUrl, BASE_CCTP_DOMAIN, sourceTxHash, fetcher);
    if (!att.ready) {
      await updateWithdrawalRow(env.DB, row.id, {
        status: 'submitted',
        txHash: sourceTxHash,
        lastError: null,
        cctpForwardState: 'PENDING',
      });
      return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
    }

    const leased = await withChainLease(env.DB, destRail.chainId, async (): Promise<SubmitResult> => {
      const fresh = await loadWithdrawalRow(env.DB, row.id);
      if (!fresh) return { status: 'failed', tx_hash: null, last_error: 'record_not_found' };
      if (fresh.status === 'confirmed') {
        return { status: 'confirmed', tx_hash: fresh.tx_hash, last_error: null };
      }
      if (fresh.cctp_dest_tx_hash && fresh.cctp_dest_tx_hash !== currentDestHash) {
        return { status: fresh.status, tx_hash: sourceTxHash, last_error: fresh.last_error };
      }

      const calldata = encodeReceiveMessageCall(att.messageHex, att.attestationHex);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        destRpc.estimateGas(relayerAddress, cfg.cctpMessageTransmitterAddress, calldata),
        destRpc.getFeeParams(),
        allocateNonce(env.DB, destRpc, relayerAddress, destRail.chainId),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: destRail.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 160_000n ? gasLimit : 160_000n,
        to: cfg.cctpMessageTransmitterAddress,
        data: calldata,
      });

      const sentHash = await destRpc.sendRawTransaction(rawTx);
      const finalDestHash = sentHash || txHash;
      await recordNonceUsed(env.DB, nonce, destRail.chainId);

      const instantReceipt = await destRpc.getTransactionReceipt(finalDestHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await updateWithdrawalRow(env.DB, row.id, {
          status: 'confirmed',
          txHash: sourceTxHash,
          lastError: null,
          cctpDestTxHash: finalDestHash,
          cctpForwardState: 'CONFIRMED',
        });
        await notifyConfirmed(env, fresh, sourceTxHash, finalDestHash, fetcher);
        return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
      }

      await updateWithdrawalRow(env.DB, row.id, {
        status: 'submitted',
        txHash: sourceTxHash,
        lastError: null,
        cctpDestTxHash: finalDestHash,
        cctpForwardState: 'PENDING',
      });
      return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
    });

    if (!leased.acquired) {
      return { status: 'submitted', tx_hash: sourceTxHash, last_error: row.last_error };
    }
    return leased.value;
  } catch (error) {
    const msg = errorSummary(error);
    // RECOVERY: MessageTransmitterV2 reverts with "Nonce already used" if already minted on destination.
    if (isNonceAlreadyUsedCctpError(msg)) {
      await updateWithdrawalRow(env.DB, row.id, {
        status: 'confirmed',
        txHash: sourceTxHash,
        lastError: null,
        cctpDestTxHash: currentDestHash,
        cctpForwardState: 'CONFIRMED',
      });
      await notifyConfirmed(env, row, sourceTxHash, currentDestHash, fetcher);
      return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
    }
    if (isNonceOrMempoolError(msg)) {
      await resetStoredNonce(env.DB, destRail.chainId);
    }
    logError('relayer_cctp_dest_mint_failed', error, { id: row.id, rail: row.rail, sourceTxHash });
    await updateWithdrawalRow(env.DB, row.id, {
      status: 'submitted',
      txHash: sourceTxHash,
      lastError: msg.slice(0, 400),
      cctpForwardState: 'PENDING',
    });
    return { status: 'submitted', tx_hash: sourceTxHash, last_error: msg.slice(0, 400) };
  }
}

async function syncCctpDestination(
  env: Env,
  row: WithdrawalRow,
  cfg: VaultConfig,
  sourceTxHash: string,
  relayerKey: string,
  rpcFactory: (url: string | string[]) => EvmRpcClient,
  fetcher: typeof fetch,
): Promise<SubmitResult> {
  if (isSelfRelayedCctpRow(row)) {
    return syncSelfRelayedCctpMint(env, row, cfg, sourceTxHash, relayerKey, rpcFactory, fetcher);
  }
  return syncCctpForwarding(env, row, cfg, sourceTxHash, fetcher);
}

function buildWithdrawalCall(
  cfg: VaultConfig & { vaultAddress: string; depositRouterAddress: string },
  row: WithdrawalRow,
  sweptSlotHexes: string[],
): { to: string; calldata: string } {
  const amountRaw = BigInt(row.amount_usdc_raw);

  if (isCctpRow(row)) {
    if (!cfg.cctpRouterAddress) {
      throw new Error('CCTP_ROUTER_ADDRESS is not configured');
    }
    const cctpParams = {
      saltHex: row.cctp_salt_hex!,
      destinationDomain: row.cctp_dest_domain!,
      mintRecipientBytes32: evmAddressToBytes32(row.recipient),
      amountUsdcRaw: amountRaw,
      maxFeeUsdcRaw: BigInt(row.cctp_max_fee_raw!),
      minFinalityThreshold: row.cctp_min_finality!,
      hookDataHex: row.cctp_hook_data ?? CCTP_FORWARD_HOOK_DATA,
      signatureHex: row.voucher_sig,
    };
    return {
      to: cfg.cctpRouterAddress,
      calldata:
        sweptSlotHexes.length > 0
          ? encodeSweepAndWithdrawViaCctpCall(sweptSlotHexes, cctpParams)
          : encodeWithdrawViaCctpCall(cctpParams),
    };
  }

  if (sweptSlotHexes.length > 0) {
    return {
      to: cfg.depositRouterAddress,
      calldata: encodeSweepAndWithdrawCall(
        sweptSlotHexes,
        row.withdraw_id_hex,
        row.recipient,
        amountRaw,
        row.voucher_sig,
      ),
    };
  }

  return {
    to: cfg.vaultAddress,
    calldata: encodeWithdrawCall(row.withdraw_id_hex, row.recipient, amountRaw, row.voucher_sig),
  };
}

/**
 * Advance one relayed withdrawal by one step without blocking for block confirmation:
 *   - If already confirmed on-chain or receipt mined -> marks confirmed (& syncs CCTP forwarding).
 *   - If `submitted` and still within resubmit window -> returns `submitted` immediately for next poll.
 *   - If needs broadcast -> acquires D1 per-chain lease, bundles `sweepAndWithdraw` when Base cash is low,
 *     signs & broadcasts once, and checks instant receipt (zero sleep).
 */
export async function processWithdrawal(
  env: Env,
  id: string,
  deps: RelayerDeps = {},
): Promise<SubmitResult> {
  const rpcFactory = deps.rpcFactory ?? defaultRpcFactory;
  const fetcher = deps.fetcher ?? defaultFetcher;

  const row = await loadWithdrawalRow(env.DB, id);
  if (!row) return { status: 'failed', tx_hash: null, last_error: 'record_not_found' };
  if (row.status === 'confirmed' || row.mode !== 'relay') {
    return { status: row.status, tx_hash: row.tx_hash, last_error: row.last_error };
  }

  const cfg = vaultConfig(env);
  const relayerKey = env.RELAYER_ETH_KEY?.trim() ?? '';
  if (!cfg.enabled || !cfg.vaultAddress || !cfg.depositRouterAddress || !relayerKey) {
    return { status: row.status, tx_hash: row.tx_hash, last_error: 'relayer_not_configured' };
  }
  const cctp = isCctpRow(row);
  if (cctp && !cfg.cctpRouterAddress) {
    return { status: row.status, tx_hash: row.tx_hash, last_error: 'cctp_not_configured' };
  }

  const rpc = rpcFactory(cfg.rpcUrls);
  let currentTxHash = row.tx_hash;

  try {
    if (cctp && currentTxHash && row.cctp_forward_state) {
      return await syncCctpDestination(env, row, cfg, currentTxHash, relayerKey, rpcFactory, fetcher);
    }

    const alreadyDone = cctp
      ? await rpc.isCctpWithdrawalRouted(cfg.cctpRouterAddress!, row.withdraw_id_hex)
      : await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
    if (alreadyDone) {
      await markSweptConfirmed(env.DB, currentTxHash);
      if (cctp && currentTxHash) {
        await updateWithdrawalRow(env.DB, id, {
          status: 'submitted',
          txHash: currentTxHash,
          lastError: null,
          cctpForwardState: 'PENDING',
        });
        return await syncCctpDestination(env, row, cfg, currentTxHash, relayerKey, rpcFactory, fetcher);
      }
      await updateWithdrawalRow(env.DB, id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
      await notifyConfirmed(env, row, currentTxHash, null, fetcher);
      return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
    }

    if (row.status === 'submitted' && currentTxHash) {
      const receipt = await rpc.getTransactionReceipt(currentTxHash);
      if (receipt) {
        if (receipt.status === '0x1') {
          await markSweptConfirmed(env.DB, currentTxHash);
          if (cctp) {
            await updateWithdrawalRow(env.DB, id, {
              status: 'submitted',
              txHash: currentTxHash,
              lastError: null,
              cctpForwardState: 'PENDING',
            });
            return await syncCctpDestination(env, row, cfg, currentTxHash, relayerKey, rpcFactory, fetcher);
          }
          await updateWithdrawalRow(env.DB, id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
          await notifyConfirmed(env, row, currentTxHash, null, fetcher);
          return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
        }
        await deleteSweptTx(env.DB, currentTxHash);
        await resetStoredNonce(env.DB, cfg.chainId);
        currentTxHash = null;
      } else {
        const age = nowSeconds() - row.updated_at;
        if (age < RESUBMIT_TIMEOUT_SECONDS) {
          return { status: 'submitted', tx_hash: currentTxHash, last_error: null };
        }
        await resetStoredNonce(env.DB, cfg.chainId);
      }
    }

    const leased = await withChainLease(env.DB, cfg.chainId, async (): Promise<SubmitResult> => {
      // Re-read inside the lease so concurrent callers never double-broadcast the same withdrawal.
      const fresh = await loadWithdrawalRow(env.DB, id);
      if (!fresh) return { status: 'failed', tx_hash: null, last_error: 'record_not_found' };
      if (fresh.status === 'confirmed') {
        return { status: fresh.status, tx_hash: fresh.tx_hash, last_error: fresh.last_error };
      }
      if (fresh.status === 'submitted' && fresh.tx_hash && fresh.tx_hash !== row.tx_hash) {
        return { status: fresh.status, tx_hash: fresh.tx_hash, last_error: fresh.last_error };
      }

      const amountRaw = BigInt(fresh.amount_usdc_raw);
      const vaultBalance = await rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress!, 'latest');
      let sweptSlotHexes: string[] = [];

      if (vaultBalance < amountRaw) {
        const deficit = amountRaw - vaultBalance;
        const baseCandidates = await selectUnsweptForRail(env.DB, BASE_USDC_RAIL, deficit);
        sweptSlotHexes = baseCandidates.slotHexes;
        if (vaultBalance + baseCandidates.totalRaw < amountRaw) {
          for (const spoke of cfg.depositRails.filter((r) => !r.isBase)) {
            const swept = await sweepUnswept(env, spoke.rail, deps);
            if (swept.swept_count > 0) break;
          }
          if (sweptSlotHexes.length === 0) {
            const msg = 'Vault cash temporarily insufficient; waiting for unswept or in-flight CCTP liquidity';
            await updateWithdrawalRow(env.DB, id, { status: 'pending', txHash: null, lastError: msg });
            return { status: 'pending', tx_hash: null, last_error: msg };
          }
        }
      }

      const { to, calldata } = buildWithdrawalCall(
        { ...cfg, vaultAddress: cfg.vaultAddress!, depositRouterAddress: cfg.depositRouterAddress! },
        fresh,
        sweptSlotHexes,
      );

      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, to, calldata),
        rpc.getFeeParams(),
        allocateNonce(env.DB, rpc, relayerAddress, cfg.chainId),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: cfg.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 120_000n ? gasLimit : 120_000n,
        to,
        data: calldata,
      });

      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      currentTxHash = finalHash;
      await recordNonceUsed(env.DB, nonce, cfg.chainId);
      if (sweptSlotHexes.length > 0) {
        await recordSweptTx(env.DB, finalHash, BASE_USDC_RAIL, sweptSlotHexes);
      }

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await markSweptConfirmed(env.DB, finalHash);
        if (cctp) {
          await updateWithdrawalRow(env.DB, id, {
            status: 'submitted',
            txHash: finalHash,
            lastError: null,
            cctpForwardState: 'PENDING',
          });
          return await syncCctpDestination(env, fresh, cfg, finalHash, relayerKey, rpcFactory, fetcher);
        }
        await updateWithdrawalRow(env.DB, id, { status: 'confirmed', txHash: finalHash, lastError: null });
        await notifyConfirmed(env, fresh, finalHash, null, fetcher);
        return { status: 'confirmed', tx_hash: finalHash, last_error: null };
      }

      await updateWithdrawalRow(env.DB, id, { status: 'submitted', txHash: finalHash, lastError: null });
      return { status: 'submitted', tx_hash: finalHash, last_error: null };
    });

    if (!leased.acquired) {
      // Another Worker invocation holds the per-chain broadcast lease; return current state so caller polls again.
      return { status: row.status, tx_hash: currentTxHash, last_error: row.last_error };
    }
    return leased.value;
  } catch (error) {
    const msg = errorSummary(error);
    if (isNonceOrMempoolError(msg)) {
      await resetStoredNonce(env.DB, cfg.chainId);
    }
    logError('relayer_process_failed', error, { id });
    await updateWithdrawalRow(env.DB, id, {
      status: currentTxHash ? 'submitted' : 'pending',
      txHash: currentTxHash,
      lastError: msg.slice(0, 400),
    });
    return {
      status: currentTxHash ? 'submitted' : 'pending',
      tx_hash: currentTxHash,
      last_error: msg.slice(0, 400),
    };
  }
}

/** Advance one spoke -> Base 0-fee CCTP Standard sweep (burning -> attesting -> minting -> confirmed). */
export async function processCctpSweep(
  env: Env,
  id: string,
  deps: RelayerDeps = {},
): Promise<{ status: CctpSweepRow['status']; last_error: string | null }> {
  const rpcFactory = deps.rpcFactory ?? defaultRpcFactory;
  const fetcher = deps.fetcher ?? defaultFetcher;

  const sweep = await env.DB.prepare('SELECT * FROM cctp_sweeps WHERE id = ?').bind(id).first<CctpSweepRow>();
  if (!sweep) return { status: 'failed', last_error: 'sweep_not_found' };
  if (sweep.status === 'confirmed' || sweep.status === 'failed') {
    return { status: sweep.status, last_error: sweep.last_error };
  }

  const cfg = vaultConfig(env);
  const relayerKey = env.RELAYER_ETH_KEY?.trim() ?? '';
  if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
    return { status: sweep.status, last_error: 'relayer_not_configured' };
  }

  const spoke = cfg.depositRails.find((r) => r.rail === sweep.rail && !r.isBase);
  const now = nowSeconds();

  try {
    if (sweep.status === 'burning') {
      if (!spoke) {
        await env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
          .bind('spoke_rail_disabled', now, sweep.id)
          .run();
        return { status: 'failed', last_error: 'spoke_rail_disabled' };
      }
      const spokeRpc = rpcFactory(spoke.rpcUrls);
      const receipt = await spokeRpc.getTransactionReceipt(sweep.source_tx_hash);
      if (!receipt) {
        if (now - sweep.created_at < RESUBMIT_TIMEOUT_SECONDS * 2) {
          return { status: 'burning', last_error: null };
        }
        await resetStoredNonce(env.DB, spoke.chainId);
        await deleteSweptTx(env.DB, sweep.source_tx_hash);
        await env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
          .bind('source_burn_timeout', now, sweep.id)
          .run();
        return { status: 'failed', last_error: 'source_burn_timeout' };
      }
      if (receipt.status !== '0x1') {
        await resetStoredNonce(env.DB, spoke.chainId);
        await deleteSweptTx(env.DB, sweep.source_tx_hash);
        await env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
          .bind('source_burn_reverted', now, sweep.id)
          .run();
        return { status: 'failed', last_error: 'source_burn_reverted' };
      }
      await markSweptConfirmed(env.DB, sweep.source_tx_hash, [
        env.DB.prepare("UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?").bind(
          now,
          sweep.id,
        ),
      ]);
      sweep.status = 'attesting';
    }

    const baseRpc = rpcFactory(cfg.rpcUrls);

    if (sweep.status === 'minting' && sweep.base_tx_hash) {
      const receipt = await baseRpc.getTransactionReceipt(sweep.base_tx_hash);
      if (receipt) {
        if (receipt.status === '0x1') {
          await env.DB.prepare(
            "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
          )
            .bind(now, sweep.id)
            .run();
          return { status: 'confirmed', last_error: null };
        }
        await resetStoredNonce(env.DB, cfg.chainId);
        await env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'attesting', base_tx_hash = NULL, last_error = ?, updated_at = ? WHERE id = ?",
        )
          .bind('base_mint_reverted', now, sweep.id)
          .run();
        sweep.status = 'attesting';
        sweep.base_tx_hash = null;
      } else if (now - sweep.updated_at < RESUBMIT_TIMEOUT_SECONDS) {
        return { status: 'minting', last_error: null };
      } else {
        await resetStoredNonce(env.DB, cfg.chainId);
        sweep.status = 'attesting';
      }
    }

    const att = await fetchCctpAttestation(cfg.cctpIrisApiUrl, sweep.source_domain, sweep.source_tx_hash, fetcher);
    if (!att.ready) {
      return { status: 'attesting', last_error: null };
    }

    const leased = await withChainLease(env.DB, cfg.chainId, async () => {
      const calldata = encodeReceiveMessageCall(att.messageHex, att.attestationHex);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        baseRpc.estimateGas(relayerAddress, cfg.cctpMessageTransmitterAddress, calldata),
        baseRpc.getFeeParams(),
        allocateNonce(env.DB, baseRpc, relayerAddress, cfg.chainId),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: cfg.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 160_000n ? gasLimit : 160_000n,
        to: cfg.cctpMessageTransmitterAddress,
        data: calldata,
      });
      const sentHash = await baseRpc.sendRawTransaction(rawTx);
      const finalBaseHash = sentHash || txHash;
      await recordNonceUsed(env.DB, nonce, cfg.chainId);

      const instantReceipt = await baseRpc.getTransactionReceipt(finalBaseHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'confirmed', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(finalBaseHash, now, sweep.id)
          .run();
        return { status: 'confirmed' as const, last_error: null };
      }

      await env.DB.prepare(
        "UPDATE cctp_sweeps SET status = 'minting', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      )
        .bind(finalBaseHash, now, sweep.id)
        .run();
      return { status: 'minting' as const, last_error: null };
    });

    if (!leased.acquired) {
      return { status: sweep.status, last_error: null };
    }
    return leased.value;
  } catch (error) {
    const msg = errorSummary(error);
    // RECOVERY: MessageTransmitterV2 reverts with "Nonce already used" if already minted on Base.
    if (isNonceAlreadyUsedCctpError(msg)) {
      await env.DB.prepare(
        "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
      )
        .bind(now, sweep.id)
        .run();
      return { status: 'confirmed', last_error: null };
    }
    if (isNonceOrMempoolError(msg)) {
      await resetStoredNonce(env.DB, cfg.chainId);
    }
    logError('relayer_cctp_sweep_failed', error, { id: sweep.id, rail: sweep.rail, status: sweep.status });
    await env.DB.prepare('UPDATE cctp_sweeps SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind(msg.slice(0, 400), now, sweep.id)
      .run();
    return { status: sweep.status, last_error: msg.slice(0, 400) };
  }
}

export async function sweepUnswept(
  env: Env,
  rail?: string,
  deps: RelayerDeps = {},
): Promise<{ swept_count: number; tx_hash: string | null }> {
  const rpcFactory = deps.rpcFactory ?? defaultRpcFactory;
  const cfg = vaultConfig(env);
  const relayerKey = env.RELAYER_ETH_KEY?.trim() ?? '';
  if (!cfg.enabled || !cfg.depositRouterAddress || !relayerKey) {
    return { swept_count: 0, tx_hash: null };
  }

  const targetRail = rail ?? BASE_USDC_RAIL;
  const spec: ResolvedDepositRail | null = cfg.depositRails.find((r) => r.rail === targetRail) ?? null;
  if (!spec) return { swept_count: 0, tx_hash: null };

  const leased = await withChainLease(env.DB, spec.chainId, async () => {
    const { slotHexes, totalRaw } = await selectUnsweptForRail(env.DB, targetRail, 0n);
    if (slotHexes.length === 0) return { swept_count: 0, tx_hash: null };

    const rpc = rpcFactory(spec.rpcUrls);
    try {
      const calldata = encodeSweepBatchCall(slotHexes);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, cfg.depositRouterAddress!, calldata),
        rpc.getFeeParams(),
        allocateNonce(env.DB, rpc, relayerAddress, spec.chainId),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: spec.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 140_000n ? gasLimit : 140_000n,
        to: cfg.depositRouterAddress!,
        data: calldata,
      });
      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      await recordNonceUsed(env.DB, nonce, spec.chainId);
      await recordSweptTx(env.DB, finalHash, targetRail, slotHexes);

      const now = nowSeconds();
      if (!spec.isBase) {
        const sweepId = uuidv7();
        await env.DB.prepare(
          `INSERT INTO cctp_sweeps
             (id, rail, source_domain, source_chain_id, amount_usdc_raw, source_tx_hash, base_tx_hash,
              status, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'burning', NULL, ?, ?)`,
        )
          .bind(
            sweepId,
            targetRail,
            spec.cctpDomain,
            Number(spec.chainId),
            Number(totalRaw),
            finalHash,
            now,
            now,
          )
          .run();

        const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
        if (instantReceipt && instantReceipt.status === '0x1') {
          await markSweptConfirmed(env.DB, finalHash, [
            env.DB.prepare("UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?").bind(
              now,
              sweepId,
            ),
          ]);
        }
        return { swept_count: slotHexes.length, tx_hash: finalHash };
      }

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await markSweptConfirmed(env.DB, finalHash);
      }
      return { swept_count: slotHexes.length, tx_hash: finalHash };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await resetStoredNonce(env.DB, spec.chainId);
      }
      logError('relayer_sweep_failed', error, { rail: targetRail, count: slotHexes.length });
      return { swept_count: 0, tx_hash: null };
    }
  });

  if (!leased.acquired) {
    return { swept_count: 0, tx_hash: null };
  }
  return leased.value;
}

/**
 * Batch-advance in-flight CCTP sweeps and relayed withdrawals on demand.
 * Replaces background Durable Object alarms and Cron triggers: callers (UI polling, business backend,
 * or optional external scheduler) invoke `POST /api/v1/relayer/tick` whenever work is in flight.
 */
export async function tickRelayer(env: Env, deps: RelayerDeps = {}): Promise<RelayerTickResult> {
  const cfg = vaultConfig(env);
  if (!cfg.enabled || !env.RELAYER_ETH_KEY?.trim()) {
    return { withdrawals_processed: 0, sweeps_processed: 0, pending_withdrawals: 0, pending_sweeps: 0 };
  }

  const cutoff = nowSeconds() - CCTP_WITHDRAW_MAX_AGE_SECONDS;
  const sweepCutoff = nowSeconds() - CCTP_SWEEP_MAX_AGE_SECONDS;
  const [sweepRows, withdrawRows] = await Promise.all([
    env.DB.prepare(
      `SELECT id FROM cctp_sweeps
        WHERE status IN ('burning', 'attesting', 'minting')
          AND created_at >= ?
        ORDER BY id ASC LIMIT 10`,
    )
      .bind(sweepCutoff)
      .all<{ id: string }>(),
    env.DB.prepare(
      `SELECT id FROM withdrawals
        WHERE mode = 'relay'
          AND status IN ('pending', 'submitted')
          AND COALESCE(cctp_forward_state, '') != 'FAILED'
          AND (cctp_forward_state IS NULL OR created_at >= ?)
        ORDER BY created_at ASC LIMIT 10`,
    )
      .bind(cutoff)
      .all<{ id: string }>(),
  ]);

  let pendingSweeps = 0;
  for (const row of sweepRows.results) {
    const res = await processCctpSweep(env, row.id, deps);
    if (res.status !== 'confirmed' && res.status !== 'failed') pendingSweeps += 1;
  }

  let pendingWithdrawals = 0;
  for (const row of withdrawRows.results) {
    const res = await processWithdrawal(env, row.id, deps);
    if (res.status !== 'confirmed' && res.status !== 'failed') pendingWithdrawals += 1;
  }

  return {
    withdrawals_processed: withdrawRows.results.length,
    sweeps_processed: sweepRows.results.length,
    pending_withdrawals: pendingWithdrawals,
    pending_sweeps: pendingSweeps,
  };
}

export async function getRelayerStatus(env: Env, deps: RelayerDeps = {}): Promise<Record<string, unknown>> {
  const rpcFactory = deps.rpcFactory ?? defaultRpcFactory;
  const cfg = vaultConfig(env);
  const key = env.RELAYER_ETH_KEY?.trim() ?? '';
  if (!cfg.enabled || !key) {
    return { enabled: false, relayer_address: null, balances: [] };
  }
  const relayerAddress = evmAddressFromPrivateKey(key);
  const balances = await Promise.all(
    cfg.depositRails.map(async (r) => {
      const rpc = rpcFactory(r.rpcUrls);
      const [bal, chainRow] = await Promise.all([
        rpc.getEthBalance(relayerAddress).catch(() => null),
        env.DB.prepare('SELECT next_nonce FROM relayer_chains WHERE chain_id = ?')
          .bind(Number(r.chainId))
          .first<{ next_nonce: string | null }>(),
      ]);
      return {
        rail: r.rail,
        chain_id: Number(r.chainId),
        native_balance_wei: bal !== null ? bal.toString() : null,
        stored_next_nonce: chainRow?.next_nonce ?? null,
      };
    }),
  );
  return { enabled: true, relayer_address: relayerAddress, balances };
}
