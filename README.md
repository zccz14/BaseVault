# BaseVault

English · [简体中文](./README.zh-CN.md)

**One-command serverless USDC deposit & withdrawal infrastructure for new apps.**

Extracted from production on [Norm](https://github.com/No-Trade-No-Life/norm) (`norm.ntnl.io`) into a standalone, app-agnostic open-source foundation: **3 minimal immutable Solidity contracts** + **1 stateless Cloudflare Worker + 1 D1 database** (zero Durable Objects, zero Cron, zero indexer).

---

## One-Command Deploy (`pnpm up`)

Prepare **2 separate EVM wallets** (just private keys — nothing else to configure):

1. **`WITHDRAW_SIGNER_KEY`** (Cashier wallet) — **0 ETH needed**, signs withdrawals off-chain. *Rotatable zero-downtime anytime via `pnpm rotate-signer`; optionally pair with cold `AUTHORITY_ADDRESS` + `COLD_TREASURY_ADDRESS` / `HOT_FLOAT_MAX_RAW` to cap hot-pool blast radius.*
2. **`RELAYER_ETH_KEY`** (Gas sponsor wallet) — **zero contract privileges**, fund with `~$3` ETH on Base (plus `~$1–$2` native gas on Arbitrum / OP / Polygon if enabling multi-chain deposits). *Low risk, hot-swappable anytime.*

Then run **one command** (requires [Node.js 22+](https://nodejs.org/), [pnpm](https://pnpm.io/), [Foundry](https://book.getfoundry.sh/), and a [Cloudflare](https://dash.cloudflare.com/) account):

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault && pnpm install

# Option A: pass the 2 keys inline (or put them in .env — see .env.example)
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up

# Start Base-only first? Add Arbitrum / OP / Polygon later with zero address changes:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up -- --base-only

# Base Sepolia testnet dry-run:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm up -- --testnet
```

`pnpm up` handles **everything automatically in one resumable run** — no manual `cf d1 create`, no UUID copy-pasting, no separate secret commands:
1. Checks Cloudflare login (auto-opens `cf auth login` if needed).
2. Pre-flight checks native gas balances on every target chain before spending any gas.
3. Deploys (or safely resumes) all 3 immutable contracts via Foundry (`BaseVault`, deterministic cross-chain `BaseVaultDepositRouter`, `BaseVaultCctpRouter`).
4. Auto-finds or creates the Cloudflare D1 database, patches `cloudflare.config.ts`, runs migrations, builds (`cf build`), and deploys the Worker + all secrets atomically (`cf deploy`).
5. Prints your live `API_KEY` and contract addresses at the end.

---

## Integrating Your App (3 HTTP Calls, Zero Distributed Transactions)

BaseVault stores **no user balances and no business spend ledger** — your app keeps its ledger inside its own local DB transaction (`Authorization: Bearer <API_KEY>`, amounts in raw **6-decimal USDC** where `1_000_000 = $1.00`):

```bash
# 1. Give every user one unified EVM deposit address (identical across Base / Arbitrum / OP / Polygon / Eth / Avax)
curl -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42

# 2. Sync monotonic on-chain watermarks -> advance your local DB deposit_watermarks in ONE local tx (exact-once)
curl -X POST -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42/sync

# 3. After debiting your local DB balance + writing withdrawal_id, execute idempotently & poll /refresh until confirmed
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"id":"wd-0196a3f0","rail":"arb-usdc","mode":"relay","recipient":"0x...","amount_usdc_raw":25000000}' \
  https://your-basevault.workers.dev/api/v1/withdrawals

curl -X POST -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/withdrawals/wd-0196a3f0/refresh
```

---

## What's Inside (Read Afterwards When You Want the Details)

- **One Deposit Address Across All EVM Chains** — `BaseVaultDepositRouter` deploys deterministically via Nick's Factory (`CREATE2`) so every `slot_id` receives the exact same keyless `0x...` address across Base, Arbitrum, OP Mainnet, Polygon, Ethereum, and Avalanche.
- **Zero Indexer / Zero Cron / Zero Durable Objects** — Monotonic watermarks verify deposits in one `eth_call` per chain; stateless D1 short leases serialize nonces; downstream callers advance withdrawals via `/refresh` or `/relayer/tick`.
- **Unified Base Liquidity + 0 bps CCTP Sweeps** — Spoke chains sweep back to Base via Circle **CCTP v2 Standard Transfer (`maxFee = 0`)**; cross-chain withdrawals use **CCTP v2 + Forwarding Service** with zero destination gas ops.
- **Zero-Downtime Signer Rotation + Hot/Cold Float Cap** — Rotate `BaseVault.signer` gaslessly via `pnpm rotate-signer` without changing deposit addresses or redeploying routers, and optionally cap Base hot exposure with automatic draining into a public cold wallet/Safe (`COLD_TREASURY_ADDRESS`).
- **Permanent Escape Vouchers + Public Proof of Reserves** — Every withdrawal issues a no-deadline EIP-712 voucher for permissionless self-claim, and the embedded React Web Console exposes live hot + cold on-chain reserve checks.

### Local Verification (Includes Real Anvil E2E)

```bash
pnpm check   # 19 Foundry tests + TypeScript + Vitest real-Anvil E2E + cf build
```

### Documentation

- [`docs/deploy.md`](docs/deploy.md) — Wallet risk isolation details, adding new EVM chains later, key rotation, manual deploy, and GitHub Actions CI/CD.
- [`docs/architecture.md`](docs/architecture.md) — Trust boundary (`WITHDRAW_SIGNER_KEY` explicit exception & impossible trilemma), contract invariants, and CCTP v2 flows.
- [`docs/api.md`](docs/api.md) — Full HTTP API reference, error codes, and HMAC-SHA256 webhook verification.

## License

[MIT](LICENSE)
