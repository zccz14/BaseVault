# Deployment & Operations Guide

## 1. Fastest Path: Multi-Instance One Command (`pnpm launch`)

Prepare 2 separate EVM wallets:
- **`WITHDRAW_SIGNER_KEY`** — Cashier wallet (**0 ETH**, rotatable zero-downtime via `pnpm rotate-signer`, keep offline backup).
- **`RELAYER_ETH_KEY`** — Gas sponsor wallet (**zero contract privileges**, low risk, fund with `~$3` ETH on Base + `~$1–$2` native gas on each enabled spoke chain).

Optional cold-security hardening (public addresses only — **never** put a cold private key on the server):
- **`AUTHORITY_ADDRESS`** — Offline hardware wallet / Safe address that can call `BaseVault.rotateSigner()` (defaults to `WITHDRAW_SIGNER_ADDRESS`).
- **`COLD_TREASURY_ADDRESS`** + **`HOT_FLOAT_MAX_RAW`** + **`HOT_FLOAT_TARGET_RAW`** — Automatically drains excess Base hot float to your cold wallet whenever hot exposure exceeds the cap.

Then run ONE command per instance (env vars or interactive hidden TTY prompt):

```bash
# Mainnet (Base + Arbitrum + OP + Polygon) for a named instance + custom domain:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... \
  pnpm launch -- --instance my-vault --domain vault.example.com

# Base mainnet only (add Arbitrum / OP / Polygon later without changing deposit addresses):
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... \
  pnpm launch -- --instance my-vault --domain vault.example.com --base-only

# Base Sepolia testnet dry-run:
WITHDRAW_SIGNER_KEY=0x... RELAYER_ETH_KEY=0x... \
  pnpm launch -- --instance my-vault-testnet --testnet

# Read-only plan preview (zero gas, zero writes, zero Cloudflare mutations):
pnpm launch -- --instance my-vault --domain vault.example.com --dry-run
```

How `pnpm launch` keeps multi-instance deployments clean and resilient:
- **Zero Git pollution**: public metadata is saved per instance under `.basevault-instances/<instance>.json` (gitignored); `cf build` and `cf deploy` receive build-time environment variables directly without modifying Git-tracked `cloudflare.config.ts` or `package.json`.
- **Zero plaintext private keys on disk**: private keys are never persisted to `.basevault-instances/*.json`; secrets are uploaded atomically via a temporary mode `0600` `--secrets-file` deleted immediately in `finally`.
- **Zero-fork-RPC contract deployment + multi-RPC failover**: `BaseVault` and `BaseVaultCctpRouter` deploy via `forge create --broadcast --json`, and `BaseVaultDepositRouter` deploys deterministically via Nick's Factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) using offline-computed calldata + `cast send`, bypassing `forge script` fork simulation issues on free public RPCs, with automatic multi-RPC failover and idempotent `eth_getCode` resume checks.

> **Note:** To generate fresh wallets without writing any key to disk, run `pnpm launch -- --generate-keys-only` and back them up in your password manager. You can also pass an optional one-time `DEPLOYER_KEY` if you want a separate wallet for contract deployment.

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
AUTHORITY_KEY=0x<OLD_OR_COLD_AUTHORITY_KEY> pnpm rotate-signer -- --instance my-vault --generate

# Or supply an explicit new cashier key + trigger automatic re-signing of pending vouchers:
AUTHORITY_KEY=0x... NEW_WITHDRAW_SIGNER_KEY=0x... API_KEY=bv_... \
  pnpm rotate-signer -- --instance my-vault --url https://vault.example.com
```

- All existing user deposit addresses stay 100% identical.
- `BaseVaultCctpRouter` reads `BaseVault.signer()` dynamically (zero redeployments).
- Updates only `.basevault-instances/<instance>.json` (public addresses) and redeploys via build-time env vars without modifying `cloudflare.config.ts`.
- Any unbroadcast `pending` / `self_claim` vouchers can be re-signed immediately via `POST /api/v1/withdrawals/resign-pending`.

### Hot-Swapping the Gas Sponsor Relayer Key Anytime

```bash
pnpm exec cf workers secrets update RELAYER_ETH_KEY \
  --worker my-vault \
  --type secret_text \
  --text "$NEW_RELAYER_ETH_KEY"
