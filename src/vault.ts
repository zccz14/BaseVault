/**
 * BaseVault core on-chain settlement primitives (3 primitives, zero business ledger):
 *   1. Deposit address derivation: offline CREATE2 slot -> unified EVM 0x address.
 *   2. Monotonic deposit watermark sync: parallel eth_call across enabled EVM chains.
 *   3. Idempotent withdrawal execution: keyed by caller `id`, permanent EIP-712 voucher,
 *      stateless D1-backed relayer broadcast (with atomic sweepAndWithdraw) or self-claim escape hatch.
 */
import {
  BASE_USDC_RAIL,
  CCTP_FAST_FINALITY_THRESHOLD,
  CCTP_FORWARD_HOOK_DATA,
  CCTP_SELF_RELAYED_HOOK_DATA,
  CCTP_STANDARD_FINALITY_THRESHOLD,
  DEFAULT_CCTP_SPEED,
  MIN_CCTP_RECEIVE_USDC_RAW,
  fetchCctpFeeQuote,
  findWithdrawalRail,
  type CctpDelivery,
  type CctpSpeed,
  type WithdrawalRailSpec,
} from './cctp';
import { vaultConfig, type Env, type VaultConfig } from './env';
import {
  EvmRpcClient,
  computeCctpWithdrawId,
  computeCreate2Address,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  keccak256Hex,
  normalizeEvmAddress,
  signWithdrawalVoucher,
  slotIdToBytes32,
} from './evm';
import { fail } from './http';
import { nowSeconds } from './ids';
import { getRelayerStatus, processWithdrawal, sweepUnswept, tickRelayer } from './relayer';
import { logError } from './log';

export { BASE_USDC_RAIL };

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_SAFE_USDC_RAW = BigInt(Number.MAX_SAFE_INTEGER);

export type WithdrawalKind = 'user' | 'rebalance';
export type WithdrawalMode = 'relay' | 'self';
export type WithdrawalStatus = 'pending' | 'submitted' | 'confirmed' | 'self_claim' | 'failed';

export type DepositSlotRow = {
  slot_id: string;
  rail: string;
  slot_hex: string;
  deposit_address: string;
  observed_cumulative_raw: number;
  unswept_usdc_raw: number;
  updated_at: number;
};

export type WithdrawalRow = {
  id: string;
  kind: WithdrawalKind;
  withdraw_id_hex: string;
  rail: string;
  mode: WithdrawalMode;
  recipient: string;
  amount_usdc_raw: number;
  voucher_sig: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  cctp_salt_hex: string | null;
  cctp_dest_domain: number | null;
  cctp_max_fee_raw: number | null;
  cctp_min_finality: number | null;
  cctp_hook_data: string | null;
  cctp_dest_tx_hash: string | null;
  cctp_forward_state: string | null;
  created_at: number;
  updated_at: number;
};

export type CctpSweepRow = {
  id: string;
  rail: string;
  source_domain: number;
  source_chain_id: number;
  amount_usdc_raw: number;
  source_tx_hash: string;
  base_tx_hash: string | null;
  status: 'burning' | 'attesting' | 'minting' | 'confirmed' | 'failed';
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type DepositRailState = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_base: boolean;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  previous_observed_raw: number;
  observed_delta_raw: number;
  should_trigger_sweep: boolean;
  error: string | null;
};

export type DepositSlotSyncResult = {
  slot_id: string;
  slot_hex: string;
  deposit_address: string;
  total_cumulative_usdc_raw: number;
  total_swept_usdc_raw: number;
  total_unswept_usdc_raw: number;
  total_observed_delta_raw: number;
  rails: DepositRailState[];
  sweep_rails: string[];
};

export type CctpWithdrawalQuote = {
  rail: string;
  speed: CctpSpeed;
  delivery: CctpDelivery;
  destination_domain: number;
  amount_usdc_raw: number;
  protocol_fee_bps: number;
  protocol_fee_usdc_raw: number;
  forward_fee_usdc_raw: number;
  estimated_cctp_fee_usdc_raw: number;
  max_fee_usdc_raw: number;
  min_finality_threshold: number;
  estimated_receive_usdc_raw: number;
  min_receive_usdc_raw: number;
  estimated_seconds: number;
};

export type ReserveSnapshot = {
  total_observed_deposits_raw: number;
  total_issued_withdrawals_raw: number;
  total_rebalanced_to_cold_raw: number;
  expected_onchain_usdc_raw: number;
  total_unswept_usdc_raw: number;
  base_unswept_usdc_raw: number;
  in_flight_cctp_usdc_raw: number;
  tracked_slot_rails: number;
  withdrawal_counts: {
    pending: number;
    submitted: number;
    confirmed: number;
    self_claim: number;
    failed: number;
  };
};

