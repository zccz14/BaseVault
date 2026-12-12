# Deployment & Operations Guide

## 1. Fastest Path: One Command (`pnpm launch`)

Prepare 2 separate EVM wallets:
- **`WITHDRAW_SIGNER_KEY`** — Cashier wallet (**0 ETH**, rotatable zero-downtime via `pnpm rotate-signer`, keep offline backup).
- **`RELAYER_ETH_KEY`** — Gas sponsor wallet (**zero contract privileges**, low risk, fund with `~$3` ETH on Base + `~$1–$2` native gas on each enabled spoke chain).

Optional cold-security hardening (public addresses only — **never** put a cold private key on the server):
- **`AUTHORITY_ADDRESS`** — Offline hardware wallet / Safe address that can call `BaseVault.rotateSigner()` (defaults to `WITHDRAW_SIGNER_ADDRESS`).
- **`COLD_TREASURY_ADDRESS`** + **`HOT_FLOAT_MAX_RAW`** + **`HOT_FLOAT_TARGET_RAW`** — Automatically drains excess Base hot float to your cold wallet whenever hot exposure exceeds the cap.

Then run ONE command (inline env vars or `.env` copied from `.env.example`):

```bash
# Mainnet (Base + Arbitrum + OP + Polygon):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch

# Base mainnet only (add Arbitrum / OP / Polygon later without changing deposit addresses):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --base-only

# Base Sepolia testnet dry-run:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... pnpm launch -- --testnet
```

`pnpm launch` automatically checks `cf auth login`, pre-flight checks gas on every target chain, deploys or resumes all 3 contracts via Foundry, finds or creates your Cloudflare D1 database, patches `cloudflare.config.ts` + `package.json`, runs remote D1 migrations, builds (`cf build`), and deploys the Worker + secrets atomically (`cf deploy --prebuilt --secrets-file`).

> **Note:** If you omit `WITHDRAW_SIGNER_KEY` / `RELAYER_ETH_KEY`, `pnpm launch -- --generate-keys-only` can generate fresh wallets locally into `.basevault-bootstrap.json` (gitignored, mode `0600`). You can also set an optional one-time `DEPLOYER_KEY` if you want a separate wallet for contract deployment.

---

## 2. Wallet Risk Isolation Reference

| Wallet / Config | On-Chain Role | Gas Required | Risk Profile & Handling |
| :--- | :--- | :---: | :--- |
| **Cashier / Signer Wallet**<br>`WITHDRAW_SIGNER_KEY` → `BaseVault.signer()` | Off-chain EIP-712 withdrawal voucher signing only; never submits transactions | **0 ETH**<br>*(never fund it)* | **HIGH RISK (Hot Pool Capped)** — Controls hot-vault outflows. Can be rotated zero-downtime anytime via `pnpm rotate-signer` without changing any deposit addresses. Cap 2-second blast radius with `COLD_TREASURY_ADDRESS` + `HOT_FLOAT_MAX_RAW`. |
| **Gas Sponsor Relayer Wallet**<br>`RELAYER_ETH_KEY` → Stateless Relayer | Permissionless tx broadcaster (`withdraw`, `sweepBatch`, `sweepAndWithdraw`, `receiveMessage`, `rotateSignerBySig`) | **Small gas only**<br>Base: `~$2–$5` ETH<br>Each spoke chain: `~$1–$2` native gas | **LOW RISK** — Holds **zero contract privileges** (cannot sign vouchers or alter recipients/amounts). Worst-case loss is capped at the small gas balance inside this wallet; hot-swappable anytime via `cf workers secrets update`. |
| **Optional Cold Authority & Treasury**<br>`AUTHORITY_ADDRESS` / `COLD_TREASURY_ADDRESS` | Rotation-only `BaseVault.authority()` + cold USDC receiver (public addresses only) | **0 ETH on server** | **COLD / OFFLINE** — Never touches Cloudflare. Evicts a compromised hot signer even if leaked to an AI/CI log, and holds surplus USDC outside the hot pool. Top up hot vault anytime via a plain `USDC.transfer(BASE_VAULT, amount)`. |

### Zero-Downtime Cashier Rotation (`pnpm rotate-signer`)

