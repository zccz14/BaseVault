import { Hono } from 'hono';
import { listPublicWithdrawalRails } from './cctp';
import { vaultConfig, type Env } from './env';
import { EvmRpcClient } from './evm';
import { HttpError, fail, requireApiKey } from './http';
import { nowSeconds } from './ids';
import { errorSummary, logError } from './log';
import { rebalanceHotFloat, resignPendingWithdrawals } from './treasury';
import {
  buildVoucherPayload,
  createWithdrawal,
  dispatchRelayerSweep,
  dispatchRelayerTick,
  fetchRelayerStatus,
  getDepositSlotView,
  getReserveSnapshot,
  getWithdrawal,
  listRecentCctpSweeps,
  listWithdrawals,
  quoteCctpWithdrawal,
  refreshWithdrawal,
  syncDepositSlot,
} from './vault';
import { emitWebhook } from './webhook';

function safeWaitUntil(
  c: { executionCtx: { waitUntil(p: Promise<unknown>): void } },
  task: () => Promise<unknown>,
): void {
  let ctx: { waitUntil(p: Promise<unknown>): void };
  try {
    ctx = c.executionCtx;
  } catch {
    // Non-Worker runtimes (e.g. unit tests calling app.request directly) have no executionCtx.
    return;
  }
  ctx.waitUntil(task());
}

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
  }
  logError('unhandled_api_error', err, { path: c.req.path, method: c.req.method });
  return c.json({ error: { code: 'internal_error', message: errorSummary(err) } }, 500);
});

app.get('/api/v1/health', (c) => {
  const cfg = vaultConfig(c.env);
  return c.json({
    ok: true,
    enabled: cfg.enabled,
    chain_id: Number(cfg.chainId),
    withdraw_signing_enabled: cfg.withdrawSigningEnabled,
    relay_enabled: cfg.relayEnabled,
    cctp_enabled: cfg.cctpEnabled,
    hot_cold_cap_enabled: cfg.hotColdCapEnabled,
    timestamp: nowSeconds(),
  });
});

app.get('/api/v1/rails', (c) => {
  const cfg = vaultConfig(c.env);
  return c.json({
    deposit_rails: cfg.depositRails.map((r) => ({
      rail: r.rail,
      name: r.name,
      short_name: r.shortName,
      chain_id: Number(r.chainId),
      cctp_domain: r.cctpDomain,
      usdc_address: r.usdcAddress,
      explorer_url: r.explorerUrl,
      is_base: r.isBase,
    })),
    withdrawal_rails: listPublicWithdrawalRails(cfg),
  });
});

