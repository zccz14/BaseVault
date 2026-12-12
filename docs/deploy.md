# Deployment & Operations Guide

## 1. Key Separation (Never Reuse Keys)

BaseVault uses two strictly separated EVM keys:

1. **`WITHDRAW_SIGNER_KEY`** (Worker Secret → immutable `BaseVault.SIGNER`):
   - Only signs off-chain EIP-712 withdrawal vouchers. Needs **0 ETH**.
   - **Cannot be rotated without deploying a new `BaseVault`** — back it up securely offline.
2. **`RELAYER_ETH_KEY`** (Worker Secret → `RelayerDO`):
   - Holds **zero contract privileges**. Only pays gas for `withdraw`, `sweepBatch`, `sweepAndWithdraw`, and `receiveMessage`.
   - Fund with a small balance (`~0.003–0.01 ETH` on Base, plus `~$1–$2` native gas on each enabled spoke chain).
   - Can be hot-swapped anytime with `wrangler secret put RELAYER_ETH_KEY`.

## 2. Automated Bootstrap

```bash
# Testnet (Base Sepolia)
pnpm bootstrap -- --network base-sepolia

# Mainnet (Base + Arbitrum + OP + Polygon)
pnpm bootstrap -- --network mainnet
```

## 3. Manual Step-by-Step Deployment

```bash
# 1. Create a Cloudflare D1 database and put its database_id in wrangler.jsonc
pnpm exec wrangler d1 create basevault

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

# 5. Update wrangler.jsonc vars, migrate D1, set secrets, and deploy
pnpm db:migrate:remote
pnpm exec wrangler secret put API_KEY
pnpm exec wrangler secret put WITHDRAW_SIGNER_KEY
pnpm exec wrangler secret put RELAYER_ETH_KEY
pnpm deploy
```

## 4. Adding a New EVM Chain Later

If you launch with `DEPOSIT_ENABLED_RAILS="base-usdc"` and later want Arbitrum, OP, Polygon, Ethereum, or Avalanche:

1. Run `DeployDepositRouter.s.sol` against the new chain's RPC using the **exact same `VAULT_ADDRESS` and `DEPLOY_SALT`**. It will land at the exact same `DEPOSIT_ROUTER_ADDRESS`.
2. Add the rail (`arb-usdc`, `op-usdc`, `polygon-usdc`, `eth-usdc`, `avax-usdc`) to `DEPOSIT_ENABLED_RAILS` in `wrangler.jsonc`.
3. Fund `RELAYER_ETH_KEY` with ~$1 of native gas on the new chain and redeploy the Worker.

Existing user deposit addresses remain 100% unchanged.

## 5. CI/CD Deployment via GitHub Actions

`.github/workflows/release.yml` automatically builds, runs remote D1 migrations, and deploys via `wrangler deploy` on pushes to `main` whenever `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set as repository secrets.
