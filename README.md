# BaseVault

English · [简体中文](./README.zh-CN.md)

**One-command serverless USDC deposit & withdrawal infrastructure for new apps.**

Extracted from production on [Norm](https://github.com/No-Trade-No-Life/norm) (`norm.ntnl.io`) into a standalone, app-agnostic open-source foundation.

Deploy **3 minimal immutable contracts** + **1 stateless Cloudflare Worker + 1 D1 database (zero Durable Objects, zero Cron)** and give any new app (AI SaaS, exchange, prediction market, game, creator platform, API gateway) complete multi-chain native USDC rails in minutes:

- **One Deposit Address Across All EVM Chains** — `BaseVaultDepositRouter` deploys deterministically via Nick's Factory (`CREATE2`) so every `slot_id` receives the **exact same keyless `0x...` address** on Base, Arbitrum, OP Mainnet, Polygon, Ethereum, and Avalanche. Exchange withdrawals work directly; adding new chains later never changes existing addresses.
- **Zero Indexer / Zero Cron Polling** — Monotonic watermarks (`cumulative = totalDeposited[slot] + USDC.balanceOf(addr)`) let the Worker verify deposits in **one `eth_call` per chain**. No 24/7 block scanner, no txHash submission UX, no missed events.
- **Unified Base Liquidity + 0 bps Cross-Chain Sweeps** — All funds converge into one immutable `BaseVault` on Base. Spoke chains (Arbitrum / OP / Polygon) sweep back to Base via **Circle CCTP v2 Standard Transfer (`maxFee = 0`)** — 100.000000% lands in `BaseVault` with zero bridge slippage and zero multi-chain liquidity fragmentation.
- **Cross-Chain Withdrawals Without Destination Gas Ops** — `BaseVaultCctpRouter` burns from Base via **Circle CCTP v2 + Forwarding Service** to mint native USDC on Arbitrum, OP, Polygon, Ethereum, and Avalanche automatically.
- **Stateless D1 Relayer + Permanent Escape Vouchers (Zero DO, Zero Cron)** — Per-chain short lease locks & nonce tracking live directly in D1 (`relayer_chains`). `POST /api/v1/withdrawals` attempts one non-blocking broadcast (bundling `sweepAndWithdraw` when Base cash is low), and downstream callers advance finality via `POST /api/v1/withdrawals/:id/refresh` or `POST /api/v1/relayer/tick`. Every withdrawal also issues a **no-deadline EIP-712 voucher** for permissionless on-chain self-claim.
- **Clean Boundary: Your Spend Ledger Stays in Your App** — BaseVault intentionally stores **no user balances, no business spend ledger, and no per-user withdrawal limits**. Debiting a user happens inside your app's own local DB transaction alongside your order/usage write — zero distributed transactions.
- **Public Proof of Reserves + Embedded Web Console** — Ships with a single-origin React/Tailwind Web GUI exposing live on-chain reserve checks, deposit slot testing (with QR code), withdrawal & CCTP quoting console, and integration snippets.

---

## Architecture at a Glance

```text
Your App (any language / any DB)                 BaseVault (1 Stateless Worker + D1, zero DO/Cron)
────────────────────────────────                 ────────────────────────────────────────────────
• Owns user balances & spend ledger              • 3 minimal immutable Solidity contracts (~390 LOC)
• Local DB tx: debit + write withdrawal_id  ───▶ • POST /api/v1/withdrawals (idempotent by `id`)
• Local DB tx: advance deposit watermark   ◀─── • POST /api/v1/deposits/:slotId/sync (eth_call)
• Optional: receive HMAC-SHA256 webhooks   ◀─── • Pull-driven Relayer: sweepAndWithdraw + CCTP v2
```

### Three Orthogonal Contracts (`contracts/src/`)

| Contract | Role | Admin / Upgrade / Pause |
| :--- | :--- | :---: |
| [`BaseVault.sol`](contracts/src/BaseVault.sol) | Base native USDC liquidity pool; releases funds only against `SIGNER` EIP-712 vouchers (`used[withdrawId]`) | **None** (`immutable`) |
| [`BaseVaultDepositRouter.sol`](contracts/src/BaseVaultDepositRouter.sol) | Deterministic `CREATE2` multi-chain deposit addresses (`UniversalSweeper`), monotonic `depositState`, hub `sweepAndWithdraw`, spoke 0-fee CCTP Standard sweeps | **None** (`immutable`) |
| [`BaseVaultCctpRouter.sol`](contracts/src/BaseVaultCctpRouter.sol) | Base → Arbitrum / OP / Polygon / Ethereum / Avalanche CCTP v2 + Forwarding withdrawals, parameter commitment anti-frontrun & anti-griefing | **None** (`immutable`) |

---

## What You Need Before Deploying

Before going live (or running a Base Sepolia testnet dry-run), prepare the following four items:

### 1. Two Strictly Role-Separated EVM Wallets

Never use the same private key for signing withdrawals and paying gas. BaseVault separates them by design:

| Wallet / Secret | On-Chain Role | Gas Needed | Risk Level & Operational Posture |
| :--- | :--- | :---: | :--- |
| **Cashier / Treasury Signer**<br>`WITHDRAW_SIGNER_KEY` → immutable `BaseVault.SIGNER` | Off-chain EIP-712 voucher signer only (never submits transactions) | **0 ETH**<br>*(never fund it)* | **HIGH RISK** — Controls 100% of vault outflows and is **immutable** on-chain (rotating requires deploying a new `BaseVault`). Back up securely offline, keep strictly isolated, and never reuse for any other purpose. |
| **Gas Sponsor Relayer**<br>`RELAYER_ETH_KEY` → Stateless Relayer | Permissionless tx broadcaster (`withdraw`, `sweepBatch`, `sweepAndWithdraw`, `receiveMessage`) | **Small gas only**<br>Base: `~$2–$5` ETH<br>Each spoke chain (optional): `~$1–$2` native gas | **LOW RISK** — Holds **zero contract privileges** (cannot mint vouchers or redirect recipients). If lost or leaked, worst-case loss is strictly capped at the small gas balance inside the wallet, and you can hot-swap it anytime via `cf workers secrets update`. |

> **Tip:** `pnpm bootstrap -- --generate-keys-only` generates both wallets locally into `.basevault-bootstrap.json` (gitignored, `0600`). You can also optionally pass a separate one-time `DEPLOYER_KEY` for deploying the 3 contracts (none of the contracts grant `msg.sender` any admin privilege, so reusing `RELAYER_ETH_KEY` to deploy is also safe).

### 2. Cloudflare Account + `cf` CLI + D1 Database

- A [Cloudflare](https://dash.cloudflare.com/) account (Workers + D1 — works even on the Free plan, no Durable Objects or Cron required).
- Authenticate the official Cloudflare CLI (`cf`):
  ```bash
  pnpm exec cf auth login
  ```
  *(For CI/CD via GitHub Actions, configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as repository secrets instead.)*
- Create one D1 database and note its UUID:
  ```bash
  pnpm exec cf d1 create --name basevault
  ```

### 3. Local Toolchain

- [Node.js 22+](https://nodejs.org/) (Node 24 recommended), [pnpm](https://pnpm.io/)
- [Foundry](https://book.getfoundry.sh/) (`forge`, `cast`, `anvil`)

### 4. *(Optional)* App Integration Settings

- Decide where your app backend stores `API_KEY` (generated during bootstrap) and whether you want async webhooks (`WEBHOOK_URL` in `cloudflare.config.ts` + `WEBHOOK_SECRET`).

---

## Quickstart (5 Minutes)

### 1. Clone, Install & Run Full Local Verification (Includes Real Anvil E2E)

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault
pnpm install
pnpm check
```

`pnpm check` runs:
1. `forge test` — 19 Foundry tests covering all 3 contracts, low-`s` malleability, deterministic cross-chain `CREATE2`, atomic `sweepAndWithdraw`, and CCTP anti-griefing.
2. `tsc --noEmit` — Worker + Web Console strict TypeScript checks.
3. `vitest run` — unit tests + full on-chain E2E test spinning up a real local `anvil` node (`CREATE2 deposit → watermark sync → D1-leased atomic sweepAndWithdraw + async pull-driven tick → idempotency → self-claim escape → reserve conservation check`).
4. `cf build` — builds both the Cloudflare Worker bundle and the embedded Web Console via `@cloudflare/vite-plugin`.

### 2. One-Command Bootstrap (Testnet or Mainnet)

```bash
# Step A: generate role-separated keys locally (.basevault-bootstrap.json, gitignored)
pnpm bootstrap -- --generate-keys-only

# Step B: prepare Cloudflare D1 & fund RELAYER_ETH_ADDRESS (NOT WITHDRAW_SIGNER_ADDRESS!)
pnpm exec cf auth login
pnpm exec cf d1 create --name basevault   # copy the returned database UUID
#   - Base Sepolia: send free testnet ETH to RELAYER_ETH_ADDRESS from a Base Sepolia faucet
#   - Mainnet: send ~$3 ETH on Base (plus ~$1-$2 ETH/POL on Arbitrum, OP, Polygon if enabling multi-chain deposits)
#   - Keep WITHDRAW_SIGNER_ADDRESS at 0 ETH and back up WITHDRAW_SIGNER_KEY offline!

# Step C: deploy contracts + patch cloudflare.config.ts + migrate D1 + deploy Worker & secrets via `cf`
pnpm bootstrap -- --network base-sepolia --d1-id <YOUR_D1_UUID>
# or mainnet:
pnpm bootstrap -- --network mainnet --d1-id <YOUR_D1_UUID>
# or start Base-only and add Arbitrum / OP / Polygon later with zero address changes:
pnpm bootstrap -- --network mainnet --base-only --d1-id <YOUR_D1_UUID>
```

---

## Integrating Your App (Zero Distributed Transactions)

BaseVault exposes **3 primitives** over HTTP (`Authorization: Bearer <API_KEY>`), denominated in raw **6-decimal USDC integers** (`1_000_000 = $1.00`):

### 1. Give Every User One Unified EVM Deposit Address

```bash
curl -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42
```

Returns `{ deposit_address: "0x...", rails: [...] }` — identical across Base, Arbitrum, OP, Polygon, Ethereum, and Avalanche.

### 2. Credit Deposits Exactly-Once via Monotonic Watermarks

When a user clicks "Refresh Deposit" (or on a webhook `deposit.synced`), call:

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42/sync
```

Then advance a single watermark row inside **your app's own database transaction**:

```sql
-- Inside your app's local DB transaction:
UPDATE deposit_watermarks
   SET synced_usdc_raw = :cumulative_usdc_raw
 WHERE user_id = :user_id AND rail = :rail AND synced_usdc_raw = :prev_synced;
-- If 1 row updated, credit your app's user balance by (:cumulative_usdc_raw - :prev_synced)!
```

Because `cumulative_usdc_raw` is strictly non-decreasing on-chain, retries and duplicate webhooks can **never** double-credit.

### 3. Execute Withdrawals Idempotently (Outbox Pattern)

1. In **your app's own local DB transaction**: verify & debit the user's balance and record a unique `withdrawal_id` (e.g. UUID).
2. Call BaseVault (safe to retry indefinitely on network errors):

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "wd-0196a3f0-...",
    "rail": "arb-usdc",
    "mode": "relay",
    "recipient": "0x...",
    "amount_usdc_raw": 25000000
  }' \
  https://your-basevault.workers.dev/api/v1/withdrawals
```

The same `id` always maps to the same on-chain `bytes32 withdrawId` (guarded by `BaseVault.used[withdrawId]`), making double-payout cryptographically impossible.

---

## Documentation

- [`docs/architecture.md`](docs/architecture.md) — Trust boundary (`WITHDRAW_SIGNER_KEY` explicit exception & impossible trilemma), contract invariants, and CCTP v2 flows.
- [`docs/api.md`](docs/api.md) — Full HTTP API reference, error codes, and HMAC-SHA256 webhook verification.
- [`docs/deploy.md`](docs/deploy.md) — Pre-deployment checklist, manual & `cf` CLI deployment, Base Sepolia dry-run, adding chains later, and CI/CD operations.

---

## License

[MIT](LICENSE)
