import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Code2,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { api, type CctpQuote, type CctpSpeed, type DepositSlotView, type ReserveResponse, type WithdrawalItem } from './api';

type Tab = 'reserve' | 'deposits' | 'withdrawals' | 'quickstart';

function formatUsdc(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(num)) return '—';
  return `$${(num / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

function parseUsdToRaw(input: string): number | null {
  const cleaned = input.trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{0,6})?$/.test(cleaned)) return null;
  const [whole, frac = ''] = cleaned.split('.');
  const raw = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
  return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

function shortHex(value: string | null | undefined, head = 8, tail = 6): string {
  if (!value) return '—';
  if (value.length <= head + tail + 2) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function StatusPill({ status, forwardState }: { status: string; forwardState?: string | null }) {
  const label =
    status === 'submitted' && forwardState === 'PENDING'
      ? 'forwarding'
      : status === 'submitted' && forwardState === 'FAILED'
        ? 'forward_failed'
        : status;
  const cls =
    label === 'confirmed'
      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
      : label === 'failed' || label === 'forward_failed'
        ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
        : label === 'self_claim'
          ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
          : 'bg-blue-500/15 text-blue-300 border-blue-500/30';
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${cls}`}>{label}</span>;
}

export function App() {
  const [tab, setTab] = useState<Tab>('reserve');
  const [reserve, setReserve] = useState<ReserveResponse | null>(null);
  const [reserveLoading, setReserveLoading] = useState(true);
  const [reserveError, setReserveError] = useState<string | null>(null);
  const [rebalanceNote, setRebalanceNote] = useState<string | null>(null);

  const [apiKey, setApiKey] = useState(() => sessionStorage.getItem('basevault_api_key') ?? '');
  const [apiKeyInput, setApiKeyInput] = useState(apiKey);
  const [copied, setCopied] = useState<string | null>(null);

  // Deposits console state
  const [slotInput, setSlotInput] = useState('user_alice');
  const [slotView, setSlotView] = useState<DepositSlotView | null>(null);
  const [slotLoading, setSlotLoading] = useState(false);
  const [slotError, setSlotError] = useState<string | null>(null);

  // Withdrawals console state
  const [withdrawals, setWithdrawals] = useState<WithdrawalItem[]>([]);
  const [wId, setWId] = useState(() => `wd-${Date.now()}`);
  const [wRail, setWRail] = useState('base-usdc');
  const [wMode, setWMode] = useState<'relay' | 'self'>('relay');
  const [wSpeed, setWSpeed] = useState<CctpSpeed>('standard');
  const [wRecipient, setWRecipient] = useState('');
  const [wAmountUsd, setWAmountUsd] = useState('1.00');
  const [wQuote, setWQuote] = useState<CctpQuote | null>(null);
  const [wLoading, setWLoading] = useState(false);
  const [wError, setWError] = useState<string | null>(null);
  const [voucherModal, setVoucherModal] = useState<WithdrawalItem | null>(null);

  const copy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600);
    } catch {
      // ignore clipboard restrictions
    }
  }, []);

  const loadReserve = useCallback(async () => {
    setReserveLoading(true);
    setReserveError(null);
    try {
      setReserve(await api.reserve());
    } catch (e) {
      setReserveError(e instanceof Error ? e.message : String(e));
    } finally {
      setReserveLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReserve();
  }, [loadReserve]);

  const saveApiKey = () => {
    const trimmed = apiKeyInput.trim();
    setApiKey(trimmed);
    if (trimmed) sessionStorage.setItem('basevault_api_key', trimmed);
    else sessionStorage.removeItem('basevault_api_key');
  };

  const handleLoadSlot = async (sync: boolean) => {
    if (!apiKey) {
      setSlotError('Enter your API_KEY in the top bar first.');
      return;
    }
    setSlotLoading(true);
    setSlotError(null);
    try {
      const res = sync
        ? await api.syncDeposit(slotInput, apiKey)
        : await api.getDeposit(slotInput, apiKey);
      setSlotView(res);
      if (sync) void loadReserve();
    } catch (e) {
      setSlotError(e instanceof Error ? e.message : String(e));
    } finally {
      setSlotLoading(false);
    }
  };

  const loadWithdrawals = useCallback(async () => {
    if (!apiKey) return;
    try {
      const res = await api.listWithdrawals(apiKey);
      setWithdrawals(res.withdrawals);
    } catch (e) {
      setWError(e instanceof Error ? e.message : String(e));
    }
  }, [apiKey]);

  useEffect(() => {
    if (tab === 'withdrawals' && apiKey) {
      void loadWithdrawals();
    }
  }, [tab, apiKey, loadWithdrawals]);

  useEffect(() => {
    if (wRail === 'base-usdc' || !reserve?.cctp_enabled) {
      setWQuote(null);
      return;
    }
    const raw = parseUsdToRaw(wAmountUsd);
    if (!raw) {
      setWQuote(null);
      return;
    }
    let cancelled = false;
    api
      .cctpQuote(wRail, raw, wSpeed)
      .then((q) => {
        if (!cancelled) setWQuote(q);
      })
      .catch(() => {
        if (!cancelled) setWQuote(null);
      });
    return () => {
      cancelled = true;
    };
  }, [wRail, wAmountUsd, wSpeed, reserve?.cctp_enabled]);

  const handleCreateWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey) {
      setWError('Enter your API_KEY in the top bar first.');
      return;
    }
    const raw = parseUsdToRaw(wAmountUsd);
    if (!raw) {
      setWError('Enter a valid USDC amount with up to 6 decimals.');
      return;
    }
    setWLoading(true);
    setWError(null);
    try {
      await api.createWithdrawal(
        {
          id: wId.trim(),
          rail: wRail,
          mode: wMode,
          ...(wRail !== 'base-usdc' ? { speed: wSpeed } : {}),
          recipient: wRecipient.trim(),
          amount_usdc_raw: raw,
        },
        apiKey,
      );
      setWId(`wd-${Date.now()}`);
      await Promise.all([loadWithdrawals(), loadReserve()]);
    } catch (err) {
      setWError(err instanceof Error ? err.message : String(err));
    } finally {
      setWLoading(false);
    }
  };

  const hasActiveWithdrawals = useMemo(
    () => withdrawals.some((w) => w.mode === 'relay' && (w.status === 'pending' || w.status === 'submitted') && w.cctp_forward_state !== 'FAILED'),
    [withdrawals],
  );

  useEffect(() => {
    if (tab !== 'withdrawals' || !apiKey || !hasActiveWithdrawals) return;
    const timer = window.setInterval(async () => {
      try {
        await api.tickRelayer(apiKey);
        await Promise.all([loadWithdrawals(), loadReserve()]);
      } catch {
        // retry on next poll
      }
    }, 4000);
    return () => window.clearInterval(timer);
  }, [tab, apiKey, hasActiveWithdrawals, loadWithdrawals, loadReserve]);

  const handleRebalanceTreasury = async () => {
    if (!apiKey) {
      setReserveError("Enter your API_KEY in the top bar first.");
      return;
    }
    setReserveError(null);
    setRebalanceNote(null);
    try {
      const res = await api.rebalanceTreasury(apiKey);
      setRebalanceNote(
        res.triggered
          ? `Drained ${formatUsdc(res.drain_amount_raw)} to cold treasury (${res.reason})`
          : `No drain needed (${res.reason})`,
      );
      await loadReserve();
    } catch (err) {
      setReserveError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTickRelayer = async () => {
    if (!apiKey) return;
    try {
      await api.tickRelayer(apiKey);
      await Promise.all([loadWithdrawals(), loadReserve()]);
    } catch (err) {
      setWError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRefreshWithdrawal = async (id: string) => {
    if (!apiKey) return;
    try {
      await api.refreshWithdrawal(id, apiKey);
      await Promise.all([loadWithdrawals(), loadReserve()]);
    } catch (err) {
      setWError(err instanceof Error ? err.message : String(err));
    }
  };

  const origin = useMemo(() => (typeof window !== 'undefined' ? window.location.origin : 'https://your-worker.workers.dev'), []);

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-blue-500/40 bg-blue-500/10 text-blue-400">
              <Wallet className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">BaseVault</h1>
                <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  Chain {reserve?.chain_id ?? 8453}
                </span>
                {reserve?.enabled ? (
                  <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-300">
                    Active
                  </span>
                ) : (
                  <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300">
                    Unconfigured
                  </span>
                )}
              </div>
              <p className="text-xs text-zinc-400">
                Serverless USDC deposit &amp; withdrawal infrastructure · Unified Base liquidity · Zero indexer
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1">
              <KeyRound className="mr-2 h-3.5 w-3.5 text-zinc-500" />
              <input
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && saveApiKey()}
                placeholder="API_KEY (for consoles)"
                className="w-44 bg-transparent text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
              />
              <button
                onClick={saveApiKey}
                className="ml-2 rounded bg-blue-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                {apiKey ? 'Saved' : 'Set'}
              </button>
            </div>
          </div>
        </div>

        <nav className="mx-auto flex max-w-6xl gap-1 px-4">
          {(
            [
              ['reserve', 'Public Reserve', ShieldCheck],
              ['deposits', 'Deposit Slots', ArrowDownToLine],
              ['withdrawals', 'Withdrawals', ArrowUpFromLine],
              ['quickstart', 'Quickstart & API', Code2],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition ${
                tab === id
                  ? 'border-blue-500 text-zinc-100'
                  : 'border-transparent text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6">
        {tab === 'reserve' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold">Public Proof of Reserves</h2>
                <p className="text-sm text-zinc-400">
                  Verifiable on-chain USDC balance vs. cumulative observed deposits minus issued withdrawal vouchers.
                </p>
              </div>
              <div className="flex items-center gap-2">
                {reserve?.hot_cold_cap_enabled && apiKey && (
                  <button
                    onClick={() => void handleRebalanceTreasury()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-500/10 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-500/20"
                  >
                    Rebalance Hot Float
                  </button>
                )}
                <button
                  onClick={() => void loadReserve()}
                  disabled={reserveLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium hover:bg-zinc-800 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${reserveLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
            </div>

            {reserveError && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
                {reserveError}
              </div>
            )}
            {rebalanceNote && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-200">
                {rebalanceNote}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <MetricCard
                label="Hot Vault / Cold Treasury"
                value={formatUsdc(reserve?.onchain?.vault_usdc_raw)}
                sub={
                  reserve?.cold_treasury_address
                    ? `Cold ${formatUsdc(reserve.onchain?.cold_usdc_raw)} · Cap ${formatUsdc(reserve.hot_float_max_raw)}`
                    : "Live ERC-20 balanceOf(BaseVault)"
                }
              />
              <MetricCard
                label="Unswept + In-Flight CCTP"
                value={formatUsdc(
                  (reserve?.reserve.total_unswept_usdc_raw ?? 0) + (reserve?.reserve.in_flight_cctp_usdc_raw ?? 0),
                )}
                sub={`Unswept ${formatUsdc(reserve?.reserve.total_unswept_usdc_raw)} · CCTP ${formatUsdc(reserve?.reserve.in_flight_cctp_usdc_raw)}`}
              />
              <MetricCard
                label="Expected Net On-Chain"
                value={formatUsdc(reserve?.reserve.expected_onchain_usdc_raw)}
                sub={`In ${formatUsdc(reserve?.reserve.total_observed_deposits_raw)} − Out ${formatUsdc(reserve?.reserve.total_issued_withdrawals_raw)}`}
              />
              <MetricCard
                label="Conservation Delta"
                value={formatUsdc(reserve?.onchain?.delta_vs_expected_raw)}
                sub={
                  reserve?.onchain
                    ? Number(reserve.onchain.delta_vs_expected_raw) >= 0
                      ? 'Fully backed (≥ 100%)'
                      : 'Deficit detected'
                    : 'Configure contracts to verify'
                }
              />
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                <h3 className="mb-3 text-sm font-semibold">Immutable Contracts</h3>
                <dl className="space-y-2 text-xs">
                  {(
                    [
                      ['BaseVault', reserve?.vault_address],
                      ['BaseVaultDepositRouter (Unified EVM)', reserve?.deposit_router_address],
                      ['BaseVaultCctpRouter', reserve?.cctp_router_address],
                      ['Withdraw Signer (signer)', reserve?.signer_address],
                      ['Rotation Authority (authority)', reserve?.authority_address],
                      ...(reserve?.cold_treasury_address
                        ? ([['Cold Treasury (Public)', reserve.cold_treasury_address]] as const)
                        : ([] as const)),
                      ['Hub USDC', reserve?.usdc_address],
                    ] as const
                  ).map(([label, addr]) => (
                    <div key={label} className="flex items-center justify-between gap-2 border-b border-zinc-800/60 pb-2">
                      <dt className="text-zinc-400">{label}</dt>
                      <dd className="flex items-center gap-1.5 font-mono text-zinc-200">
                        <span>{shortHex(addr, 10, 8)}</span>
                        {addr && (
                          <>
                            <button onClick={() => void copy(label, addr)} className="text-zinc-400 hover:text-white">
                              {copied === label ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                            </button>
                            <a
                              href={`${reserve?.explorer_url}/address/${addr}`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-zinc-400 hover:text-blue-400"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          </>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>

              <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                <h3 className="mb-3 text-sm font-semibold">Enabled Rails</h3>
                <div className="space-y-3 text-xs">
                  <div>
                    <div className="mb-1.5 text-zinc-400">Unified EVM Deposit Rails (Single 0x Address)</div>
                    <div className="flex flex-wrap gap-1.5">
                      {(reserve?.deposit_rails ?? []).length > 0 ? (
                        reserve!.deposit_rails.map((r) => (
                          <span key={r.rail} className="rounded-md border border-blue-500/30 bg-blue-500/10 px-2 py-1 text-blue-200">
                            {r.name} ({r.chain_id})
                          </span>
                        ))
                      ) : (
                        <span className="text-zinc-500">None enabled yet</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1.5 text-zinc-400">Withdrawal Rails (Base Direct + CCTP v2 Forwarding)</div>
                    <div className="flex flex-wrap gap-1.5">
                      {(reserve?.withdrawal_rails ?? []).map((r) => (
                        <span
                          key={r.rail}
                          className={`rounded-md border px-2 py-1 ${
                            r.enabled
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                              : 'border-zinc-800 bg-zinc-900 text-zinc-500'
                          }`}
                        >
                          {r.short_name} {r.is_cctp ? '· CCTP' : '· Native'}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            </div>

            {reserve && reserve.recent_cctp_sweeps.length > 0 && (
              <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
                <h3 className="mb-3 text-sm font-semibold">Recent Spoke → Base 0-Fee CCTP Sweeps</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-zinc-800 text-zinc-400">
                      <tr>
                        <th className="py-2 pr-4">Rail</th>
                        <th className="py-2 pr-4">Amount</th>
                        <th className="py-2 pr-4">Status</th>
                        <th className="py-2 pr-4">Source Burn Tx</th>
                        <th className="py-2">Base Mint Tx</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60 font-mono">
                      {reserve.recent_cctp_sweeps.map((s) => (
                        <tr key={s.id}>
                          <td className="py-2 pr-4 font-sans">{s.rail}</td>
                          <td className="py-2 pr-4">{formatUsdc(s.amount_usdc_raw)}</td>
                          <td className="py-2 pr-4 font-sans"><StatusPill status={s.status} /></td>
                          <td className="py-2 pr-4">{shortHex(s.source_tx_hash)}</td>
                          <td className="py-2">{shortHex(s.base_tx_hash)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>
        )}

        {tab === 'deposits' && (
          <div className="space-y-6">
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
              <h2 className="text-base font-semibold">Deterministic Deposit Slot &amp; Watermark Sync</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Any application <code className="text-zinc-200">slot_id</code> maps offline via CREATE2 to one keyless EVM deposit address shared across all supported chains.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <input
                  value={slotInput}
                  onChange={(e) => setSlotInput(e.target.value)}
                  placeholder="e.g. user_alice or uuid"
                  className="min-w-60 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                />
                <button
                  onClick={() => void handleLoadSlot(false)}
                  disabled={slotLoading}
                  className="rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm font-medium hover:bg-zinc-700 disabled:opacity-50"
                >
                  Derive Address
                </button>
                <button
                  onClick={() => void handleLoadSlot(true)}
                  disabled={slotLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  <RefreshCw className={`h-4 w-4 ${slotLoading ? 'animate-spin' : ''}`} />
                  Sync On-Chain Watermarks
                </button>
              </div>
              {slotError && <p className="mt-3 text-xs text-rose-400">{slotError}</p>}
            </section>

            {slotView && (
              <div className="grid gap-6 lg:grid-cols-3">
                <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
                  <div className="rounded-xl bg-white p-3">
                    <QRCodeSVG value={slotView.deposit_address} size={160} />
                  </div>
                  <div className="mt-4 flex items-center gap-2 font-mono text-xs text-zinc-200">
                    <span>{shortHex(slotView.deposit_address, 12, 10)}</span>
                    <button onClick={() => void copy('dep', slotView.deposit_address)} className="text-zinc-400 hover:text-white">
                      {copied === 'dep' ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </div>
                  <p className="mt-1 text-center text-[11px] text-zinc-400">
                    Send native USDC on any enabled EVM chain to this single address.
                  </p>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 lg:col-span-2">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-sm font-semibold">Per-Chain Monotonic Watermarks</h3>
                    <span className="text-xs text-zinc-400">
                      Total Cumulative:{' '}
                      <strong className="text-zinc-100">
                        {formatUsdc(slotView.total_cumulative_usdc_raw ?? slotView.total_observed_cumulative_raw)}
                      </strong>
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-zinc-800 text-zinc-400">
                        <tr>
                          <th className="py-2 pr-3">Chain</th>
                          <th className="py-2 pr-3">Cumulative</th>
                          <th className="py-2 pr-3">Unswept</th>
                          <th className="py-2">Delta</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60">
                        {slotView.rails.map((r) => (
                          <tr key={r.rail}>
                            <td className="py-2 pr-3 font-medium">{r.name}</td>
                            <td className="py-2 pr-3 font-mono">{formatUsdc(r.cumulative_usdc_raw ?? r.observed_cumulative_raw)}</td>
                            <td className="py-2 pr-3 font-mono text-zinc-300">{formatUsdc(r.unswept_usdc_raw)}</td>
                            <td className="py-2 font-mono text-emerald-400">
                              {r.error ? <span className="text-rose-400">{r.error}</span> : `+${formatUsdc(r.observed_delta_raw ?? 0)}`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'withdrawals' && (
          <div className="space-y-6">
            <form onSubmit={handleCreateWithdrawal} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
              <h2 className="text-base font-semibold">Issue Idempotent Withdrawal</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Debit the user inside your app&apos;s own database transaction first, then submit the idempotent withdrawal ID here.
              </p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <label className="text-xs">
                  <span className="mb-1 block text-zinc-400">Idempotency ID</span>
                  <input
                    value={wId}
                    onChange={(e) => setWId(e.target.value)}
                    required
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs font-mono"
                  />
                </label>
                <label className="text-xs">
                  <span className="mb-1 block text-zinc-400">Destination Rail</span>
                  <select
                    value={wRail}
                    onChange={(e) => setWRail(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs"
                  >
                    {(reserve?.withdrawal_rails ?? [{ rail: 'base-usdc', name: 'Base', enabled: true }]).map((r) => (
                      <option key={r.rail} value={r.rail} disabled={!r.enabled}>
                        {r.name} {!r.enabled ? '(CCTP off)' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs">
                  <span className="mb-1 block text-zinc-400">Mode</span>
                  <select
                    value={wMode}
                    onChange={(e) => setWMode(e.target.value as 'relay' | 'self')}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs"
                  >
                    <option value="relay">relay (stateless D1 relayer)</option>
                    <option value="self">self (EIP-712 escape voucher)</option>
                  </select>
                </label>
                {wRail !== 'base-usdc' && (
                  <label className="text-xs">
                    <span className="mb-1 block text-zinc-400">CCTP Speed</span>
                    <select
                      value={wSpeed}
                      onChange={(e) => setWSpeed(e.target.value as CctpSpeed)}
                      className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs"
                    >
                      <option value="standard">standard (0 bps, ~15m)</option>
                      <option value="fast">fast (~20s, bps fee)</option>
                    </select>
                  </label>
                )}
                <label className="text-xs">
                  <span className="mb-1 block text-zinc-400">Amount (USDC)</span>
                  <input
                    value={wAmountUsd}
                    onChange={(e) => setWAmountUsd(e.target.value)}
                    required
                    placeholder="10.00"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs font-mono"
                  />
                </label>
                <label className="text-xs sm:col-span-2 lg:col-span-1">
                  <span className="mb-1 block text-zinc-400">Recipient 0x Address</span>
                  <input
                    value={wRecipient}
                    onChange={(e) => setWRecipient(e.target.value)}
                    required
                    placeholder="0x..."
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs font-mono"
                  />
                </label>
              </div>

              {wQuote && (
                <div className="mt-3 rounded-lg border border-blue-500/30 bg-blue-500/10 p-3 text-xs text-blue-200">
                  {wQuote.delivery === 'relayer' ? (
                    <>
                      Circle CCTP v2 Quote (Standard · Self-Relayed) · Fee: <strong>$0.00</strong> (0 bps, exact receive) ·
                      Guaranteed receive: <strong>{formatUsdc(wQuote.estimated_receive_usdc_raw)}</strong> (
                      {wQuote.estimated_seconds >= 60 ? `~${Math.round(wQuote.estimated_seconds / 60)}m` : `~${wQuote.estimated_seconds}s`})
                    </>
                  ) : (
                    <>
                      Circle CCTP v2 Quote ({wQuote.speed === 'fast' ? 'Fast' : 'Standard'}) · Protocol fee: {wQuote.protocol_fee_bps} bps ({formatUsdc(wQuote.protocol_fee_usdc_raw)}) ·
                      Forwarding fee: {formatUsdc(wQuote.forward_fee_usdc_raw)} ·
                      Estimated receive: <strong>{formatUsdc(wQuote.estimated_receive_usdc_raw)}</strong> (
                      {wQuote.estimated_seconds >= 60 ? `~${Math.round(wQuote.estimated_seconds / 60)}m` : `~${wQuote.estimated_seconds}s`})
                    </>
                  )}
                </div>
              )}

              {wError && <p className="mt-3 text-xs text-rose-400">{wError}</p>}

              <div className="mt-4 flex justify-end">
                <button
                  type="submit"
                  disabled={wLoading}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {wLoading ? 'Submitting…' : 'Create Withdrawal'}
                </button>
              </div>
            </form>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-sm font-semibold">Recent Withdrawals</h3>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => void handleTickRelayer()}
                    className="inline-flex items-center gap-1 rounded border border-blue-500/40 bg-blue-500/10 px-2.5 py-1 text-xs text-blue-200 hover:bg-blue-500/20"
                  >
                    <RefreshCw className="h-3 w-3" /> Advance Queue
                  </button>
                  <button
                    onClick={() => void loadWithdrawals()}
                    className="inline-flex items-center gap-1 rounded border border-zinc-800 px-2.5 py-1 text-xs hover:bg-zinc-800"
                  >
                    <RefreshCw className="h-3 w-3" /> Reload
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-zinc-800 text-zinc-400">
                    <tr>
                      <th className="py-2 pr-3">ID</th>
                      <th className="py-2 pr-3">Rail / Mode</th>
                      <th className="py-2 pr-3">Recipient</th>
                      <th className="py-2 pr-3">Amount</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Base Tx</th>
                      <th className="py-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {withdrawals.map((w) => (
                      <tr key={w.id}>
                        <td className="py-2 pr-3 font-mono">
                          {w.id}
                          {w.kind === "rebalance" && (
                            <span className="ml-1.5 rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 font-sans text-[10px] text-cyan-300">
                              rebalance
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-3">{w.rail} · {w.mode}</td>
                        <td className="py-2 pr-3 font-mono">{shortHex(w.recipient)}</td>
                        <td className="py-2 pr-3 font-mono">{formatUsdc(w.amount_usdc_raw)}</td>
                        <td className="py-2 pr-3"><StatusPill status={w.status} forwardState={w.cctp_forward_state} /></td>
                        <td className="py-2 pr-3 font-mono">{shortHex(w.tx_hash)}</td>
                        <td className="flex items-center gap-2 py-2">
                          <button
                            onClick={() => setVoucherModal(w)}
                            className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] hover:bg-zinc-800"
                          >
                            Voucher
                          </button>
                          {w.status !== 'confirmed' && (
                            <button
                              onClick={() => void handleRefreshWithdrawal(w.id)}
                              className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] hover:bg-zinc-800"
                            >
                              Refresh
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {withdrawals.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-6 text-center text-zinc-500">
                          {apiKey ? 'No withdrawals yet.' : 'Enter your API_KEY above to inspect withdrawals.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {tab === 'quickstart' && (
          <div className="space-y-6">
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
              <h2 className="text-base font-semibold">0. Before You Deploy (2 Role-Separated Wallets + Cloudflare cf CLI)</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Never reuse one key for signing withdrawals and paying gas. BaseVault isolates authority and gas sponsorship into two dedicated wallets:
              </p>
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-zinc-100">Cashier Signer (WITHDRAW_SIGNER_KEY)</h3>
                    <span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                      0 ETH · High Risk
                    </span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-zinc-300">
                    Off-chain EIP-712 voucher signer only — <strong>needs 0 ETH</strong> and never submits transactions.
                    Controls hot-vault outflows and can be rotated zero-downtime anytime via <code className="text-zinc-100">pnpm rotate-signer</code> without changing deposit addresses. Pair with optional cold <code className="text-zinc-100">AUTHORITY_ADDRESS</code> + <code className="text-zinc-100">COLD_TREASURY_ADDRESS</code> to cap hot-pool blast radius.
                  </p>
                </div>
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-zinc-100">Gas Sponsor Relayer (RELAYER_ETH_KEY)</h3>
                    <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                      Small Gas · Low Risk
                    </span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-zinc-300">
                    Holds <strong>zero contract privileges</strong>. Fund only with tiny native gas (~$2–$5 ETH on Base; ~$1–$2 per spoke chain).
                    Loss is capped at that gas balance and it can be hot-swapped anytime via <code className="text-zinc-100">cf workers secrets update</code>.
                  </p>
                </div>
              </div>
              <p className="mt-3 text-xs text-zinc-400">
                Everything else (Cloudflare login, D1 creation & migration, contract deploy/resume, and secret upload) is handled automatically by <code className="text-zinc-200">pnpm launch</code>.
              </p>
            </section>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
              <h2 className="text-base font-semibold">1. One-Command Deploy (pnpm launch)</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Auto-handles Cloudflare login, gas pre-flight check, 3-contract deploy/resume, D1 creation + migration, build, and secret upload in one shot.
              </p>
              <pre className="mt-3 overflow-x-auto rounded-lg bg-zinc-950 p-4 text-xs text-zinc-200">{`git clone https://github.com/zccz14/BaseVault.git
cd BaseVault && pnpm install

# Pass your 2 wallets (or put them in .env) and deploy everything in ONE command:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch

# Base-only mainnet or Base Sepolia testnet dry-run:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --base-only
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --testnet`}</pre>
            </section>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
              <h2 className="text-base font-semibold">2. Integrate in 3 Calls (Keep Spend Ledger in Your Own DB)</h2>
              <pre className="mt-3 overflow-x-auto rounded-lg bg-zinc-950 p-4 text-xs text-zinc-200">{`# A. Derive a user's unified EVM deposit address (same 0x on Base / Arbitrum / OP / Polygon)
curl -H "Authorization: Bearer $API_KEY" \\
  ${origin}/api/v1/deposits/user_123

# B. Sync monotonic watermarks -> advance your local DB deposit_watermarks in ONE local tx
curl -X POST -H "Authorization: Bearer $API_KEY" \\
  ${origin}/api/v1/deposits/user_123/sync

# C. After debiting your local DB balance + writing withdrawal_id, execute idempotently
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \\
  -d '{"id":"wd-001","rail":"base-usdc","mode":"relay","recipient":"0x...","amount_usdc_raw":5000000}' \\
  ${origin}/api/v1/withdrawals`}</pre>
            </section>
          </div>
        )}
      </main>

      {voucherModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setVoucherModal(null)}
        >
          <div
            className="w-full max-w-xl rounded-xl border border-zinc-800 bg-zinc-900 p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Permanent EIP-712 Escape Voucher ({voucherModal.id})</h3>
              <button onClick={() => setVoucherModal(null)} className="text-xs text-zinc-400 hover:text-white">
                Close
              </button>
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              No deadline. Anyone can submit this voucher directly to BaseVault (or BaseVaultCctpRouter) on Base.
            </p>
            <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-zinc-950 p-3 text-xs text-zinc-200">
              {JSON.stringify(voucherModal.voucher, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

function MetricCard({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
      <div className="text-xs text-zinc-400">{label}</div>
      <div className="mt-1 font-mono text-xl font-semibold text-zinc-100">{value}</div>
      <div className="mt-1 text-[11px] text-zinc-500">{sub}</div>
    </div>
  );
}