```

---

## 3. Adding a New EVM Chain Later

If you launched with `pnpm launch -- --instance my-vault --base-only` and later want Arbitrum, OP, Polygon, Ethereum, or Avalanche:

1. Fund `RELAYER_ETH_KEY` with `~$1–$2` native gas on the new chain(s).
2. Re-run `pnpm launch -- --instance my-vault` (it verifies on-chain bytecode for `BaseVault` and Base's `DepositRouter`, deploys `BaseVaultDepositRouter` to the exact same `CREATE2` address on the new chain(s), updates `DEPOSIT_ENABLED_RAILS`, and redeploys the Worker).

Existing user deposit addresses remain 100% unchanged.

---

## 4. Manual Step-by-Step Deployment (Optional)

```bash
# 1. Authenticate Cloudflare CLI & create a D1 database
pnpm exec cf auth login
pnpm exec cf d1 create --name my-vault

# 2. Deploy BaseVault on Base (0 fork RPC via `forge create`)
forge create --root contracts src/BaseVault.sol:BaseVault \
  --rpc-url https://mainnet.base.org \
  --private-key "$DEPLOYER_KEY" \
  --broadcast --json \
  --constructor-args \
    0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
    0x<SIGNER_ADDRESS> \
    0x<AUTHORITY_ADDRESS_OR_SIGNER>

# 3. Deterministically deploy BaseVaultDepositRouter across Base + desired EVM chains
#    (`pnpm launch` computes Nick's Factory salt || creationCode || abi.encode(vault) offline
#    and broadcasts via `cast send` with multi-RPC failover; Foundry scripts remain available too.)
for rpc in \
  https://mainnet.base.org \
  https://arb1.arbitrum.io/rpc \
  https://mainnet.optimism.io \
  https://polygon.drpc.org; do
  VAULT_ADDRESS=0x<BASE_VAULT_ADDRESS> \
  forge script --root contracts contracts/script/DeployDepositRouter.s.sol:DeployDepositRouter \
    --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --broadcast
done

# 4. (Optional) Deploy BaseVaultCctpRouter on Base for cross-chain withdrawals
forge create --root contracts src/BaseVaultCctpRouter.sol:BaseVaultCctpRouter \
  --rpc-url https://mainnet.base.org \
  --private-key "$DEPLOYER_KEY" \
  --broadcast --json \
  --constructor-args \
    0x<BASE_VAULT_ADDRESS> \
    0x<DEPOSIT_ROUTER_ADDRESS> \
    0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d

# 5. Apply D1 migrations, build with instance env vars, and deploy Worker + secrets
pnpm exec cf d1 migrations apply "$D1_DATABASE_ID" --dir migrations
WORKER_NAME=my-vault WORKER_DOMAINS=vault.example.com D1_DATABASE_ID="$D1_DATABASE_ID" \
  D1_DATABASE_NAME=my-vault BASE_VAULT_ADDRESS=0x... DEPOSIT_ROUTER_ADDRESS=0x... \
  WITHDRAW_SIGNER_ADDRESS=0x... CCTP_ROUTER_ADDRESS=0x... \
  pnpm build
pnpm exec cf deploy --prebuilt --secrets-file /path/to/secrets.json
```

---

## 5. Multi-Instance Manual Deploy vs. Single-Instance Fork CI/CD

- **Multi-instance deployments** (recommended for shared open-source infrastructure): keep `CLOUDFLARE_API_TOKEN` out of the repository and deploy each instance manually via `pnpm launch -- --instance <name> --domain <host>`. Each instance keeps isolated public metadata in `.basevault-instances/<name>.json` while the repository stays 100% clean.
- **Single-instance private fork CI/CD**: `.github/workflows/release.yml` automatically builds via `cf build`, runs remote D1 migrations, and deploys via `cf deploy --prebuilt --force` on pushes to `main` whenever `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and repository `vars.*` are configured on a dedicated fork.
