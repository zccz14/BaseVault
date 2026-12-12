/**
 * Hot/cold treasury float cap and post-rotation voucher re-signing.
 *
 * Security model:
 *   - Hot/cold cap requires ONLY a public `COLD_TREASURY_ADDRESS` (hardware wallet or Safe) on Base;
 *     no cold private key ever touches the Worker.
 *   - When Base hot exposure (`BaseVault USDC + Base unswept deposit slots`) exceeds `HOT_FLOAT_MAX_RAW`,
 *     excess USDC is drained down to `HOT_FLOAT_TARGET_RAW` into `COLD_TREASURY_ADDRESS` via a regular
 *     `kind = 'rebalance'` withdrawal, keeping the 2-second hot-key blast radius physically capped.
 *   - Topping the hot vault back up from cold storage is a plain ERC-20 `USDC.transfer(BASE_VAULT, amount)`.
 *   - After rotating `BaseVault.signer`, `resignPendingWithdrawals` re-signs any unbroadcast vouchers
 *     with the newly active on-chain signer so in-flight user withdrawals settle without interruption.
 */
import { BASE_USDC_RAIL } from './cctp';
import { vaultConfig, type Env } from './env';
import {
  EvmRpcClient,
  evmAddressFromPrivateKey,
  keccak256Hex,
  recoverWithdrawalSigner,
  signWithdrawalVoucher,
} from './evm';
import { fail } from './http';
import { nowSeconds, uuidv7 } from './ids';
import { processWithdrawal, type RelayerDeps } from './relayer';
import type { WithdrawalRow } from './vault';
import { emitWebhook } from './webhook';

const MAX_REBALANCE_SWEEP_SLOTS = 20;

export type RebalanceReason =
  | 'not_configured'
  | 'relayer_not_configured'
  | 'in_flight'
  | 'within_cap'
  | 'no_sweepable_cash'
  | 'rebalanced';

export type RebalanceResult = {
  triggered: boolean;
  reason: RebalanceReason;
  cold_treasury_address: string | null;
  hot_exposure_raw: number | null;
  vault_usdc_raw: number | null;
  base_unswept_raw: number | null;
  cap_raw: number | null;
  target_raw: number | null;
  drain_amount_raw: number;
  withdrawal: WithdrawalRow | null;
};

export type ResignPendingResult = {
  onchain_signer: string;
  checked_count: number;
  resigned_count: number;
  resigned_ids: string[];
};

function defaultRpcFactory(url: string | string[]): EvmRpcClient {
  return new EvmRpcClient(url);
}

