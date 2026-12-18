export type DepositRailInfo = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_base: boolean;
};

export type WithdrawalRailInfo = DepositRailInfo & {
  is_cctp: boolean;
  enabled: boolean;
  estimated_seconds: number;
};

export type CctpSweepItem = {
  id: string;
  rail: string;
  source_domain: number;
  source_chain_id: number;
  amount_usdc_raw: number;
  source_tx_hash: string;
  base_tx_hash: string | null;
  status: string;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type ReserveResponse = {
  enabled: boolean;
  chain_id: number;
  usdc_address: string;
  vault_address: string | null;
  deposit_router_address: string | null;
  deposit_sweeper_init_code_hash: string;
  signer_address: string | null;
  authority_address: string | null;
  explorer_url: string;
  withdraw_signing_enabled: boolean;
  relay_enabled: boolean;
  cctp_enabled: boolean;
  cctp_router_address: string | null;
  hot_cold_cap_enabled: boolean;
  cold_treasury_address: string | null;
  hot_float_max_raw: number | null;
  hot_float_target_raw: number | null;
  deposit_rails: DepositRailInfo[];
  withdrawal_rails: WithdrawalRailInfo[];
  reserve: {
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
  onchain: {
    vault_usdc_raw: string;
    cold_usdc_raw: string | null;
    hot_exposure_raw: string;
    total_onchain_usdc_raw: string;
    delta_vs_expected_raw: string;
    signer_address: string | null;
    authority_address: string | null;
    checked_at: number;
  } | null;
  recent_cctp_sweeps: CctpSweepItem[];
};

export type DepositSlotView = {
  slot_id: string;
  slot_hex: string;
  deposit_address: string;
  total_observed_cumulative_raw?: number;
  total_cumulative_usdc_raw?: number;
  total_unswept_usdc_raw: number;
  total_observed_delta_raw?: number;
  rails: Array<{
    rail: string;
    name: string;
    short_name: string;
    chain_id: number;
    explorer_url: string;
    is_base: boolean;
    observed_cumulative_raw?: number;
    cumulative_usdc_raw?: number;
    swept_usdc_raw?: number;
    unswept_usdc_raw: number;
    observed_delta_raw?: number;
    error?: string | null;
  }>;
};

export type WithdrawalItem = {
  id: string;
  kind?: "user" | "rebalance";
  withdraw_id_hex: string;
  rail: string;
  mode: 'relay' | 'self';
  recipient: string;
  amount_usdc_raw: number;
  status: 'pending' | 'submitted' | 'confirmed' | 'self_claim' | 'failed';
  tx_hash: string | null;
  last_error: string | null;
  cctp_dest_tx_hash: string | null;
  cctp_forward_state: string | null;
  created_at: number;
  voucher: Record<string, unknown>;
};

export type CctpSpeed = 'standard' | 'fast';
export type CctpDelivery = 'relayer' | 'forwarding';

export type CctpQuote = {
  rail: string;
  speed: CctpSpeed;
  delivery?: CctpDelivery;
  amount_usdc_raw: number;
  protocol_fee_bps: number;
  protocol_fee_usdc_raw: number;
  forward_fee_usdc_raw: number;
  estimated_cctp_fee_usdc_raw: number;
  max_fee_usdc_raw: number;
  min_finality_threshold: number;
  estimated_receive_usdc_raw: number;
  estimated_seconds: number;
};

async function request<T>(path: string, init: RequestInit = {}, apiKey?: string): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
  const res = await fetch(path, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string } } & T;
  if (!res.ok) {
    throw new Error(data.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  reserve: () => request<ReserveResponse>('/api/v1/reserve'),
  cctpQuote: (rail: string, amountUsdcRaw: number, speed: CctpSpeed = 'standard') =>
    request<CctpQuote>(
      `/api/v1/cctp/quote?rail=${encodeURIComponent(rail)}&amount_usdc_raw=${amountUsdcRaw}&speed=${encodeURIComponent(speed)}`,
    ),
  getDeposit: (slotId: string, apiKey: string) =>
    request<DepositSlotView>(`/api/v1/deposits/${encodeURIComponent(slotId)}`, {}, apiKey),
  syncDeposit: (slotId: string, apiKey: string) =>
    request<DepositSlotView>(`/api/v1/deposits/${encodeURIComponent(slotId)}/sync`, { method: 'POST' }, apiKey),
  listWithdrawals: (apiKey: string) =>
    request<{ withdrawals: WithdrawalItem[] }>('/api/v1/withdrawals?limit=50', {}, apiKey),
  createWithdrawal: (
    payload: {
      id: string;
      rail: string;
      mode: 'relay' | 'self';
      speed?: CctpSpeed;
      recipient: string;
      amount_usdc_raw: number;
    },
    apiKey: string,
  ) =>
    request<{ idempotent_replay: boolean; withdrawal: WithdrawalItem }>(
      '/api/v1/withdrawals',
      { method: 'POST', body: JSON.stringify(payload) },
      apiKey,
    ),
  refreshWithdrawal: (id: string, apiKey: string) =>
    request<{ withdrawal: WithdrawalItem }>(
      `/api/v1/withdrawals/${encodeURIComponent(id)}/refresh`,
      { method: 'POST' },
      apiKey,
    ),
  relayerStatus: (apiKey: string) =>
    request<{
      enabled: boolean;
      relayer_address: string | null;
      balances: Array<{ rail: string; chain_id: number; native_balance_wei: string | null; stored_next_nonce: string | null }>;
    }>('/api/v1/relayer/status', {}, apiKey),
  tickRelayer: (apiKey: string) =>
    request<{ withdrawals_processed: number; sweeps_processed: number; pending_withdrawals: number; pending_sweeps: number }>(
      '/api/v1/relayer/tick',
      { method: 'POST' },
      apiKey,
    ),
  rebalanceTreasury: (apiKey: string) =>
    request<{
      triggered: boolean;
      reason: string;
      drain_amount_raw: number;
      hot_exposure_raw: number | null;
    }>("/api/v1/treasury/rebalance", { method: "POST" }, apiKey),
  resignPendingWithdrawals: (apiKey: string) =>
    request<{ onchain_signer: string; checked_count: number; resigned_count: number }>(
      "/api/v1/withdrawals/resign-pending",
      { method: "POST" },
      apiKey,
    ),
  triggerSweep: (rail: string | undefined, apiKey: string) =>
    request<{ swept_count: number; tx_hash: string | null }>(
      '/api/v1/relayer/sweep',
      { method: 'POST', body: JSON.stringify(rail ? { rail } : {}) },
      apiKey,
    ),
};