app.get('/api/v1/reserve', async (c) => {
  const cfg = vaultConfig(c.env);
  const rpc = cfg.enabled && cfg.vaultAddress ? new EvmRpcClient(cfg.rpcUrls) : null;
  const [reserve, recentCctpSweeps, vaultUsdcRaw, coldUsdcRaw, onchainSigner, onchainAuthority] = await Promise.all([
    getReserveSnapshot(c.env),
    listRecentCctpSweeps(c.env, 15),
    rpc ? rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress!, 'latest').catch(() => null) : Promise.resolve(null),
    rpc && cfg.coldTreasuryAddress
      ? rpc.getErc20Balance(cfg.usdcAddress, cfg.coldTreasuryAddress, 'latest').catch(() => null)
      : Promise.resolve(null),
    rpc ? rpc.getVaultSigner(cfg.vaultAddress!).catch(() => null) : Promise.resolve(null),
    rpc ? rpc.getVaultAuthority(cfg.vaultAddress!).catch(() => null) : Promise.resolve(null),
  ]);

  const onchainTotalRaw =
    vaultUsdcRaw !== null
      ? Number(vaultUsdcRaw) +
        reserve.total_unswept_usdc_raw +
        reserve.in_flight_cctp_usdc_raw +
        (coldUsdcRaw !== null ? Number(coldUsdcRaw) : 0)
      : null;

  const hotExposureRaw = vaultUsdcRaw !== null ? Number(vaultUsdcRaw) + reserve.base_unswept_usdc_raw : null;

  return c.json(
    {
      enabled: cfg.enabled,
      chain_id: Number(cfg.chainId),
      usdc_address: cfg.usdcAddress,
      vault_address: cfg.vaultAddress,
      deposit_router_address: cfg.depositRouterAddress,
      deposit_sweeper_init_code_hash: cfg.depositSweeperInitCodeHash,
      signer_address: onchainSigner ?? cfg.signerAddress,
      authority_address: onchainAuthority,
      explorer_url: cfg.explorerUrl,
      withdraw_signing_enabled: cfg.withdrawSigningEnabled,
      relay_enabled: cfg.relayEnabled,
      cctp_enabled: cfg.cctpEnabled,
      cctp_router_address: cfg.cctpRouterAddress,
      cctp_token_messenger_address: cfg.cctpTokenMessengerAddress,
      hot_cold_cap_enabled: cfg.hotColdCapEnabled,
      cold_treasury_address: cfg.coldTreasuryAddress,
      hot_float_max_raw: cfg.hotFloatMaxRaw !== null ? Number(cfg.hotFloatMaxRaw) : null,
      hot_float_target_raw: cfg.hotFloatTargetRaw !== null ? Number(cfg.hotFloatTargetRaw) : null,
      deposit_rails: cfg.depositRails.map((r) => ({
        rail: r.rail,
        name: r.name,
        short_name: r.shortName,
        chain_id: Number(r.chainId),
        cctp_domain: r.cctpDomain,
        usdc_address: r.usdcAddress,
        explorer_url: r.explorerUrl,
        is_base: r.isBase,
      })),
      withdrawal_rails: listPublicWithdrawalRails(cfg),
      reserve,
      onchain:
        vaultUsdcRaw !== null
          ? {
              vault_usdc_raw: vaultUsdcRaw.toString(),
              cold_usdc_raw: coldUsdcRaw !== null ? coldUsdcRaw.toString() : null,
              hot_exposure_raw: String(hotExposureRaw),
              total_onchain_usdc_raw: String(onchainTotalRaw),
              delta_vs_expected_raw: String((onchainTotalRaw ?? 0) - reserve.expected_onchain_usdc_raw),
              signer_address: onchainSigner,
              authority_address: onchainAuthority,
              checked_at: nowSeconds(),
            }
          : null,
      recent_cctp_sweeps: recentCctpSweeps,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

app.get('/api/v1/cctp/quote', async (c) => {
  const rail = c.req.query('rail');
  const amountRaw = c.req.query('amount_usdc_raw');
  const speed = c.req.query('speed');
  const quote = await quoteCctpWithdrawal(c.env, {
    rail,
    amount_usdc_raw: amountRaw ? Number(amountRaw) : undefined,
    speed,
  });
  return c.json(quote, 200, { 'Cache-Control': 'no-store' });
});

const authed = new Hono<{ Bindings: Env }>();

authed.use('*', async (c, next) => {
  requireApiKey(c.req.header('Authorization'), c.env.API_KEY);
  await next();
});

authed.get('/deposits/:slotId', async (c) => {
  const view = await getDepositSlotView(c.env, c.req.param('slotId'));
  return c.json(view);
});

authed.post('/deposits/:slotId/sync', async (c) => {
  const cfg = vaultConfig(c.env);
  const result = await syncDepositSlot(c.env, c.req.param('slotId'));
  for (const rail of result.sweep_rails) {
    safeWaitUntil(c, () => dispatchRelayerSweep(c.env, rail));
  }
  if (cfg.hotColdCapEnabled && result.total_observed_delta_raw > 0) {
    safeWaitUntil(c, () => rebalanceHotFloat(c.env));
  }
  if (result.total_observed_delta_raw > 0) {
    safeWaitUntil(c, () =>
      emitWebhook(c.env, 'deposit.synced', {
        slot_id: result.slot_id,
        deposit_address: result.deposit_address,
        total_cumulative_usdc_raw: result.total_cumulative_usdc_raw,
        total_observed_delta_raw: result.total_observed_delta_raw,
        rails: result.rails.map((r) => ({
          rail: r.rail,
          cumulative_usdc_raw: r.cumulative_usdc_raw,
          observed_delta_raw: r.observed_delta_raw,
        })),
      }),
    );
  }
  return c.json(result);
});

authed.get('/withdrawals', async (c) => {
  const cfg = vaultConfig(c.env);
  const limitParam = Number(c.req.query('limit') ?? '50');
  const rows = await listWithdrawals(c.env, Number.isFinite(limitParam) ? limitParam : 50);
  return c.json({
    withdrawals: rows.map((row) => ({ ...row, voucher: buildVoucherPayload(cfg, row) })),
  });
});

authed.post('/withdrawals', async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    id?: unknown;
    rail?: unknown;
    mode?: unknown;
    speed?: unknown;
    recipient?: unknown;
    amount_usdc_raw?: unknown;
  } | null;
  if (!body || typeof body !== 'object') {
    fail(400, 'invalid_body', 'Request body must be a JSON object');
  }
  const cfg = vaultConfig(c.env);
  const { withdrawal, idempotent_replay } = await createWithdrawal(c.env, {
    id: body.id,
    rail: body.rail,
    mode: body.mode,
    speed: body.speed,
    recipient: body.recipient,
    amount_usdc_raw: body.amount_usdc_raw,
  });
  return c.json(
    {
      idempotent_replay,
      withdrawal: { ...withdrawal, voucher: buildVoucherPayload(cfg, withdrawal) },
    },
    idempotent_replay ? 200 : 201,
  );
});

authed.post('/withdrawals/resign-pending', async (c) => {
  const result = await resignPendingWithdrawals(c.env);
  return c.json(result);
});

authed.get('/withdrawals/:id', async (c) => {
  const cfg = vaultConfig(c.env);
  const row = await getWithdrawal(c.env, c.req.param('id'));
  return c.json({ withdrawal: { ...row, voucher: buildVoucherPayload(cfg, row) } });
});

authed.post('/withdrawals/:id/refresh', async (c) => {
  const cfg = vaultConfig(c.env);
  const row = await refreshWithdrawal(c.env, c.req.param('id'));
  return c.json({ withdrawal: { ...row, voucher: buildVoucherPayload(cfg, row) } });
});

authed.post('/treasury/rebalance', async (c) => {
  const result = await rebalanceHotFloat(c.env);
  return c.json(result);
});

authed.get('/relayer/status', async (c) => {
  const status = await fetchRelayerStatus(c.env);
  return c.json(status);
});

authed.post('/relayer/tick', async (c) => {
  const cfg = vaultConfig(c.env);
  const result = await dispatchRelayerTick(c.env);
  const rebalance = cfg.hotColdCapEnabled ? await rebalanceHotFloat(c.env) : null;
  return c.json({ ...result, rebalance });
});

authed.post('/relayer/sweep', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { rail?: unknown };
  const rail = typeof body?.rail === 'string' && body.rail.trim() ? body.rail.trim() : undefined;
  const result = await dispatchRelayerSweep(c.env, rail);
  return c.json(result);
});

app.route('/api/v1', authed);

app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'API route not found' } }, 404));

app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('BaseVault API is running. Build frontend assets to serve the Web Console.', 200);
});

export default app;