export async function rebalanceHotFloat(
  env: Env,
  deps: RelayerDeps = {},
): Promise<RebalanceResult> {
  const cfg = vaultConfig(env);
  if (!cfg.hotColdCapEnabled || !cfg.vaultAddress || !cfg.coldTreasuryAddress || cfg.hotFloatMaxRaw === null || cfg.hotFloatTargetRaw === null) {
    return {
      triggered: false,
      reason: 'not_configured',
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_exposure_raw: null,
      vault_usdc_raw: null,
      base_unswept_raw: null,
      cap_raw: cfg.hotFloatMaxRaw !== null ? Number(cfg.hotFloatMaxRaw) : null,
      target_raw: cfg.hotFloatTargetRaw !== null ? Number(cfg.hotFloatTargetRaw) : null,
      drain_amount_raw: 0,
      withdrawal: null,
    };
  }

  const signerKey = env.WITHDRAW_SIGNER_KEY?.trim() ?? '';
  if (!cfg.withdrawSigningEnabled || !cfg.relayEnabled || !signerKey) {
    return {
      triggered: false,
      reason: 'relayer_not_configured',
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_exposure_raw: null,
      vault_usdc_raw: null,
      base_unswept_raw: null,
      cap_raw: Number(cfg.hotFloatMaxRaw),
      target_raw: Number(cfg.hotFloatTargetRaw),
      drain_amount_raw: 0,
      withdrawal: null,
    };
  }

  // Advance any existing in-flight rebalance before opening a new one (prevents double-draining).
  const existing = await env.DB.prepare(
    `SELECT * FROM withdrawals
      WHERE kind = 'rebalance' AND status IN ('pending', 'submitted')
      ORDER BY created_at ASC LIMIT 1`,
  ).first<WithdrawalRow>();

  if (existing) {
    await processWithdrawal(env, existing.id, deps);
    const latest =
      (await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(existing.id).first<WithdrawalRow>()) ??
      existing;
    return {
      triggered: false,
      reason: 'in_flight',
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_exposure_raw: null,
      vault_usdc_raw: null,
      base_unswept_raw: null,
      cap_raw: Number(cfg.hotFloatMaxRaw),
      target_raw: Number(cfg.hotFloatTargetRaw),
      drain_amount_raw: latest.amount_usdc_raw,
      withdrawal: latest,
    };
  }

  const rpcFactory = deps.rpcFactory ?? defaultRpcFactory;
  const rpc = rpcFactory(cfg.rpcUrls);

  const [vaultUsdcRaw, baseUnsweptRow, sweepableRow] = await Promise.all([
    rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest'),
    env.DB.prepare(
      `SELECT COALESCE(SUM(unswept_usdc_raw), 0) AS total
         FROM deposit_slots
        WHERE rail = ? AND unswept_usdc_raw > 0`,
    )
      .bind(BASE_USDC_RAIL)
      .first<{ total: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(unswept_usdc_raw), 0) AS total
         FROM (
           SELECT unswept_usdc_raw
             FROM deposit_slots
            WHERE rail = ? AND unswept_usdc_raw > 0
            ORDER BY unswept_usdc_raw DESC
            LIMIT ?
         )`,
    )
      .bind(BASE_USDC_RAIL, MAX_REBALANCE_SWEEP_SLOTS)
      .first<{ total: number }>(),
  ]);

  const baseUnsweptRaw = BigInt(baseUnsweptRow?.total ?? 0);
  const sweepableBaseRaw = BigInt(sweepableRow?.total ?? 0);
  const hotExposureRaw = vaultUsdcRaw + baseUnsweptRaw;

  if (hotExposureRaw <= cfg.hotFloatMaxRaw) {
    return {
      triggered: false,
      reason: 'within_cap',
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_exposure_raw: Number(hotExposureRaw),
      vault_usdc_raw: Number(vaultUsdcRaw),
      base_unswept_raw: Number(baseUnsweptRaw),
      cap_raw: Number(cfg.hotFloatMaxRaw),
      target_raw: Number(cfg.hotFloatTargetRaw),
      drain_amount_raw: 0,
      withdrawal: null,
    };
  }

  // Cap single-tx drain to what `sweepAndWithdraw` can atomically pull from Base in one transaction.
  const desiredDrain = hotExposureRaw - cfg.hotFloatTargetRaw;
  const maxSingleTxDrain = vaultUsdcRaw + sweepableBaseRaw;
  const drainRaw = desiredDrain <= maxSingleTxDrain ? desiredDrain : maxSingleTxDrain;

  if (drainRaw <= 0n) {
    return {
      triggered: false,
      reason: 'no_sweepable_cash',
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_exposure_raw: Number(hotExposureRaw),
      vault_usdc_raw: Number(vaultUsdcRaw),
      base_unswept_raw: Number(baseUnsweptRaw),
      cap_raw: Number(cfg.hotFloatMaxRaw),
      target_raw: Number(cfg.hotFloatTargetRaw),
      drain_amount_raw: 0,
      withdrawal: null,
    };
  }

  const derived = evmAddressFromPrivateKey(signerKey);
  if (cfg.signerAddress && derived !== cfg.signerAddress) {
    fail(500, 'withdraw_signer_mismatch', 'WITHDRAW_SIGNER_KEY does not match configured WITHDRAW_SIGNER_ADDRESS');
  }

  const id = `rebalance-${uuidv7()}`;
  const withdrawIdHex = keccak256Hex(`basevault:withdraw:${id}`);
  const voucherSig = signWithdrawalVoucher(signerKey, {
    chainId: cfg.chainId,
    vaultAddress: cfg.vaultAddress,
    withdrawIdHex,
    recipient: cfg.coldTreasuryAddress,
    amountUsdcRaw: drainRaw,
  });

  const now = nowSeconds();
  const amountNum = Number(drainRaw);
  await env.DB.prepare(
    `INSERT INTO withdrawals
       (id, kind, withdraw_id_hex, rail, mode, recipient, amount_usdc_raw, voucher_sig,
        status, tx_hash, last_error,
        cctp_salt_hex, cctp_dest_domain, cctp_max_fee_raw, cctp_min_finality, cctp_hook_data,
        cctp_dest_tx_hash, cctp_forward_state, created_at, updated_at)
     VALUES (?, 'rebalance', ?, ?, 'relay', ?, ?, ?, 'pending', NULL, NULL,
             NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
  )
    .bind(id, withdrawIdHex, BASE_USDC_RAIL, cfg.coldTreasuryAddress, amountNum, voucherSig, now, now)
    .run();

  await processWithdrawal(env, id, deps);
  const latest = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();

  await emitWebhook(
    env,
    'treasury.rebalanced',
    {
      id,
      cold_treasury_address: cfg.coldTreasuryAddress,
      amount_usdc_raw: amountNum,
      hot_exposure_before_raw: Number(hotExposureRaw),
      cap_raw: Number(cfg.hotFloatMaxRaw),
      target_raw: Number(cfg.hotFloatTargetRaw),
      status: latest?.status ?? 'pending',
      tx_hash: latest?.tx_hash ?? null,
    },
    deps.fetcher,
  );

  return {
    triggered: true,
    reason: 'rebalanced',
    cold_treasury_address: cfg.coldTreasuryAddress,
    hot_exposure_raw: Number(hotExposureRaw),
    vault_usdc_raw: Number(vaultUsdcRaw),
    base_unswept_raw: Number(baseUnsweptRaw),
    cap_raw: Number(cfg.hotFloatMaxRaw),
    target_raw: Number(cfg.hotFloatTargetRaw),
    drain_amount_raw: amountNum,
    withdrawal: latest ?? null,
  };
}

/**
 * Re-sign all unbroadcast (`pending` or `self_claim`) withdrawal vouchers with the currently active
 * on-chain `BaseVault.signer()` after a hot signer key rotation.
 */
export async function resignPendingWithdrawals(
  env: Env,
  deps: RelayerDeps = {},
): Promise<ResignPendingResult> {
  const cfg = vaultConfig(env);
  if (!cfg.enabled || !cfg.vaultAddress) {
    fail(503, 'vault_not_configured', 'BaseVault contracts are not configured yet');
  }
  const signerKey = env.WITHDRAW_SIGNER_KEY?.trim() ?? '';
  if (!signerKey) {
    fail(503, 'withdraw_signer_not_configured', 'WITHDRAW_SIGNER_KEY secret is not configured');
  }

  const derivedSigner = evmAddressFromPrivateKey(signerKey);
  const rpc = (deps.rpcFactory ?? defaultRpcFactory)(cfg.rpcUrls);
  const onchainSigner = await rpc.getVaultSigner(cfg.vaultAddress);

  if (derivedSigner !== onchainSigner) {
    fail(
      409,
      'signer_not_active_onchain',
      `WITHDRAW_SIGNER_KEY (${derivedSigner}) does not match live on-chain BaseVault.signer() (${onchainSigner})`,
    );
  }

  const { results } = await env.DB.prepare(
    `SELECT * FROM withdrawals
      WHERE status IN ('pending', 'self_claim')
      ORDER BY created_at ASC`,
  ).all<WithdrawalRow>();

  const now = nowSeconds();
  const resignedIds: string[] = [];
  const updates: D1PreparedStatement[] = [];

  for (const row of results) {
    const isCctp = row.cctp_dest_domain !== null;
    if (isCctp && !cfg.cctpRouterAddress) continue;
    const vaultRecipient = isCctp ? cfg.cctpRouterAddress! : row.recipient;
    const params = {
      chainId: cfg.chainId,
      vaultAddress: cfg.vaultAddress,
      withdrawIdHex: row.withdraw_id_hex,
      recipient: vaultRecipient,
      amountUsdcRaw: BigInt(row.amount_usdc_raw),
    };

    let currentVoucherSigner: string | null = null;
    try {
      currentVoucherSigner = recoverWithdrawalSigner(row.voucher_sig, params);
    } catch {
      currentVoucherSigner = null;
    }

    if (currentVoucherSigner === derivedSigner) continue;

    const freshSig = signWithdrawalVoucher(signerKey, params);
    resignedIds.push(row.id);
    updates.push(
      env.DB.prepare(
        'UPDATE withdrawals SET voucher_sig = ?, last_error = NULL, updated_at = ? WHERE id = ?',
      ).bind(freshSig, now, row.id),
    );
  }

  if (updates.length > 0) {
    await env.DB.batch(updates);
  }

  return {
    onchain_signer: onchainSigner,
    checked_count: results.length,
    resigned_count: resignedIds.length,
    resigned_ids: resignedIds,
  };
}