function requireVaultEnabled(env: Env): VaultConfig & { vaultAddress: string; depositRouterAddress: string } {
  const cfg = vaultConfig(env);
  if (!cfg.enabled || !cfg.vaultAddress || !cfg.depositRouterAddress) {
    fail(
      503,
      'vault_not_configured',
      'BaseVault contracts are not configured yet (set BASE_VAULT_ADDRESS and DEPOSIT_ROUTER_ADDRESS)',
    );
  }
  return { ...cfg, vaultAddress: cfg.vaultAddress, depositRouterAddress: cfg.depositRouterAddress };
}

function requireWithdrawSigner(env: Env): {
  cfg: VaultConfig & { vaultAddress: string; depositRouterAddress: string };
  signerKey: string;
  signerAddress: string;
} {
  const cfg = requireVaultEnabled(env);
  const signerKey = env.WITHDRAW_SIGNER_KEY?.trim() ?? '';
  if (!signerKey) {
    fail(503, 'withdraw_signer_not_configured', 'WITHDRAW_SIGNER_KEY secret is not configured');
  }
  const derived = evmAddressFromPrivateKey(signerKey);
  if (cfg.signerAddress && derived !== cfg.signerAddress) {
    fail(500, 'withdraw_signer_mismatch', 'WITHDRAW_SIGNER_KEY does not match configured WITHDRAW_SIGNER_ADDRESS');
  }
  return { cfg, signerKey, signerAddress: derived };
}

export function deriveDepositSlot(env: Env, slotId: string): {
  slot_id: string;
  slot_hex: string;
  deposit_address: string;
} {
  const cfg = requireVaultEnabled(env);
  let slotHex: string;
  try {
    slotHex = slotIdToBytes32(slotId);
  } catch (error) {
    fail(400, 'invalid_slot_id', error instanceof Error ? error.message : 'Invalid slot_id');
  }
  const depositAddress = computeCreate2Address(
    cfg.depositRouterAddress,
    slotHex,
    cfg.depositSweeperInitCodeHash,
  );
  return { slot_id: slotId.trim(), slot_hex: slotHex, deposit_address: depositAddress };
}

export function parseRecipientAddress(raw: unknown): string {
  if (typeof raw !== 'string') {
    fail(400, 'invalid_recipient', 'recipient must be a 0x-prefixed 42-character EVM address');
  }
  const normalized = normalizeEvmAddress(raw);
  if (!normalized) {
    fail(400, 'invalid_recipient', 'recipient is invalid or fails EIP-55 checksum verification');
  }
  if (normalized === ZERO_EVM_ADDRESS) {
    fail(400, 'invalid_recipient', 'recipient cannot be the zero address');
  }
  return normalized;
}

export function parseUsdcRawAmount(raw: unknown, minRaw = 1): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < minRaw) {
    fail(400, 'invalid_amount', `amount_usdc_raw must be a safe integer >= ${minRaw} (6-decimal USDC raw units)`);
  }
  return value;
}

function parseWithdrawalId(raw: unknown): string {
  if (typeof raw !== 'string') {
    fail(400, 'invalid_withdrawal_id', 'id must be a non-empty string (caller idempotency key)');
  }
  const id = raw.trim();
  if (id.length < 1 || id.length > 128 || /\s/.test(id)) {
    fail(400, 'invalid_withdrawal_id', 'id must be 1–128 non-whitespace characters');
  }
  return id;
}

function parseWithdrawalMode(raw: unknown): WithdrawalMode {
  if (raw === 'self') return 'self';
  if (raw === undefined || raw === 'relay') return 'relay';
  fail(400, 'invalid_mode', 'mode must be "relay" or "self"');
}

function parseCctpSpeed(raw: unknown): CctpSpeed {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CCTP_SPEED;
  if (raw === 'standard' || raw === 'fast') return raw;
  fail(400, 'invalid_speed', 'speed must be "standard" or "fast"');
}

function parseWithdrawalRail(raw: unknown): WithdrawalRailSpec {
  const rail =
    raw === undefined || raw === null || raw === ''
      ? BASE_USDC_RAIL
      : typeof raw === 'string'
        ? raw.trim()
        : '';
  const spec = findWithdrawalRail(rail);
  if (!spec) {
    fail(400, 'invalid_rail', `Unsupported withdrawal rail: ${String(raw ?? '')}`);
  }
  return spec;
}

