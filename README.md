# BaseVault

English · [简体中文](./README.zh-CN.md) · [AI Agent Guide (`AGENTS.md`)](./AGENTS.md)

**Launch a 0% platform-fee USDC payment rail for your startup app in minutes — deployed by you or your AI Agent.**

**BaseVault** is open-source, self-hosted USDC deposit and withdrawal infrastructure extracted from production on [Norm](https://github.com/No-Trade-No-Life/norm) (`norm.ntnl.io`). It gives any startup app brand global USD-denominated payments using **USDC** (Circle's 1:1 USD-backed stablecoin) settled on **Base** (Coinbase's low-cost Ethereum Layer-2), powered by **3 minimal non-upgradeable Solidity contracts**, **1 stateless Cloudflare Worker**, and **1 Cloudflare D1 SQLite database**.

---

## Why Startup Apps Choose BaseVault (Learn)

Traditional card and payment gateways charge **2.9% + $0.30** per transaction, require multi-week merchant underwriting, restrict countries, and hold rolling reserves. BaseVault replaces middleman rent with open-source infrastructure you own and run on your own Cloudflare account:

| Dimension | Traditional Card / Payment Gateways | **BaseVault (Self-Hosted USDC Rail)** |
| :--- | :--- | :--- |
| **Platform / Merchant Fee** | `2.9% + $0.30` (higher for cross-border) | **`0%` platform fee** (only pennies of L2 gas) |
| **Cross-Chain Consolidation Fee** | N/A | **`0 bps`** via Circle CCTP v2 Standard Transfer |
| **Onboarding & Freeze Risk** | Merchant KYC, country bans, sudden reserve holds | **Permissionless & self-hosted** — your contracts, your keys |
| **Settlement Speed & Chargebacks** | 2–7 business days, chargeback disputes | **Seconds on Base**, final on-chain settlement |
| **Infrastructure Cost** | Fixed SaaS fees + revenue share | **Cloudflare Workers + D1** (starts on free tier, scales to pennies) |
| **Integration Effort** | Complex webhooks, SDK lock-in, reconciliation | **3 HTTP endpoints** — or hand `AGENTS.md` to your AI Agent |

```mermaid
flowchart LR
  User["App User<br/>(Exchange / Wallet on Base, Arb, OP, Polygon, Eth, Avax)"]
  Addr["Single Keyless 0x Deposit Address<br/>(Deterministic CREATE2 via BaseVaultDepositRouter)"]
  Vault["BaseVault on Base<br/>(Hot Float + Optional Cold Treasury Cap)"]
  App["Your Startup App + Local DB<br/>(Balances & Spend Ledger Stay Local)"]
  BV["BaseVault Worker + D1<br/>(3 HTTP Endpoints)"]

  User -- "Send USDC on any supported EVM chain" --> Addr
  Addr -- "0 bps CCTP v2 Standard / Direct Sweep" --> Vault
  App -- "1. GET /deposits/:slotId<br/>2. POST /deposits/:slotId/sync<br/>3. POST /withdrawals" --> BV
  BV -- "Monotonic watermarks & EIP-712 payouts" --> Vault
  Vault -- "Direct Base USDC or CCTP v2 Forwarding" --> User
```

---

## Built for Speed, Control & AI-Agent Teams (Feel)

Every design choice in BaseVault maps directly to a concrete operational outcome for a lean startup team:

- **One Deposit Address Across 6 EVM Chains (`CREATE2`)**
  `BaseVaultDepositRouter` deploys to the exact same address on Base, Arbitrum, OP Mainnet, Polygon, Ethereum, and Avalanche using deterministic deployment (`CREATE2`). Every user gets one permanent keyless `0x...` address across all chains, so users withdrawing USDC from Coinbase, Binance, or any wallet never lose funds by picking the wrong supported network.
- **0 bps Liquidity Consolidation (`CCTP v2`)**
  Incoming USDC on spoke chains sweeps back to `BaseVault` on Base via Circle's Cross-Chain Transfer Protocol (**CCTP v2**) Standard Transfer at `maxFee = 0` (`0%` Circle protocol fee). Outgoing cross-chain withdrawals use CCTP v2 Forwarding Service at pass-through Circle fees (`0%` BaseVault markup) with no destination gas wallets to maintain.
- **3 HTTP Endpoints, Local-Database Accounting**
  BaseVault tracks only deterministic addresses, monotonic deposit watermarks (`totalDeposited + currentBalance`), and idempotent withdrawals keyed by your app's `withdrawal_id`. Your app keeps user balances and spend ledgers inside its own local database transaction — eliminating cross-service distributed transactions.
- **Safe to Operate Alongside AI Agents**
  - **2 Role-Separated Wallets**: `WITHDRAW_SIGNER_KEY` needs **0 ETH** and signs off-chain **EIP-712** withdrawal vouchers; `RELAYER_ETH_KEY` holds **zero contract privileges** and only pays small gas fees (hot-swappable anytime).
  - **Zero-Downtime Key Rotation (`pnpm rotate-signer`)**: If your hot signer key is ever exposed to an AI chat, terminal log, or CI run, rotate `BaseVault.signer` in one gasless transaction without changing a single user deposit address or redeploying any contract.
  - **Cold Authority & Automatic Hot/Cold Float Cap**: Optionally supply a public hardware-wallet or Safe address for `AUTHORITY_ADDRESS` (rotation-only control) and `COLD_TREASURY_ADDRESS` with `HOT_FLOAT_MAX_RAW` / `HOT_FLOAT_TARGET_RAW`. Whenever Base hot exposure exceeds your cap, surplus USDC automatically drains into cold storage — putting a hard dollar ceiling on hot-wallet risk while never placing a cold private key on any server.
- **Verifiable Trust for Your Brand**
  Every withdrawal produces a permanent, no-deadline **EIP-712 escape voucher** that users can submit directly on-chain if your backend is ever offline. The built-in React Web Console publishes a live public **Proof of Reserves** page (`/api/v1/reserve`) reconciling on-chain hot + cold USDC against observed deposits minus user withdrawals.

---

## Start in Minutes (Do)

### Option A — Hand It to Your AI Agent (Recommended)

Already building with **Claude Code, Cursor, Codex, Cybion, or OpenCode**? Paste this prompt into your Agent session — BaseVault ships with [`AGENTS.md`](./AGENTS.md) so your Agent can configure, test, and integrate all 3 endpoints on the first try:

```text
Clone https://github.com/zccz14/BaseVault and read AGENTS.md.
1. Run `pnpm check` to verify contracts, TypeScript, real-Anvil E2E tests, and `cf build`.
2. Add BaseVault USDC deposits and withdrawals to our app using the 3 HTTP endpoints
   (/api/v1/deposits/:slotId, /api/v1/deposits/:slotId/sync, /api/v1/withdrawals + /refresh)
   and keep user balances + deposit watermarks inside our existing local DB transactions.
3. Prepare `.env` from `.env.example` (do NOT ask for or store cold-wallet private keys;
   leave AUTHORITY_ADDRESS and COLD_TREASURY_ADDRESS as public 0x addresses only)
   so I can run `pnpm launch -- --testnet` first and then `pnpm launch` for mainnet.
```

### Option B — Deploy Yourself in One Command (`pnpm launch`)

Prepare **2 separate EVM wallets** (just private keys — nothing else to configure upfront):

1. **`WITHDRAW_SIGNER_KEY`** (Cashier wallet) — **0 ETH needed**, signs withdrawals off-chain. Rotatable anytime via `pnpm rotate-signer`; optionally harden with public cold `AUTHORITY_ADDRESS` and `COLD_TREASURY_ADDRESS` / `HOT_FLOAT_MAX_RAW`.
2. **`RELAYER_ETH_KEY`** (Gas sponsor wallet) — **zero contract privileges**, fund with `~$3` ETH on Base (plus `~$1–$2` native gas on Arbitrum / OP / Polygon if enabling multi-chain deposits). Hot-swappable anytime.

Requires [Node.js 22+](https://nodejs.org/), [pnpm](https://pnpm.io/), [Foundry](https://book.getfoundry.sh/), and a [Cloudflare](https://dash.cloudflare.com/) account:

```bash
git clone https://github.com/zccz14/BaseVault.git
cd BaseVault && pnpm install

# Base Sepolia testnet dry-run (recommended first check):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --testnet

# Base mainnet only (add Arbitrum / OP / Polygon later with zero deposit address changes):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --base-only

# Full mainnet (Base + Arbitrum + OP Mainnet + Polygon):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch
```

`pnpm launch` completes everything in one resumable run: checks Cloudflare authentication (`cf auth login`), verifies gas balances before spending, deploys or resumes all 3 contracts with zero-fork-RPC multi-endpoint failover, stores only public instance metadata under `.basevault-instances/<instance>.json` (never writing plaintext private keys to disk or mutating `cloudflare.config.ts`), provisions & migrates D1, builds (`cf build`), deploys the Worker + secrets atomically (`cf deploy`), and prints your live `API_KEY` and contract addresses. Pass `--instance <name> --domain <host>` to manage multiple isolated instances from one clean clone.

---

## Integrate in 3 HTTP Calls

All endpoints use `Authorization: Bearer <API_KEY>` and integer **6-decimal raw USDC** (`1_000_000 = $1.00`):

```bash
# 1. Derive a user's unified EVM deposit address (identical across all enabled EVM chains)
curl -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42

# 2. Sync monotonic on-chain watermarks -> credit delta inside your local DB transaction
curl -X POST -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/deposits/user_42/sync

# 3. After debiting your local DB balance + storing withdrawal_id, execute idempotently & poll /refresh
curl -X POST -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"id":"wd-0196a3f0","rail":"arb-usdc","mode":"relay","recipient":"0x...","amount_usdc_raw":25000000}' \
  https://your-basevault.workers.dev/api/v1/withdrawals

curl -X POST -H "Authorization: Bearer $API_KEY" \
  https://your-basevault.workers.dev/api/v1/withdrawals/wd-0196a3f0/refresh
```

---

## Verification & Documentation

```bash
pnpm check   # 22 Foundry tests + TypeScript + 19 Vitest real-Anvil E2E tests + cf build
```

- [`AGENTS.md`](./AGENTS.md) — Machine-readable guide for AI Agents deploying and integrating BaseVault safely.
- [`docs/deploy.md`](./docs/deploy.md) — Wallet risk isolation, adding new EVM chains later, zero-downtime `pnpm rotate-signer`, manual deploy, and GitHub Actions CI/CD.
- [`docs/architecture.md`](./docs/architecture.md) — Trust boundary (`WITHDRAW_SIGNER_KEY` explicit exception, hot/cold float cap), contract invariants, and CCTP v2 flows.
- [`docs/api.md`](./docs/api.md) — Complete HTTP API reference, error codes, and HMAC-SHA256 webhook verification.

## License

[MIT](LICENSE)
