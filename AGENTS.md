# AGENTS.md — AI Agent Guide for Deploying & Integrating BaseVault

This guide is written for coding and operations AI Agents (Claude Code, Cursor, Codex, Cybion, OpenCode) helping a startup app founder deploy and integrate **BaseVault** — a self-hosted, 0% platform-fee USDC deposit and withdrawal rail running on Base + Cloudflare Workers + D1.

---

## 1. Non-Negotiable Security Rules for AI Agents

1. **Never ask for, read, or store cold-wallet private keys.**
   - `AUTHORITY_ADDRESS` (cold signer-rotation authority) and `COLD_TREASURY_ADDRESS` (cold USDC overflow wallet) are **public `0x...` addresses only**.
2. **Never commit secrets or private keys to Git.**
   - `.env`, `.basevault-instances/`, `.basevault-bootstrap.json`, and temporary secrets files must stay gitignored (private keys are never written to disk by `pnpm launch`).
   - Use **2 separate EVM wallets**:
     - `WITHDRAW_SIGNER_KEY` (0 ETH; signs off-chain EIP-712 withdrawal vouchers only).
     - `RELAYER_ETH_KEY` (zero contract privileges; holds only small gas, ~$3 ETH on Base + ~$1–$2 per spoke chain).
3. **If `WITHDRAW_SIGNER_KEY` ever enters your chat context or logs, instruct the founder to rotate it immediately** using `pnpm rotate-signer` (zero downtime, deposit addresses never change, contracts are not redeployed).
4. **Always recommend capping hot-pool risk in production** by configuring `COLD_TREASURY_ADDRESS`, `HOT_FLOAT_MAX_RAW`, and `HOT_FLOAT_TARGET_RAW` (6-decimal USDC integers, `1_000_000 = $1.00`).

---

## 2. Architecture Boundary (Do Not Put Business Balances Inside BaseVault)

BaseVault intentionally stores **no user balances and no business spend ledger**. Integrate it with your app's own database using **3 HTTP calls** (`Authorization: Bearer <API_KEY>`):

| Step | Endpoint | Responsibility in the Host App |
| :--- | :--- | :--- |
| **1. Assign Deposit Address** | `GET /api/v1/deposits/:slotId` | Map each user ID (`slotId`) to one deterministic keyless `0x...` address shared across all enabled EVM chains (0 RPC calls). |
| **2. Credit Deposits (Exact-Once)** | `POST /api/v1/deposits/:slotId/sync` | Read each rail's monotonic `cumulative_usdc_raw`. Inside ONE local DB transaction, compute `delta = cumulative_usdc_raw - last_credited_watermark`, update the local watermark, and credit the user's balance by `delta`. |
| **3. Execute Withdrawals (Idempotent)** | `POST /api/v1/withdrawals` then poll `POST /api/v1/withdrawals/:id/refresh` | Inside ONE local DB transaction, debit the user's balance and insert a unique `withdrawal_id`. Then call `POST /api/v1/withdrawals` with that exact `id` (safe to retry infinitely). Poll `/refresh` (or batch `POST /api/v1/relayer/tick`) until `status === "confirmed"`. |

### Minimal Local DB Schema Pattern (Host App)

```sql
CREATE TABLE user_deposit_watermarks (
  user_id                TEXT NOT NULL,
  rail                   TEXT NOT NULL,
  last_cumulative_raw    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, rail)
);

CREATE TABLE user_withdrawals (
  id                     TEXT PRIMARY KEY, -- pass directly as BaseVault withdrawal `id`
  user_id                TEXT NOT NULL,
  rail                   TEXT NOT NULL,
  recipient              TEXT NOT NULL,
  amount_usdc_raw        INTEGER NOT NULL,
  status                 TEXT NOT NULL,
  tx_hash                TEXT,
  created_at             INTEGER NOT NULL
);
```

---

## 3. Standard Commands

```bash
# 1. Verify everything locally (22 Foundry tests + TypeScript + 19 Vitest real-Anvil E2E tests + cf build)
pnpm check

# 2. Dry-run deployment on Base Sepolia testnet (recommended first step)
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --testnet

# 3. Production deployment — Base mainnet only (add Arbitrum / OP / Polygon later without changing deposit addresses)
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --base-only

# 4. Production deployment — Base mainnet + Arbitrum / OP / Polygon
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch

# 5. Zero-downtime cashier key rotation (does not change deposit addresses or redeploy contracts)
AUTHORITY_KEY=0x... pnpm rotate-signer -- --generate

# 6. Manual hot/cold rebalance check (also runs automatically on deposit sync and /relayer/tick when configured)
curl -X POST -H "Authorization: Bearer $API_KEY" https://<worker-url>/api/v1/treasury/rebalance

# 7. Public proof-of-reserves check (verifies hot + cold on-chain USDC vs net observed deposits)
curl https://<worker-url>/api/v1/reserve
```

---

## 4. Key Files to Inspect Before Editing

- Contracts: `contracts/src/BaseVault.sol`, `contracts/src/BaseVaultDepositRouter.sol`, `contracts/src/BaseVaultCctpRouter.sol`
- Worker API & settlement: `src/index.ts`, `src/vault.ts`, `src/relayer.ts`, `src/treasury.ts`, `src/env.ts`
- D1 schema: `migrations/0001_init.sql`
- Deployment & rotation scripts: `scripts/bootstrap.mjs`, `scripts/rotate-signer.mjs`
- Full references: `docs/api.md`, `docs/deploy.md`, `docs/architecture.md`