/** Read offline-derived deposit address + last observed watermarks from D1 (0 chain RPC calls). */
export async function getDepositSlotView(env: Env, slotId: string) {
  const cfg = requireVaultEnabled(env);
  const derived = deriveDepositSlot(env, slotId);
  const { results } = await env.DB.prepare(
    `SELECT slot_id, rail, slot_hex, deposit_address, observed_cumulative_raw, unswept_usdc_raw, updated_at
       FROM deposit_slots
      WHERE slot_id = ?`,
  )
    .bind(derived.slot_id)
    .all<DepositSlotRow>();

  const byRail = new Map(results.map((r) => [r.rail, r]));
  let totalObserved = 0;
  let totalUnswept = 0;

  const rails = cfg.depositRails.map((r) => {
    const row = byRail.get(r.rail);
    const observed = row?.observed_cumulative_raw ?? 0;
    const unswept = row?.unswept_usdc_raw ?? 0;
    totalObserved += observed;
    totalUnswept += unswept;
    return {
      rail: r.rail,
      name: r.name,
      short_name: r.shortName,
      chain_id: Number(r.chainId),
      cctp_domain: r.cctpDomain,
      usdc_address: r.usdcAddress,
      explorer_url: r.explorerUrl,
      is_base: r.isBase,
      observed_cumulative_raw: observed,
      unswept_usdc_raw: unswept,
      updated_at: row?.updated_at ?? null,
    };
  });

  return {
    ...derived,
    deposit_router_address: cfg.depositRouterAddress,
    sweeper_init_code_hash: cfg.depositSweeperInitCodeHash,
    total_observed_cumulative_raw: totalObserved,
    total_unswept_usdc_raw: totalUnswept,
    rails,
  };
}

/**
 * Parallel monotonic watermark sync across all enabled EVM deposit rails.
 * Returns each rail's exact on-chain `cumulative_usdc_raw = sweptTotal + unsweptBalance`
 * so the business app can atomically advance its own local DB watermark and credit balances.
 */