If `WITHDRAW_SIGNER_KEY` is ever exposed (e.g. pasted into an AI chat or CI log) or you want routine key rotation:

```bash
# 2-wallet mode (authority == old signer): atomically swaps BOTH signer & authority in 1 gasless tx
AUTHORITY_KEY=0x<OLD_OR_COLD_AUTHORITY_KEY> pnpm rotate-signer -- --generate

# Or supply an explicit new cashier key + trigger automatic re-signing of pending vouchers:
AUTHORITY_KEY=0x... NEW_WITHDRAW_SIGNER_KEY=0x... BASEVAULT_URL=https://... pnpm rotate-signer
```

- All existing user deposit addresses stay 100% identical.
- `BaseVaultCctpRouter` reads `BaseVault.signer()` dynamically (zero redeployments).
- Any unbroadcast `pending` / `self_claim` vouchers can be re-signed immediately via `POST /api/v1/withdrawals/resign-pending`.

### Hot-Swapping the Gas Sponsor Relayer Key Anytime

```bash
pnpm exec cf workers secrets update RELAYER_ETH_KEY \
  --worker basevault \
  --type secret_text \
  --text "$NEW_RELAYER_ETH_KEY"
```

---

## 3. Adding a New EVM Chain Later

If you launched with `pnpm launch -- --base-only` and later want Arbitrum, OP, Polygon, Ethereum, or Avalanche:

1. Fund `RELAYER_ETH_KEY` with `~$1–$2` native gas on the new chain(s).
2. Re-run `pnpm launch` (it automatically detects `BaseVault` and Base's `DepositRouter` are already deployed, deploys `BaseVaultDepositRouter` to the exact same `CREATE2` address on the new chain(s), updates `DEPOSIT_ENABLED_RAILS`, and redeploys the Worker).

Existing user deposit addresses remain 100% unchanged.

---

## 4. Manual Step-by-Step Deployment (Optional)

```bash
# 1. Authenticate Cloudflare CLI & create a D1 database
pnpm exec cf auth login
pnpm exec cf d1 create --name basevault
# Put the returned UUID into cloudflare.config.ts and package.json

# 2. Deploy BaseVault on Base (AUTHORITY_ADDRESS defaults to WITHDRAW_SIGNER_ADDRESS if omitted)
USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
WITHDRAW_SIGNER_ADDRESS=0x<SIGNER_ADDRESS> \
AUTHORITY_ADDRESS=0x<OPTIONAL_COLD_AUTHORITY_ADDRESS> \
forge script --root contracts contracts/script/DeployBaseVault.s.sol:DeployBaseVault \
  --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast

# 3. Deterministically deploy BaseVaultDepositRouter across Base + desired EVM chains
for rpc in \
  https://mainnet.base.org \
  https://arb1.arbitrum.io/rpc \
  https://mainnet.optimism.io \
  https://polygon-bor-rpc.publicnode.com; do
  VAULT_ADDRESS=0x<BASE_VAULT_ADDRESS> \
  forge script --root contracts contracts/script/DeployDepositRouter.s.sol:DeployDepositRouter \
    --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --broadcast
done

# 4. (Optional) Deploy BaseVaultCctpRouter on Base for cross-chain withdrawals
VAULT_ADDRESS=0x<BASE_VAULT_ADDRESS> \
DEPOSIT_ROUTER_ADDRESS=0x<DEPOSIT_ROUTER_ADDRESS> \
TOKEN_MESSENGER_V2_ADDRESS=0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d \
forge script --root contracts contracts/script/DeployCctpRouter.s.sol:DeployCctpRouter \
  --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast

# 5. Update contract addresses in cloudflare.config.ts, migrate D1, build, and deploy with secrets
pnpm db:migrate
pnpm build
pnpm exec cf deploy --prebuilt --secrets-file /path/to/secrets.json
```

---

## 5. CI/CD Deployment via GitHub Actions

`.github/workflows/release.yml` automatically builds via `cf build`, runs remote D1 migrations (`pnpm db:migrate`), and deploys via `cf deploy --prebuilt --force` on pushes to `main` whenever `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set as repository secrets.
