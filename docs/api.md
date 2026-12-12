# HTTP API & Webhook Reference

All amounts are **integer raw USDC units (6 decimals)**: `1_000_000 = $1.00`.

Authenticated endpoints require:

```http
Authorization: Bearer <API_KEY>
```

---

## Public Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/v1/health` | Service health & feature flags |
| `GET` | `/api/v1/rails` | Enabled deposit & withdrawal rails |
| `GET` | `/api/v1/reserve` | Public proof-of-reserves snapshot, live `BaseVault` & cold-treasury USDC balances, active on-chain `signer`/`authority`, and recent CCTP sweeps |
| `GET` | `/api/v1/cctp/quote?rail=arb-usdc&amount_usdc_raw=10000000` | Live Circle CCTP v2 + Forwarding fee quote (0% markup) |

---

## Authenticated Endpoints

### `GET /api/v1/deposits/:slotId`
Derives the deterministic unified EVM deposit address offline (0 RPC calls) and returns the last observed per-chain watermarks.

- `slotId` can be any 1–256 character app identifier (UUID, user ID, email, etc.), or an explicit `0x` 32-byte hex salt.

### `POST /api/v1/deposits/:slotId/sync`
Issues one parallel `eth_call` (`depositState(slot)`) per enabled deposit rail, updates `deposit_slots` only when state changes, triggers async background sweeps if any rail exceeds `AUTO_SWEEP_THRESHOLD_RAW`, and returns:

```json
{
  "slot_id": "user_42",
  "slot_hex": "0x...",
  "deposit_address": "0x...",
  "total_cumulative_usdc_raw": 25000000,
  "total_swept_usdc_raw": 0,
  "total_unswept_usdc_raw": 25000000,
  "total_observed_delta_raw": 25000000,
  "rails": [
    {
      "rail": "base-usdc",
      "cumulative_usdc_raw": 25000000,
      "swept_usdc_raw": 0,
      "unswept_usdc_raw": 25000000,
      "observed_delta_raw": 25000000,
      "error": null
    }
  ],
  "sweep_rails": []
}
```

### `POST /api/v1/withdrawals`
Idempotently issues a permanent EIP-712 withdrawal voucher keyed by `id`.

Request body:

```json
{
  "id": "wd-unique-order-id",
  "rail": "base-usdc",
  "mode": "relay",
  "recipient": "0x...",
  "amount_usdc_raw": 10000000
}
```

- `rail`: `base-usdc` (default), `arb-usdc`, `op-usdc`, `polygon-usdc`, `eth-usdc`, `avax-usdc`
- `mode`: `"relay"` (default — stateless D1 relayer attempts one non-blocking broadcast & sweeps if needed; poll `/refresh` to confirm) or `"self"` (returns voucher JSON for user self-claim)
- Re-sending the same `id` with identical fields returns `200 OK` with `idempotent_replay: true` and the exact same voucher.
- Re-sending the same `id` with different fields returns `409 idempotency_conflict`.

### `GET /api/v1/withdrawals` / `GET /api/v1/withdrawals/:id`
List recent withdrawals (`?limit=50`) or fetch a single withdrawal and its permanent `voucher` payload.

### `POST /api/v1/withdrawals/:id/refresh`
Pull-driven state machine step for one withdrawal: broadcasts if `pending`, checks on-chain receipt (or Circle Iris forwarding status for CCTP withdrawals) if `submitted`, and transitions to `confirmed` (emitting webhook if configured). Downstream withdrawal UIs or backends poll this every 3–5s until `confirmed`.

### `POST /api/v1/withdrawals/resign-pending`
After rotating `BaseVault.signer` via `pnpm rotate-signer` and deploying the new `WITHDRAW_SIGNER_KEY`, verifies the Worker key matches live on-chain `BaseVault.signer()` and re-signs any unbroadcast `pending` or `self_claim` withdrawal vouchers so in-flight withdrawals settle with zero user impact.

### `POST /api/v1/treasury/rebalance`
Checks live Base hot exposure (`BaseVault USDC + Base unswept deposit slots`) against `HOT_FLOAT_MAX_RAW`. When exceeded, atomically sweeps & drains the excess down to `HOT_FLOAT_TARGET_RAW` into `COLD_TREASURY_ADDRESS` as a `kind = "rebalance"` withdrawal (excluded from user outflow so reserve conservation delta remains `0`). Also triggered automatically on deposit syncs and `POST /api/v1/relayer/tick` when configured.

### `GET /api/v1/relayer/status` / `POST /api/v1/relayer/tick` / `POST /api/v1/relayer/sweep`
- `GET /api/v1/relayer/status`: inspect the permissionless relayer address, per-chain native gas balances, and D1-stored nonces.
- `POST /api/v1/relayer/tick`: batch-advance up to 10 in-flight `cctp_sweeps` and 10 active `relay` withdrawals on demand (no background Durable Object or Cron needed).
- `POST /api/v1/relayer/sweep`: manually trigger `sweepBatch` for `{ "rail": "arb-usdc" }` (defaults to `base-usdc`).

---

## Webhooks (Optional)

Set `WEBHOOK_URL` in `cloudflare.config.ts` and `WEBHOOK_SECRET` via `cf workers secrets update WEBHOOK_SECRET --worker basevault --type secret_text --text "..."` (or `--secrets-file`).

Events:
- `deposit.synced` — emitted when `/deposits/:slotId/sync` observes positive new inflow (`total_observed_delta_raw > 0`)
- `withdrawal.confirmed` — emitted when a relayed Base or CCTP destination withdrawal confirms
- `withdrawal.forward_failed` — emitted if Circle Forwarding Service reports `FAILED` (user can still self-claim via Iris attestation)
- `treasury.rebalanced` — emitted when hot/cold float rebalance drains excess USDC into `COLD_TREASURY_ADDRESS`

Verification:
Header `X-BaseVault-Signature: t=<unix_ts>,v1=<hex_hmac_sha256>` where the signed payload is `${timestamp}.${rawBody}`.