export async function syncDepositSlot(
  env: Env,
  slotId: string,
  options: { rpcFactory?: (rail: string, rpcUrls: string[]) => EvmRpcClient } = {},
): Promise<DepositSlotSyncResult> {
  const cfg = requireVaultEnabled(env);
  const derived = deriveDepositSlot(env, slotId);
  const makeRpc = options.rpcFactory ?? ((_rail: string, urls: string[]) => new EvmRpcClient(urls));

  const existing = await env.DB.prepare(
    'SELECT rail, observed_cumulative_raw, unswept_usdc_raw FROM deposit_slots WHERE slot_id = ?',
  )
    .bind(derived.slot_id)
    .all<{ rail: string; observed_cumulative_raw: number; unswept_usdc_raw: number }>();
  const existingByRail = new Map(existing.results.map((r) => [r.rail, r]));

  const settled = await Promise.allSettled(
    cfg.depositRails.map(async (railSpec) => {
      const rpc = makeRpc(railSpec.rail, railSpec.rpcUrls);
      const state = await rpc.getDepositState(
        cfg.depositRouterAddress,
        derived.slot_hex,
        railSpec.confirmationTag,
      );
      return { railSpec, state };
    }),
  );

  const now = nowSeconds();
  const writes: D1PreparedStatement[] = [];
  const rails: DepositRailState[] = [];
  const sweepRails: string[] = [];

  let succeededCount = 0;
  let totalCumulative = 0;
  let totalSwept = 0;
  let totalUnswept = 0;
  let totalDelta = 0;
  let firstError: string | null = null;

  for (let i = 0; i < cfg.depositRails.length; i += 1) {
    const railSpec = cfg.depositRails[i]!;
    const item = settled[i]!;
    const prev = existingByRail.get(railSpec.rail);
    const prevObserved = prev?.observed_cumulative_raw ?? 0;

    if (item.status === 'fulfilled') {
      succeededCount += 1;
      const { sweptTotal, unsweptBalance } = item.value.state;
      const cumulativeBig = sweptTotal + unsweptBalance;
      if (cumulativeBig > MAX_SAFE_USDC_RAW) {
        fail(500, 'deposit_overflow', 'Cumulative on-chain deposit exceeds safe integer range');
      }
      const sweptNum = Number(sweptTotal);
      const unsweptNum = Number(unsweptBalance);
      const cumulativeNum = Number(cumulativeBig);
      const nextObserved = Math.max(prevObserved, cumulativeNum);
      const delta = Math.max(0, nextObserved - prevObserved);
      const shouldSweep = cfg.relayEnabled && unsweptBalance >= cfg.autoSweepThresholdRaw;

      if (shouldSweep) sweepRails.push(railSpec.rail);

      if (!prev || nextObserved !== prev.observed_cumulative_raw || unsweptNum !== prev.unswept_usdc_raw) {
        if (nextObserved > 0 || unsweptNum > 0 || prev) {
          writes.push(
            env.DB.prepare(
              `INSERT INTO deposit_slots
                 (slot_id, rail, slot_hex, deposit_address, observed_cumulative_raw, unswept_usdc_raw, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(slot_id, rail) DO UPDATE SET
                 observed_cumulative_raw = MAX(deposit_slots.observed_cumulative_raw, excluded.observed_cumulative_raw),
                 unswept_usdc_raw = excluded.unswept_usdc_raw,
                 updated_at = excluded.updated_at`,
            ).bind(
              derived.slot_id,
              railSpec.rail,
              derived.slot_hex,
              derived.deposit_address,
              nextObserved,
              unsweptNum,
              now,
            ),
          );
        }
      }

      totalCumulative += nextObserved;
      totalSwept += sweptNum;
      totalUnswept += unsweptNum;
      totalDelta += delta;

      rails.push({
        rail: railSpec.rail,
        name: railSpec.name,
        short_name: railSpec.shortName,
        chain_id: Number(railSpec.chainId),
        cctp_domain: railSpec.cctpDomain,
        usdc_address: railSpec.usdcAddress,
        explorer_url: railSpec.explorerUrl,
        is_base: railSpec.isBase,
        swept_usdc_raw: sweptNum,
        unswept_usdc_raw: unsweptNum,
        cumulative_usdc_raw: nextObserved,
        previous_observed_raw: prevObserved,
        observed_delta_raw: delta,
        should_trigger_sweep: shouldSweep,
        error: null,
      });
    } else {
      const msg = item.reason instanceof Error ? item.reason.message : String(item.reason);
      if (!firstError) firstError = msg;
      totalCumulative += prevObserved;
      totalUnswept += prev?.unswept_usdc_raw ?? 0;
      rails.push({
        rail: railSpec.rail,
        name: railSpec.name,
        short_name: railSpec.shortName,
        chain_id: Number(railSpec.chainId),
        cctp_domain: railSpec.cctpDomain,
        usdc_address: railSpec.usdcAddress,
        explorer_url: railSpec.explorerUrl,
        is_base: railSpec.isBase,
        swept_usdc_raw: 0,
        unswept_usdc_raw: prev?.unswept_usdc_raw ?? 0,
        cumulative_usdc_raw: prevObserved,
        previous_observed_raw: prevObserved,
        observed_delta_raw: 0,
        should_trigger_sweep: false,
        error: msg,
      });
    }
  }

  if (succeededCount === 0) {
    fail(502, 'deposit_sync_failed', firstError ?? 'All configured deposit RPC endpoints failed');
  }

  if (writes.length > 0) {
    await env.DB.batch(writes);
  }

  return {
    slot_id: derived.slot_id,
    slot_hex: derived.slot_hex,
    deposit_address: derived.deposit_address,
    total_cumulative_usdc_raw: totalCumulative,
    total_swept_usdc_raw: totalSwept,
    total_unswept_usdc_raw: totalUnswept,
    total_observed_delta_raw: totalDelta,
    rails,
    sweep_rails: sweepRails,
  };
}

export function buildVoucherPayload(
  cfg: VaultConfig,
  row: {
    withdraw_id_hex: string;
    recipient: string;
    amount_usdc_raw: number;
    voucher_sig: string;
    cctp_salt_hex?: string | null;
    cctp_dest_domain?: number | null;
    cctp_max_fee_raw?: number | null;
    cctp_min_finality?: number | null;
    cctp_hook_data?: string | null;
  },
) {
  const base = {
    chain_id: Number(cfg.chainId),
    vault_address: cfg.vaultAddress,
    usdc_address: cfg.usdcAddress,
    withdraw_id: row.withdraw_id_hex,
    recipient: row.recipient,
    amount_usdc_raw: String(row.amount_usdc_raw),
    signature: row.voucher_sig,
  };
  if (
    row.cctp_dest_domain !== null &&
    row.cctp_dest_domain !== undefined &&
    row.cctp_salt_hex &&
    row.cctp_max_fee_raw !== null &&
    row.cctp_max_fee_raw !== undefined &&
    row.cctp_min_finality !== null &&
    row.cctp_min_finality !== undefined
  ) {
    return {
      ...base,
      cctp: {
        router_address: cfg.cctpRouterAddress,
        token_messenger_address: cfg.cctpTokenMessengerAddress,
        salt: row.cctp_salt_hex,
        destination_domain: row.cctp_dest_domain,
        mint_recipient: evmAddressToBytes32(row.recipient),
        max_fee_usdc_raw: String(row.cctp_max_fee_raw),
        min_finality_threshold: row.cctp_min_finality,
        hook_data: row.cctp_hook_data ?? CCTP_FORWARD_HOOK_DATA,
      },
    };
  }
  return base;
}

