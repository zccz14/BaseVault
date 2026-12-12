/**
 * Permissionless BaseVault Relayer (Cloudflare SQLite Durable Object).
 *
 * Security boundary:
 *   - `RELAYER_ETH_KEY` holds ZERO contract privileges: it only pays tiny gas fees to broadcast
 *     already-signed EIP-712 withdrawal vouchers and permissionless `sweepBatch` calls. It can be
 *     hot-swapped at any time without touching any contract.
 *   - Single-instance serialized queue eliminates concurrent nonce collisions per chain.
 *   - When BaseVault cash is below a pending withdrawal, it atomically calls
 *     `BaseVaultDepositRouter.sweepAndWithdraw` (or `BaseVaultCctpRouter.sweepAndWithdrawViaCctp`)
 *     in a single transaction.
 *   - Zero idle polling: alarms are scheduled only while withdrawals or CCTP sweeps are in flight.
 */
import {
  BASE_USDC_RAIL,
  CCTP_FORWARD_HOOK_DATA,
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

type SubmitResult = {
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
};

type SweptRecord = { rail: string; slotHexes: string[] };

const MAX_SWEEP_BATCH = 20;
const RESUBMIT_TIMEOUT_SECONDS = 60;
const FAST_ALARM_MS = 4_000;
const SLOW_ALARM_MS = 15_000;
const CCTP_SWEEP_ALARM_MS = 30_000;
const CCTP_ALARM_MAX_AGE_SECONDS = 3_600;
const CCTP_SWEEP_MAX_AGE_SECONDS = 7_200;

function nonceKeyForChain(chainId: bigint): string {
  return `relayer:next_nonce:${chainId.toString()}`;
}

function sweptKey(txHash: string): string {
  return `relayer:swept:${txHash.toLowerCase()}`;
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

export class RelayerDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly rpcFactory: (url: string | string[]) => EvmRpcClient;
  private readonly fetcher: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    state: DurableObjectState,
    env: Env,
    rpcFactory: (url: string | string[]) => EvmRpcClient = (url) => new EvmRpcClient(url),
    fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.state = state;
    this.env = env;
    this.rpcFactory = rpcFactory;
    this.fetcher = (input, init) => fetcher(input, init);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/submit') {
      const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
      const id = typeof body?.id === 'string' && body.id.length > 0 ? body.id : null;
      if (!id) return Response.json({ error: 'invalid_request' }, { status: 400 });
      const result = await this.enqueue(() => this.processWithdrawal(id));
      return Response.json(result);
    }

    if (request.method === 'POST' && url.pathname === '/sweep') {
      const body = (await request.json().catch(() => null)) as { rail?: unknown } | null;
      const rail = typeof body?.rail === 'string' && body.rail.trim().length > 0 ? body.rail.trim() : undefined;
      const result = await this.enqueue(() => this.sweepUnswept(rail));
      return Response.json(result);
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      const cfg = vaultConfig(this.env);
      const key = this.env.RELAYER_ETH_KEY?.trim() ?? '';
      if (!cfg.enabled || !key) {
        return Response.json({ enabled: false, relayer_address: null, balances: [] });
      }
      const relayerAddress = evmAddressFromPrivateKey(key);
      const balances = await Promise.all(
        cfg.depositRails.map(async (r) => {
          const rpc = this.rpcFactory(r.rpcUrls);
          const [bal, nextNonce] = await Promise.all([
            rpc.getEthBalance(relayerAddress).catch(() => null),
            this.state.storage.get<string>(nonceKeyForChain(r.chainId)),
          ]);
          return {
            rail: r.rail,
            chain_id: Number(r.chainId),
            native_balance_wei: bal !== null ? bal.toString() : null,
            stored_next_nonce: nextNonce ?? null,
          };
        }),
      );
      return Response.json({ enabled: true, relayer_address: relayerAddress, balances });
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.enqueue(async () => {
      const cfg = vaultConfig(this.env);
      if (!cfg.enabled || !this.env.RELAYER_ETH_KEY?.trim()) return;

      const cutoff = nowSeconds() - CCTP_ALARM_MAX_AGE_SECONDS;
      const sweepCutoff = nowSeconds() - CCTP_SWEEP_MAX_AGE_SECONDS;
      const [withdrawRows, sweepRows] = await Promise.all([
        this.env.DB.prepare(
          `SELECT id FROM withdrawals
            WHERE mode = 'relay'
              AND status IN ('pending', 'submitted')
              AND COALESCE(cctp_forward_state, '') != 'FAILED'
              AND (cctp_forward_state IS NULL OR created_at >= ?)
            ORDER BY created_at ASC LIMIT 10`,
        )
          .bind(cutoff)
          .all<{ id: string }>(),
        this.env.DB.prepare(
          `SELECT id FROM cctp_sweeps
            WHERE status IN ('burning', 'attesting', 'minting')
              AND created_at >= ?
            ORDER BY id ASC LIMIT 10`,
        )
          .bind(sweepCutoff)
          .all<{ id: string }>(),
      ]);

      let hasPending = false;
      let hasError = false;
      let hasAttestingSweep = false;

      for (const row of sweepRows.results) {
        const res = await this.processCctpSweep(row.id);
        if (res.status === 'burning' || res.status === 'minting') hasPending = true;
        if (res.status === 'attesting') hasAttestingSweep = true;
        if (res.last_error) hasError = true;
      }

      for (const row of withdrawRows.results) {
        const res = await this.processWithdrawal(row.id);
        if (res.status !== 'confirmed') hasPending = true;
        if (res.last_error) hasError = true;
      }

      if (hasPending) {
        await this.scheduleAlarm(hasError ? SLOW_ALARM_MS : FAST_ALARM_MS);
      } else if (hasAttestingSweep) {
        await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
      }
    });
  }

  private async scheduleAlarm(delayMs: number): Promise<void> {
    const target = Date.now() + delayMs;
    const current = await this.state.storage.getAlarm();
    if (current === null || current > target) {
      await this.state.storage.setAlarm(target);
    }
  }

  private async markSweptConfirmed(txHash: string | null, extraStatements: D1PreparedStatement[] = []): Promise<void> {
    const key = txHash ? sweptKey(txHash) : null;
    const raw = key ? await this.state.storage.get<SweptRecord>(key) : undefined;
    const rail = raw?.rail ?? BASE_USDC_RAIL;
    const slotHexes = raw?.slotHexes ?? [];
    const now = nowSeconds();
    const statements: D1PreparedStatement[] = [
      ...slotHexes.map((slotHex) =>
        this.env.DB.prepare(
          'UPDATE deposit_slots SET unswept_usdc_raw = 0, updated_at = ? WHERE slot_hex = ? AND rail = ?',
        ).bind(now, slotHex, rail),
      ),
      ...extraStatements,
    ];
    if (statements.length > 0) {
      await this.env.DB.batch(statements);
    }
    if (key && raw) {
      await this.state.storage.delete(key);
    }
  }

  private async allocateNonce(rpc: EvmRpcClient, relayerAddress: string, chainId: bigint): Promise<bigint> {
    const chainNonce = await rpc.getTransactionCount(relayerAddress, 'pending');
    const storedRaw = await this.state.storage.get<string>(nonceKeyForChain(chainId));
    if (storedRaw && /^\d+$/.test(storedRaw)) {
      const stored = BigInt(storedRaw);
      if (stored > chainNonce) return stored;
    }
    return chainNonce;
  }

  private async recordNonceUsed(nonce: bigint, chainId: bigint): Promise<void> {
    await this.state.storage.put(nonceKeyForChain(chainId), (nonce + 1n).toString());
  }

  private async resetStoredNonce(chainId: bigint): Promise<void> {
    await this.state.storage.delete(nonceKeyForChain(chainId));
  }

  private async selectUnsweptForRail(
    rail: string,
    deficitRaw: bigint,
  ): Promise<{ slotHexes: string[]; totalRaw: bigint }> {
    const { results } = await this.env.DB.prepare(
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

  private async loadRow(id: string): Promise<WithdrawalRow | null> {
    return this.env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
  }

  private async updateRow(
    id: string,
    patch: {
      status: WithdrawalStatus;
      txHash: string | null;
      lastError: string | null;
      cctpDestTxHash?: string | null;
      cctpForwardState?: string | null;
    },
  ): Promise<void> {
    const now = nowSeconds();
    if (patch.cctpDestTxHash !== undefined || patch.cctpForwardState !== undefined) {
      await this.env.DB.prepare(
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
    await this.env.DB.prepare(
      'UPDATE withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?',
    )
      .bind(patch.status, patch.txHash, patch.lastError, now, id)
      .run();
  }

  private async notifyConfirmed(row: WithdrawalRow, txHash: string | null, destTxHash: string | null = null) {
    await emitWebhook(
      this.env,
      'withdrawal.confirmed',
      {
        id: row.id,
        rail: row.rail,
        recipient: row.recipient,
        amount_usdc_raw: row.amount_usdc_raw,
        tx_hash: txHash,
        cctp_dest_tx_hash: destTxHash,
      },
      this.fetcher,
    );
  }

  private async syncCctpForwarding(row: WithdrawalRow, cfg: VaultConfig, sourceTxHash: string): Promise<SubmitResult> {
    const forward = await fetchCctpForwardStatus(cfg.cctpIrisApiUrl, sourceTxHash, this.fetcher);
    if (forward.forwardState === 'CONFIRMED') {
      await this.updateRow(row.id, {
        status: 'confirmed',
        txHash: sourceTxHash,
        lastError: null,
        cctpDestTxHash: forward.forwardTxHash,
        cctpForwardState: 'CONFIRMED',
      });
      await this.notifyConfirmed(row, sourceTxHash, forward.forwardTxHash);
      return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
    }
    if (forward.forwardState === 'FAILED') {
      const msg =
        'Circle Forwarding Service failed; user can still claim permissionlessly on the destination chain via Iris attestation';
      await this.updateRow(row.id, {
        status: 'submitted',
        txHash: sourceTxHash,
        lastError: msg,
        cctpForwardState: 'FAILED',
      });
      await emitWebhook(
        this.env,
        'withdrawal.forward_failed',
        { id: row.id, rail: row.rail, tx_hash: sourceTxHash, error: msg },
        this.fetcher,
      );
      return { status: 'submitted', tx_hash: sourceTxHash, last_error: msg };
    }
    await this.updateRow(row.id, {
      status: 'submitted',
      txHash: sourceTxHash,
      lastError: null,
      cctpForwardState: 'PENDING',
    });
    if (nowSeconds() - row.created_at < CCTP_ALARM_MAX_AGE_SECONDS) {
      await this.scheduleAlarm(SLOW_ALARM_MS);
    }
    return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
  }

  private buildWithdrawalCall(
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

  async processWithdrawal(id: string): Promise<SubmitResult> {
    const row = await this.loadRow(id);
    if (!row) return { status: 'failed', tx_hash: null, last_error: 'record_not_found' };
    if (row.status === 'confirmed' || row.mode !== 'relay') {
      return { status: row.status, tx_hash: row.tx_hash, last_error: row.last_error };
    }

    const cfg = vaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !cfg.depositRouterAddress || !relayerKey) {
      return { status: row.status, tx_hash: row.tx_hash, last_error: 'relayer_not_configured' };
    }
    const cctp = isCctpRow(row);
    if (cctp && !cfg.cctpRouterAddress) {
      return { status: row.status, tx_hash: row.tx_hash, last_error: 'cctp_not_configured' };
    }

    const rpc = this.rpcFactory(cfg.rpcUrls);
    let currentTxHash = row.tx_hash;

    try {
      if (cctp && currentTxHash && row.cctp_forward_state) {
        return await this.syncCctpForwarding(row, cfg, currentTxHash);
      }

      const alreadyDone = cctp
        ? await rpc.isCctpWithdrawalRouted(cfg.cctpRouterAddress!, row.withdraw_id_hex)
        : await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
      if (alreadyDone) {
        await this.markSweptConfirmed(currentTxHash);
        if (cctp && currentTxHash) {
          await this.updateRow(id, {
            status: 'submitted',
            txHash: currentTxHash,
            lastError: null,
            cctpForwardState: 'PENDING',
          });
          return await this.syncCctpForwarding(row, cfg, currentTxHash);
        }
        await this.updateRow(id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
        await this.notifyConfirmed(row, currentTxHash);
        return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
      }

      if (row.status === 'submitted' && currentTxHash) {
        const receipt = await rpc.getTransactionReceipt(currentTxHash);
        if (receipt) {
          if (receipt.status === '0x1') {
            await this.markSweptConfirmed(currentTxHash);
            if (cctp) {
              await this.updateRow(id, {
                status: 'submitted',
                txHash: currentTxHash,
                lastError: null,
                cctpForwardState: 'PENDING',
              });
              return await this.syncCctpForwarding(row, cfg, currentTxHash);
            }
            await this.updateRow(id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
            await this.notifyConfirmed(row, currentTxHash);
            return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
          }
          await this.state.storage.delete(sweptKey(currentTxHash));
          await this.resetStoredNonce(cfg.chainId);
          currentTxHash = null;
        } else {
          const age = nowSeconds() - row.updated_at;
          if (age < RESUBMIT_TIMEOUT_SECONDS) {
            await this.scheduleAlarm(FAST_ALARM_MS);
            return { status: 'submitted', tx_hash: currentTxHash, last_error: null };
          }
          await this.resetStoredNonce(cfg.chainId);
        }
      }

      const amountRaw = BigInt(row.amount_usdc_raw);
      const vaultBalance = await rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest');
      let sweptSlotHexes: string[] = [];

      if (vaultBalance < amountRaw) {
        const deficit = amountRaw - vaultBalance;
        const baseCandidates = await this.selectUnsweptForRail(BASE_USDC_RAIL, deficit);
        sweptSlotHexes = baseCandidates.slotHexes;
        if (vaultBalance + baseCandidates.totalRaw < amountRaw) {
          for (const spoke of cfg.depositRails.filter((r) => !r.isBase)) {
            const swept = await this.sweepUnswept(spoke.rail);
            if (swept.swept_count > 0) break;
          }
          if (sweptSlotHexes.length === 0) {
            const msg = 'Vault cash temporarily insufficient; waiting for unswept or in-flight CCTP liquidity';
            await this.updateRow(id, { status: 'pending', txHash: null, lastError: msg });
            await this.scheduleAlarm(SLOW_ALARM_MS);
            return { status: 'pending', tx_hash: null, last_error: msg };
          }
        }
      }

      const { to, calldata } = this.buildWithdrawalCall(
        { ...cfg, vaultAddress: cfg.vaultAddress, depositRouterAddress: cfg.depositRouterAddress },
        row,
        sweptSlotHexes,
      );

      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, to, calldata),
        rpc.getFeeParams(),
        this.allocateNonce(rpc, relayerAddress, cfg.chainId),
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
      await this.recordNonceUsed(nonce, cfg.chainId);
      if (sweptSlotHexes.length > 0) {
        await this.state.storage.put(sweptKey(finalHash), {
          rail: BASE_USDC_RAIL,
          slotHexes: sweptSlotHexes,
        } satisfies SweptRecord);
      }

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
        if (cctp) {
          await this.updateRow(id, {
            status: 'submitted',
            txHash: finalHash,
            lastError: null,
            cctpForwardState: 'PENDING',
          });
          return await this.syncCctpForwarding(row, cfg, finalHash);
        }
        await this.updateRow(id, { status: 'confirmed', txHash: finalHash, lastError: null });
        await this.notifyConfirmed(row, finalHash);
        return { status: 'confirmed', tx_hash: finalHash, last_error: null };
      }

      await this.updateRow(id, { status: 'submitted', txHash: finalHash, lastError: null });
      await this.scheduleAlarm(FAST_ALARM_MS);
      return { status: 'submitted', tx_hash: finalHash, last_error: null };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce(cfg.chainId);
      }
      logError('relayer_process_failed', error, { id });
      await this.updateRow(id, {
        status: currentTxHash ? 'submitted' : 'pending',
        txHash: currentTxHash,
        lastError: msg.slice(0, 400),
      });
      await this.scheduleAlarm(SLOW_ALARM_MS);
      return {
        status: currentTxHash ? 'submitted' : 'pending',
        tx_hash: currentTxHash,
        last_error: msg.slice(0, 400),
      };
    }
  }

  /** Advance one spoke -> Base 0-fee CCTP Standard sweep (burning -> attesting -> minting -> confirmed). */
  async processCctpSweep(id: string): Promise<{ status: CctpSweepRow['status']; last_error: string | null }> {
    const sweep = await this.env.DB.prepare('SELECT * FROM cctp_sweeps WHERE id = ?').bind(id).first<CctpSweepRow>();
    if (!sweep) return { status: 'failed', last_error: 'sweep_not_found' };
    if (sweep.status === 'confirmed' || sweep.status === 'failed') {
      return { status: sweep.status, last_error: sweep.last_error };
    }

    const cfg = vaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
      return { status: sweep.status, last_error: 'relayer_not_configured' };
    }

    const spoke = cfg.depositRails.find((r) => r.rail === sweep.rail && !r.isBase);
    const now = nowSeconds();

    try {
      if (sweep.status === 'burning') {
        if (!spoke) {
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('spoke_rail_disabled', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'spoke_rail_disabled' };
        }
        const spokeRpc = this.rpcFactory(spoke.rpcUrls);
        const receipt = await spokeRpc.getTransactionReceipt(sweep.source_tx_hash);
        if (!receipt) {
          if (now - sweep.created_at < RESUBMIT_TIMEOUT_SECONDS * 2) {
            await this.scheduleAlarm(FAST_ALARM_MS);
            return { status: 'burning', last_error: null };
          }
          await this.resetStoredNonce(spoke.chainId);
          await this.state.storage.delete(sweptKey(sweep.source_tx_hash));
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('source_burn_timeout', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'source_burn_timeout' };
        }
        if (receipt.status !== '0x1') {
          await this.resetStoredNonce(spoke.chainId);
          await this.state.storage.delete(sweptKey(sweep.source_tx_hash));
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('source_burn_reverted', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'source_burn_reverted' };
        }
        await this.markSweptConfirmed(sweep.source_tx_hash, [
          this.env.DB.prepare(
            "UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?",
          ).bind(now, sweep.id),
        ]);
        sweep.status = 'attesting';
      }

      const baseRpc = this.rpcFactory(cfg.rpcUrls);

      if (sweep.status === 'minting' && sweep.base_tx_hash) {
        const receipt = await baseRpc.getTransactionReceipt(sweep.base_tx_hash);
        if (receipt) {
          if (receipt.status === '0x1') {
            await this.env.DB.prepare(
              "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
            )
              .bind(now, sweep.id)
              .run();
            return { status: 'confirmed', last_error: null };
          }
          await this.resetStoredNonce(cfg.chainId);
          await this.env.DB.prepare(
            "UPDATE cctp_sweeps SET status = 'attesting', base_tx_hash = NULL, last_error = ?, updated_at = ? WHERE id = ?",
          )
            .bind('base_mint_reverted', now, sweep.id)
            .run();
          sweep.status = 'attesting';
          sweep.base_tx_hash = null;
        } else if (now - sweep.updated_at < RESUBMIT_TIMEOUT_SECONDS) {
          await this.scheduleAlarm(FAST_ALARM_MS);
          return { status: 'minting', last_error: null };
        } else {
          await this.resetStoredNonce(cfg.chainId);
          sweep.status = 'attesting';
        }
      }

      const att = await fetchCctpAttestation(cfg.cctpIrisApiUrl, sweep.source_domain, sweep.source_tx_hash, this.fetcher);
      if (!att.ready) {
        if (now - sweep.created_at < CCTP_SWEEP_MAX_AGE_SECONDS) {
          await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
        }
        return { status: 'attesting', last_error: null };
      }

      const calldata = encodeReceiveMessageCall(att.messageHex, att.attestationHex);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        baseRpc.estimateGas(relayerAddress, cfg.cctpMessageTransmitterAddress, calldata),
        baseRpc.getFeeParams(),
        this.allocateNonce(baseRpc, relayerAddress, cfg.chainId),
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
      await this.recordNonceUsed(nonce, cfg.chainId);

      const instantReceipt = await baseRpc.getTransactionReceipt(finalBaseHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'confirmed', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(finalBaseHash, now, sweep.id)
          .run();
        return { status: 'confirmed', last_error: null };
      }

      await this.env.DB.prepare(
        "UPDATE cctp_sweeps SET status = 'minting', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      )
        .bind(finalBaseHash, now, sweep.id)
        .run();
      await this.scheduleAlarm(FAST_ALARM_MS);
      return { status: 'minting', last_error: null };
    } catch (error) {
      const msg = errorSummary(error);
      // RECOVERY: MessageTransmitterV2 reverts with "Nonce already used" if already minted on Base.
      if (isNonceAlreadyUsedCctpError(msg)) {
        await this.env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(now, sweep.id)
          .run();
        return { status: 'confirmed', last_error: null };
      }
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce(cfg.chainId);
      }
      logError('relayer_cctp_sweep_failed', error, { id: sweep.id, rail: sweep.rail, status: sweep.status });
      await this.env.DB.prepare('UPDATE cctp_sweeps SET last_error = ?, updated_at = ? WHERE id = ?')
        .bind(msg.slice(0, 400), now, sweep.id)
        .run();
      await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
      return { status: sweep.status, last_error: msg.slice(0, 400) };
    }
  }

  async sweepUnswept(rail?: string): Promise<{ swept_count: number; tx_hash: string | null }> {
    const cfg = vaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.depositRouterAddress || !relayerKey) {
      return { swept_count: 0, tx_hash: null };
    }

    const targetRail = rail ?? BASE_USDC_RAIL;
    const spec: ResolvedDepositRail | null = cfg.depositRails.find((r) => r.rail === targetRail) ?? null;
    if (!spec) return { swept_count: 0, tx_hash: null };

    const { slotHexes, totalRaw } = await this.selectUnsweptForRail(targetRail, 0n);
    if (slotHexes.length === 0) return { swept_count: 0, tx_hash: null };

    const rpc = this.rpcFactory(spec.rpcUrls);
    try {
      const calldata = encodeSweepBatchCall(slotHexes);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, cfg.depositRouterAddress, calldata),
        rpc.getFeeParams(),
        this.allocateNonce(rpc, relayerAddress, spec.chainId),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: spec.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 140_000n ? gasLimit : 140_000n,
        to: cfg.depositRouterAddress,
        data: calldata,
      });
      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      await this.recordNonceUsed(nonce, spec.chainId);
      await this.state.storage.put(sweptKey(finalHash), { rail: targetRail, slotHexes } satisfies SweptRecord);

      const now = nowSeconds();
      if (!spec.isBase) {
        const sweepId = uuidv7();
        await this.env.DB.prepare(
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
          await this.markSweptConfirmed(finalHash, [
            this.env.DB.prepare(
              "UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?",
            ).bind(now, sweepId),
          ]);
          await this.processCctpSweep(sweepId);
        } else {
          await this.scheduleAlarm(FAST_ALARM_MS);
        }
        return { swept_count: slotHexes.length, tx_hash: finalHash };
      }

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
      }
      return { swept_count: slotHexes.length, tx_hash: finalHash };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce(spec.chainId);
      }
      logError('relayer_sweep_failed', error, { rail: targetRail, count: slotHexes.length });
      return { swept_count: 0, tx_hash: null };
    }
  }
}
