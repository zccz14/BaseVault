# Deployment & Operations Guide

## 1. Pre-Deployment Checklist (What You Need Before Going Live)

### A. Two Role-Separated EVM Wallets (Never Reuse Keys)

BaseVault strictly separates **withdrawal signing authority** from **on-chain gas sponsorship**:

| Wallet / Worker Secret | On-Chain Role | Gas Required | Risk Profile & Handling |
| :--- | :--- | :---: | :--- |
| **Cashier / Signer Wallet**<br>`WITHDRAW_SIGNER_KEY` → immutable `BaseVault.SIGNER` | Off-chain EIP-712 withdrawal voucher signing only; never submits transactions | **0 ETH**<br>*(never fund it)* | **HIGH RISK** — Controls all vault outflows and **cannot be rotated** without deploying a new `BaseVault`. Generate locally/offline, store a cold backup securely, never commit to Git, and never reuse for any other purpose. |
| **Gas Sponsor Relayer Wallet**<br>`RELAYER_ETH_KEY` → Stateless Relayer | Permissionless tx broadcaster (`withdraw`, `sweepBatch`, `sweepAndWithdraw`, `receiveMessage`) | **Small gas only**<br>Base: `~0.002–0.005 ETH` (`~$2–$5`)<br>Each enabled spoke chain: `~$1–$2` native gas | **LOW RISK** — Holds **zero contract privileges** (cannot sign vouchers or alter withdrawal recipients/amounts). Even if lost or leaked, worst-case impact is capped at the tiny gas balance inside this wallet, and you can hot-swap it anytime via `cf workers secrets update`. |

- **Optional Contract Deployer Wallet (`DEPLOYER_KEY`)**: Only used once to broadcast the 3 contract deployments. Because none of the 3 contracts assign `msg.sender` any owner/admin privilege, omitting `DEPLOYER_KEY` simply uses `RELAYER_ETH_KEY` safely.

### B. Cloudflare Account, `cf` CLI & D1 Database

- A [Cloudflare](https://dash.cloudflare.com/) account with Workers and D1 enabled (zero Durable Objects or Cron required).
- Authenticate locally with the official Cloudflare CLI (`cf`):
  ```bash
  pnpm exec cf auth login
  pnpm exec cf auth whoami
  ```
- Create your D1 database once and record its UUID:
  ```bash
  pnpm exec cf d1 create --name basevault
  ```
- For CI/CD deployments, create a Cloudflare API Token with Workers + D1 edit permissions and store `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in GitHub repository secrets.

### C. Local Toolchain

- Node.js 22+ (Node 24 recommended), `pnpm`
- Foundry (`forge`, `cast`, `anvil`)

### D. Optional App Integration Prep

- Backend storage for `API_KEY` (Bearer token protecting `/api/v1/*` operational endpoints).
- Optional HTTPS `WEBHOOK_URL` endpoint (configured in `cloudflare.config.ts`) + `WEBHOOK_SECRET` for HMAC-SHA256 verification.

---

## 2. Automated Bootstrap (Recommended)

```bash
# 1. Generate both role-separated keys locally (.basevault-bootstrap.json, gitignored, mode 0600)
pnpm bootstrap -- --generate-keys-only

# 2. Back up WITHDRAW_SIGNER_KEY offline (keep at 0 ETH!)
#    Fund RELAYER_ETH_ADDRESS with a small amount of native gas on target chain(s).

# 3. Create D1 database via cf CLI
pnpm exec cf d1 create --name basevault

# 4. Deploy contracts + patch cloudflare.config.ts & package.json + migrate D1 + deploy Worker & secrets
# Testnet (Base Sepolia):
pnpm bootstrap -- --network base-sepolia --d1-id <YOUR_D1_UUID>

# Mainnet (Base + Arbitrum + OP + Polygon):
pnpm bootstrap -- --network mainnet --d1-id <YOUR_D1_UUID>

# Or start Base-only and add spoke chains later without changing deposit addresses:
pnpm bootstrap -- --network mainnet --base-only --d1-id <YOUR_D1_UUID>
```

---

## 3. Manual Step-by-Step Deployment

```bash
# 1. Create a Cloudflare D1 database and put its UUID in cloudflare.config.ts (`DB: bindings.d1({ id: '...' })`)
#    and package.json (`db:migrate` / `db:migrate:local`)
pnpm exec cf d1 create --name basevault

# 2. Deploy BaseVault on Base
USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
WITHDRAW_SIGNER_ADDRESS=0x<SIGNER_ADDRESS> \
forge script --root contracts script/DeployBaseVault.s.sol:DeployBaseVault \
  --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast

# 3. Deterministically deploy BaseVaultDepositRouter across Base + any desired EVM chains
for rpc in \
  https://mainnet.base.org \
  https://arb1.arbitrum.io/rpc \
  https://mainnet.optimism.io \
  https://polygon-bor-rpc.publicnode.com; do
  VAULT_ADDRESS=0x<BASE_VAULT_ADDRESS> \
  forge script --root contracts script/DeployDepositRouter.s.sol:DeployDepositRouter \
    --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --broadcast
done

# 4. (Optional) Deploy BaseVaultCctpRouter on Base for cross-chain withdrawals
VAULT_ADDRESS=0x<BASE_VAULT_ADDRESS> \
DEPOSIT_ROUTER_ADDRESS=0x<DEPOSIT_ROUTER_ADDRESS> \
TOKEN_MESSENGER_V2_ADDRESS=0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d \
forge script --root contracts script/DeployCctpRouter.s.sol:DeployCctpRouter \
  --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast

# 5. Update contract addresses in cloudflare.config.ts, migrate D1, build, and deploy with secrets
pnpm db:migrate
pnpm build
pnpm exec cf deploy --prebuilt --secrets-file /path/to/secrets.json
```

### Rotating the Gas Sponsor Relayer Key (Hot-Swap Anytime)

Because `RELAYER_ETH_KEY` has zero contract privileges, you can rotate it at any time without touching any contract:

```bash
pnpm exec cf workers secrets update RELAYER_ETH_KEY \
  --worker basevault \
  --type secret_text \
  --text "$NEW_RELAYER_ETH_KEY"
```

---

## 4. Adding a New EVM Chain Later

If you launch with `DEPOSIT_ENABLED_RAILS: bindings.text('base-usdc')` and later want Arbitrum, OP, Polygon, Ethereum, or Avalanche:

1. Run `DeployDepositRouter.s.sol` against the new chain's RPC using the **exact same `VAULT_ADDRESS` and `DEPLOY_SALT`**. It will land at the exact same `DEPOSIT_ROUTER_ADDRESS`.
2. Add the rail (`arb-usdc`, `op-usdc`, `polygon-usdc`, `eth-usdc`, `avax-usdc`) to `DEPOSIT_ENABLED_RAILS` in `cloudflare.config.ts`.
3. Fund `RELAYER_ETH_KEY` with `~$1–$2` of native gas on the new chain and redeploy (`pnpm deploy`).

Existing user deposit addresses remain 100% unchanged.

---

## 5. CI/CD Deployment via GitHub Actions

`.github/workflows/release.yml` automatically builds via `cf build`, runs remote D1 migrations (`pnpm db:migrate`), and deploys via `cf deploy --prebuilt --force` on pushes to `main` whenever `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set as repository secrets.