function canSelfRelayCctpRail(cfg: VaultConfig, rail: string): boolean {
  return cfg.relayEnabled && cfg.depositRails.some((r) => !r.isBase && r.rail === rail);
}

export async function quoteCctpWithdrawal(
  env: Env,
  input: { rail: unknown; amount_usdc_raw: unknown; speed?: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<CctpWithdrawalQuote> {
  const cfg = requireVaultEnabled(env);
  const spec = parseWithdrawalRail(input.rail);
  if (!spec.isCctp) {
    fail(400, 'rail_not_cctp', 'Base native withdrawals do not use CCTP');
  }
  if (!cfg.cctpEnabled || !cfg.cctpRouterAddress) {
    fail(503, 'cctp_not_configured', 'CCTP_ROUTER_ADDRESS is not configured');
  }
  const amountRaw = parseUsdcRawAmount(input.amount_usdc_raw, 1);
  const speed = parseCctpSpeed(input.speed);
  const mode = parseWithdrawalMode(input.mode);

  // Default Standard Transfer on enabled Relayer rails uses BaseVault's own stateless Relayer to call
  // MessageTransmitterV2.receiveMessage on the destination chain: 0 bps protocol fee, $0 forwarding fee,
  // and 100% exact destination mint equal to amount_usdc_raw.
  if (speed === 'standard' && mode === 'relay' && canSelfRelayCctpRail(cfg, spec.rail)) {
    if (amountRaw < MIN_CCTP_RECEIVE_USDC_RAW) {
      fail(
        400,
        'amount_below_cctp_fee',
        `Amount is below the minimum cross-chain withdrawal for ${spec.name} (minimum: $${(MIN_CCTP_RECEIVE_USDC_RAW / 1e6).toFixed(2)})`,
      );
    }
    return {
      rail: spec.rail,
      speed: 'standard',
      delivery: 'relayer',
      destination_domain: spec.cctpDomain,
      amount_usdc_raw: amountRaw,
      protocol_fee_bps: 0,
      protocol_fee_usdc_raw: 0,
      forward_fee_usdc_raw: 0,
      estimated_cctp_fee_usdc_raw: 0,
      max_fee_usdc_raw: 0,
      min_finality_threshold: CCTP_STANDARD_FINALITY_THRESHOLD,
      estimated_receive_usdc_raw: amountRaw,
      min_receive_usdc_raw: amountRaw,
      estimated_seconds: 900,
    };
  }

  let breakdown;
  try {
    breakdown = await fetchCctpFeeQuote(cfg.cctpIrisApiUrl, spec.cctpDomain, BigInt(amountRaw), speed, options.fetcher);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Circle Iris fee quote unavailable';
    fail(502, 'cctp_quote_failed', msg);
  }

  const estimatedReceive = amountRaw - breakdown.estimatedCctpFeeUsdcRaw;
  const minReceive = amountRaw - breakdown.maxFeeUsdcRaw;
  if (minReceive <= 0 || estimatedReceive < MIN_CCTP_RECEIVE_USDC_RAW) {
    const minAmount = breakdown.maxFeeUsdcRaw + MIN_CCTP_RECEIVE_USDC_RAW;
    fail(
      400,
      'amount_below_cctp_fee',
      `Amount is too small to cover ${spec.name} CCTP + forwarding fees (minimum suggested: $${(minAmount / 1e6).toFixed(2)})`,
    );
  }

  return {
    rail: spec.rail,
    speed: breakdown.speed,
    delivery: 'forwarding',
    destination_domain: spec.cctpDomain,
    amount_usdc_raw: amountRaw,
    protocol_fee_bps: breakdown.protocolFeeBps,
    protocol_fee_usdc_raw: breakdown.protocolFeeUsdcRaw,
    forward_fee_usdc_raw: breakdown.forwardFeeMedUsdcRaw,
    estimated_cctp_fee_usdc_raw: breakdown.estimatedCctpFeeUsdcRaw,
    max_fee_usdc_raw: breakdown.maxFeeUsdcRaw,
    min_finality_threshold: breakdown.minFinalityThreshold,
    estimated_receive_usdc_raw: estimatedReceive,
    min_receive_usdc_raw: minReceive,
    estimated_seconds: breakdown.estimatedSeconds,
  };
}

export async function dispatchRelayerSubmit(
  env: Env,
  id: string,
): Promise<{ status: WithdrawalStatus; tx_hash: string | null; last_error: string | null }> {
  return processWithdrawal(env, id);
}

export async function dispatchRelayerSweep(
  env: Env,
  rail?: string,
): Promise<{ swept_count: number; tx_hash: string | null }> {
  return sweepUnswept(env, rail);
}

export async function dispatchRelayerTick(env: Env) {
  return tickRelayer(env);
}

export async function fetchRelayerStatus(env: Env): Promise<Record<string, unknown>> {
  return getRelayerStatus(env);
}

/**
 * Idempotent withdrawal execution keyed solely by the caller's `id`.
 *   - No user/account ownership or balance checks (those stay inside the business app's local transaction).
 *   - Re-submitting the same `id` with identical parameters returns the exact same voucher & latest status.
 *   - Re-submitting the same `id` with different parameters rejects with 409 idempotency_conflict.
 */
export async function createWithdrawal(
  env: Env,
  input: {
    id: unknown;
    rail?: unknown;
    mode?: unknown;
    speed?: unknown;
    recipient: unknown;
    amount_usdc_raw: unknown;
  },
  options: { fetcher?: typeof fetch } = {},
): Promise<{ withdrawal: WithdrawalRow; idempotent_replay: boolean }> {
  const { cfg, signerKey } = requireWithdrawSigner(env);
  const id = parseWithdrawalId(input.id);
  const spec = parseWithdrawalRail(input.rail);
  const mode = parseWithdrawalMode(input.mode);
  const speed = parseCctpSpeed(input.speed);
  const recipient = parseRecipientAddress(input.recipient);
  const amountUsdcRaw = parseUsdcRawAmount(input.amount_usdc_raw, 1);

  if (mode === 'relay' && !cfg.relayEnabled) {
    fail(503, 'relayer_not_configured', 'Relayer is not configured; use mode="self" to obtain a self-claim voucher');
  }

  const existing = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
  if (existing) {
    const explicitSpeedProvided = input.speed !== undefined && input.speed !== null && input.speed !== '';
    const expectedFinality = speed === 'fast' ? CCTP_FAST_FINALITY_THRESHOLD : CCTP_STANDARD_FINALITY_THRESHOLD;
    if (
      existing.rail !== spec.rail ||
      existing.mode !== mode ||
      existing.recipient !== recipient ||
      existing.amount_usdc_raw !== amountUsdcRaw ||
      (spec.isCctp && explicitSpeedProvided && existing.cctp_min_finality !== expectedFinality)
    ) {
      fail(409, 'idempotency_conflict', `Withdrawal id "${id}" already exists with different parameters`);
    }
    return { withdrawal: existing, idempotent_replay: true };
  }

  let cctpQuote: CctpWithdrawalQuote | null = null;
  if (spec.isCctp) {
    if (!cfg.cctpEnabled || !cfg.cctpRouterAddress) {
      fail(503, 'cctp_not_configured', 'CCTP_ROUTER_ADDRESS is not configured');
    }
    cctpQuote = await quoteCctpWithdrawal(
      env,
      { rail: spec.rail, amount_usdc_raw: amountUsdcRaw, speed, mode },
      { fetcher: options.fetcher },
    );
  }

  const now = nowSeconds();
  const cctpSaltHex = cctpQuote ? keccak256Hex(`basevault:cctp-withdraw:${id}`) : null;
  const cctpDestDomain = cctpQuote ? cctpQuote.destination_domain : null;
  const cctpMaxFeeRaw = cctpQuote ? cctpQuote.max_fee_usdc_raw : null;
  const cctpMinFinality = cctpQuote ? cctpQuote.min_finality_threshold : null;
  const cctpHookData = cctpQuote
    ? cctpQuote.delivery === 'relayer'
      ? CCTP_SELF_RELAYED_HOOK_DATA
      : CCTP_FORWARD_HOOK_DATA
    : null;

  const withdrawIdHex = cctpQuote
    ? computeCctpWithdrawId({
        saltHex: cctpSaltHex!,
        destinationDomain: cctpDestDomain!,
        mintRecipientBytes32: evmAddressToBytes32(recipient),
        amountUsdcRaw: BigInt(amountUsdcRaw),
        maxFeeUsdcRaw: BigInt(cctpMaxFeeRaw!),
        minFinalityThreshold: cctpMinFinality!,
        hookDataHex: cctpHookData!,
      })
    : keccak256Hex(`basevault:withdraw:${id}`);

  const vaultRecipient = cctpQuote ? cfg.cctpRouterAddress! : recipient;
  const voucherSig = signWithdrawalVoucher(signerKey, {
    chainId: cfg.chainId,
    vaultAddress: cfg.vaultAddress,
    withdrawIdHex,
    recipient: vaultRecipient,
    amountUsdcRaw: BigInt(amountUsdcRaw),
  });
  const initialStatus: WithdrawalStatus = mode === 'relay' ? 'pending' : 'self_claim';

  const insert = await env.DB.prepare(
    `INSERT OR IGNORE INTO withdrawals
       (id, kind, withdraw_id_hex, rail, mode, recipient, amount_usdc_raw, voucher_sig,
        status, tx_hash, last_error,
        cctp_salt_hex, cctp_dest_domain, cctp_max_fee_raw, cctp_min_finality, cctp_hook_data,
        cctp_dest_tx_hash, cctp_forward_state, created_at, updated_at)
     VALUES (?, 'user', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  )
    .bind(
      id,
      withdrawIdHex,
      spec.rail,
      mode,
      recipient,
      amountUsdcRaw,
      voucherSig,
      initialStatus,
      cctpSaltHex,
      cctpDestDomain,
      cctpMaxFeeRaw,
      cctpMinFinality,
      cctpHookData,
      now,
      now,
    )
    .run();

  if ((insert.meta?.changes ?? 0) === 0) {
    const raced = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
    if (!raced) fail(500, 'withdrawal_insert_failed', 'Failed to persist withdrawal');
    if (
      raced.rail !== spec.rail ||
      raced.mode !== mode ||
      raced.recipient !== recipient ||
      raced.amount_usdc_raw !== amountUsdcRaw
    ) {
      fail(409, 'idempotency_conflict', `Withdrawal id "${id}" already exists with different parameters`);
    }
    return { withdrawal: raced, idempotent_replay: true };
  }

  const row: WithdrawalRow = {
    id,
    kind: 'user',
    withdraw_id_hex: withdrawIdHex,
    rail: spec.rail,
    mode,
    recipient,
    amount_usdc_raw: amountUsdcRaw,
    voucher_sig: voucherSig,
    status: initialStatus,
    tx_hash: null,
    last_error: null,
    cctp_salt_hex: cctpSaltHex,
    cctp_dest_domain: cctpDestDomain,
    cctp_max_fee_raw: cctpMaxFeeRaw,
    cctp_min_finality: cctpMinFinality,
    cctp_hook_data: cctpHookData,
    cctp_dest_tx_hash: null,
    cctp_forward_state: null,
    created_at: now,
    updated_at: now,
  };

  if (mode === 'relay') {
    const relayed = await dispatchRelayerSubmit(env, id);
    if (relayed) {
      const latest = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
      if (latest) return { withdrawal: latest, idempotent_replay: false };
      row.status = relayed.status;
      row.tx_hash = relayed.tx_hash;
      row.last_error = relayed.last_error;
    }
  }

  return { withdrawal: row, idempotent_replay: false };
}

export async function getWithdrawal(env: Env, id: string): Promise<WithdrawalRow> {
  const row = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first<WithdrawalRow>();
  if (!row) fail(404, 'withdrawal_not_found', `Withdrawal "${id}" not found`);
  return row;
}

export async function listWithdrawals(env: Env, limit = 50): Promise<WithdrawalRow[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
  const { results } = await env.DB.prepare(
    'SELECT * FROM withdrawals ORDER BY created_at DESC, id DESC LIMIT ?',
  )
    .bind(safeLimit)
    .all<WithdrawalRow>();
  return results;
}

export async function refreshWithdrawal(
  env: Env,
  id: string,
  options: { rpc?: EvmRpcClient } = {},
): Promise<WithdrawalRow> {
  const row = await getWithdrawal(env, id);
  if (row.status === 'confirmed') return row;

  const cfg = requireVaultEnabled(env);
  if (row.mode === 'self') {
    const rpc = options.rpc ?? new EvmRpcClient(cfg.rpcUrls);
    const done =
      row.cctp_dest_domain !== null && cfg.cctpRouterAddress
        ? await rpc.isCctpWithdrawalRouted(cfg.cctpRouterAddress, row.withdraw_id_hex)
        : await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
    if (done) {
      const now = nowSeconds();
      await env.DB.prepare("UPDATE withdrawals SET status = 'confirmed', updated_at = ? WHERE id = ?")
        .bind(now, row.id)
        .run();
      return { ...row, status: 'confirmed', updated_at: now };
    }
    return row;
  }

  await dispatchRelayerSubmit(env, row.id);
  return getWithdrawal(env, row.id);
}

/**
 * Global on-chain reserve snapshot (no business ledger needed):
 *   expected_onchain_usdc = sum(observed_deposits) - sum(issued_withdrawals)
 *   actual_onchain_usdc   = BaseVault USDC balance + unswept deposit slots + in-flight CCTP sweeps
 */
export async function getReserveSnapshot(env: Env): Promise<ReserveSnapshot> {
  const [slotRow, wRow, sweepRow] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(observed_cumulative_raw), 0) AS total_observed_deposits_raw,
         COALESCE(SUM(unswept_usdc_raw), 0) AS total_unswept_usdc_raw,
         COALESCE(SUM(CASE WHEN rail = 'base-usdc' THEN unswept_usdc_raw ELSE 0 END), 0) AS base_unswept_usdc_raw,
         COUNT(*) AS tracked_slot_rails
       FROM deposit_slots`,
    ).first<{
      total_observed_deposits_raw: number;
      total_unswept_usdc_raw: number;
      base_unswept_usdc_raw: number;
      tracked_slot_rails: number;
    }>(),
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN kind = 'user' THEN amount_usdc_raw ELSE 0 END), 0) AS total_issued_withdrawals_raw,
         COALESCE(SUM(CASE WHEN kind = 'rebalance' AND status = 'confirmed' THEN amount_usdc_raw ELSE 0 END), 0) AS total_rebalanced_to_cold_raw,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
         COALESCE(SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END), 0) AS submitted_count,
         COALESCE(SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed_count,
         COALESCE(SUM(CASE WHEN status = 'self_claim' THEN 1 ELSE 0 END), 0) AS self_claim_count,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count
       FROM withdrawals`,
    ).first<{
      total_issued_withdrawals_raw: number;
      total_rebalanced_to_cold_raw: number;
      pending_count: number;
      submitted_count: number;
      confirmed_count: number;
      self_claim_count: number;
      failed_count: number;
    }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(amount_usdc_raw), 0) AS in_flight_cctp_usdc_raw
         FROM cctp_sweeps
        WHERE status IN ('attesting', 'minting')`,
    ).first<{ in_flight_cctp_usdc_raw: number }>(),
  ]);

  const totalDeposits = slotRow?.total_observed_deposits_raw ?? 0;
  const totalWithdrawals = wRow?.total_issued_withdrawals_raw ?? 0;

  return {
    total_observed_deposits_raw: totalDeposits,
    total_issued_withdrawals_raw: totalWithdrawals,
    total_rebalanced_to_cold_raw: wRow?.total_rebalanced_to_cold_raw ?? 0,
    expected_onchain_usdc_raw: Math.max(0, totalDeposits - totalWithdrawals),
    total_unswept_usdc_raw: slotRow?.total_unswept_usdc_raw ?? 0,
    base_unswept_usdc_raw: slotRow?.base_unswept_usdc_raw ?? 0,
    in_flight_cctp_usdc_raw: sweepRow?.in_flight_cctp_usdc_raw ?? 0,
    tracked_slot_rails: slotRow?.tracked_slot_rails ?? 0,
    withdrawal_counts: {
      pending: wRow?.pending_count ?? 0,
      submitted: wRow?.submitted_count ?? 0,
      confirmed: wRow?.confirmed_count ?? 0,
      self_claim: wRow?.self_claim_count ?? 0,
      failed: wRow?.failed_count ?? 0,
    },
  };
}

export async function listRecentCctpSweeps(env: Env, limit = 15): Promise<CctpSweepRow[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 50);
  const { results } = await env.DB.prepare(
    `SELECT id, rail, source_domain, source_chain_id, amount_usdc_raw, source_tx_hash, base_tx_hash,
            status, last_error, created_at, updated_at
       FROM cctp_sweeps
      ORDER BY id DESC
      LIMIT ?`,
  )
    .bind(safeLimit)
    .all<CctpSweepRow>();
  return results;
}
