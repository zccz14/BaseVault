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
| `GET` | `/api/v1/reserve` | Public proof-of-reserves snapshot, contract addresses, live `BaseVault` USDC balance, and recent CCTP sweeps |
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
- `mode`: `"relay"` (default — RelayerDO auto-broadcasts & sweeps if needed) or `"self"` (returns voucher JSON for user self-claim)
- Re-sending the same `id` with identical fields returns `200 OK` with `idempotent_replay: true` and the exact same voucher.
- Re-sending the same `id` with different fields returns `409 idempotency_conflict`.

### `GET /api/v1/withdrawals` / `GET /api/v1/withdrawals/:id`
List recent withdrawals (`?limit=50`) or fetch a single withdrawal and its permanent `voucher` payload.

### `POST /api/v1/withdrawals/:id/refresh`
Force-checks on-chain finality (or Circle Iris forwarding status for CCTP withdrawals) and wakes `RelayerDO` if pending.

### `GET /api/v1/relayer/status` / `POST /api/v1/relayer/sweep`
Inspect the permissionless relayer's address, per-chain native gas balances, and stored nonces, or manually trigger `sweepBatch` for `{ "rail": "arb-usdc" }`.

---

## Webhooks (Optional)

Set `WEBHOOK_URL` in `cloudflare.config.ts` and `WEBHOOK_SECRET` via `cf workers secrets update WEBHOOK_SECRET --worker basevault --type secret_text --text "..."` (or `--secrets-file`).

Events:
- `deposit.synced` — emitted when `/deposits/:slotId/sync` observes positive new inflow (`total_observed_delta_raw > 0`)
- `withdrawal.confirmed` — emitted when a relayed Base or CCTP destination withdrawal confirms
- `withdrawal.forward_failed` — emitted if Circle Forwarding Service reports `FAILED` (user can still self-claim via Iris attestation)

Verification:
Header `X-BaseVault-Signature: t=<unix_ts>,v1=<hex_hmac_sha256>` where the signed payload is `${timestamp}.${rawBody}`.
