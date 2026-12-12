# Architecture & Trust Boundary

## 1. The Explicit Trust Exception (`WITHDRAW_SIGNER_KEY`)

BaseVault contracts contain **no `owner`, `guardian`, `pause`, `setSigner`, `adminWithdraw`, or upgrade proxy**. All contract parameters (`USDC`, `SIGNER`, `BASE_VAULT`, `DEPOSIT_ROUTER`, `TOKEN_MESSENGER`) are `immutable`.

At the same time, BaseVault is completely transparent about the one trust boundary that cannot be eliminated without destroying UX: **`WITHDRAW_SIGNER_KEY`** (corresponding to the immutable on-chain `SIGNER` address).

### Why This Exception Exists (The Impossible Trilemma)

An application payment rail cannot simultaneously achieve all three of:

1. **Zero-friction UX & serverless economics** — direct exchange withdrawals to standard `0x` addresses, instant withdrawals, single Cloudflare Worker, zero 24/7 indexer.
2. **Off-chain business metering** — users spend inside the app's local DB transaction without paying on-chain gas per request/order.
3. **100% trustless withdrawal accounting on-chain** — the contract independently knows every user's exact spendable balance even if the backend is completely compromised.

Because off-chain spending is invisible to the chain, `BaseVault.withdraw` authorizes payouts using EIP-712 signatures from `SIGNER`. Rather than adding complex on-chain rate-limiters, pause backdoors, or payment-channel watchtowers (which expand the contract attack surface and introduce new bugs), BaseVault minimizes risk by:

- Keeping all three contracts tiny, immutable, and auditable (~390 lines total).
- Exposing live public proof-of-reserves at `GET /api/v1/reserve` (`BaseVault balance + unswept + in-flight CCTP` vs `observed deposits - issued withdrawals`).
- Isolating `RELAYER_ETH_KEY` (zero contract privileges, hot-swappable) from `WITHDRAW_SIGNER_KEY` (no ETH needed, offline-backed-up).
- Recommending apps keep hot vault float bounded (e.g. periodic treasury sweeps or user auto-withdraw thresholds).

## 2. Why Deposit Addresses Never Change When Adding New Chains

`BaseVaultDepositRouter` takes only `address baseVault` in its constructor. Deploying via Nick's Factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with the same `VAULT_ADDRESS` and `DEPLOY_SALT` produces the exact same router address on every EVM chain.

`UniversalSweeper` has **zero constructor arguments**, so its `SWEEPER_INIT_CODE_HASH` (`0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a`) is byte-identical across all EVM chains.

Therefore, starting on Base alone and deploying `BaseVaultDepositRouter` onto Arbitrum, OP, Polygon, Ethereum, or Avalanche months later preserves every existing user's `0x...` deposit address with zero migration.

## 3. Spoke → Base 0-Fee CCTP Standard Sweeps

When unswept USDC on a spoke chain (Arbitrum, OP, Polygon, etc.) exceeds `AUTO_SWEEP_THRESHOLD_RAW` (default `$50`) or Base vault liquidity runs low:

1. The stateless relayer (`POST /api/v1/deposits/:slotId/sync` background sweep or `POST /api/v1/relayer/sweep`) acquires the spoke chain D1 lease and calls `BaseVaultDepositRouter.sweepBatch(slots)`.
2. `BaseVaultDepositRouter` collects all specified slots and invokes `TokenMessengerV2.depositForBurn` with `minFinalityThreshold = 2000` (Standard Transfer) and `maxFee = 0` (**0 bps Circle protocol fee**), targeting `BASE_VAULT` on Base (CCTP domain `6`).
3. The relayer records the batch in `cctp_sweeps`. Subsequent calls to `POST /api/v1/relayer/tick` check Circle Iris v2 and, once the attestation is ready, acquire the Base D1 lease and call `MessageTransmitterV2.receiveMessage` on Base to mint 100.000000% of the burned USDC straight into `BaseVault` (zero Durable Objects, zero idle Cron).

## 4. Base → Any EVM Chain Withdrawals (CCTP v2 + Forwarding)

1. `POST /api/v1/withdrawals` queries Circle Iris `/v2/burn/USDC/fees/6/{destDomain}?forward=true` for Fast Transfer + Forwarding Service fees (0% markup).
2. `withdrawId` commits to `(TAG, salt, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold, keccak256(hookData))`, and the `BaseVault` voucher recipient is pinned to `BaseVaultCctpRouter`.
3. The stateless relayer acquires the Base D1 lease (`relayer_chains`) and broadcasts `withdrawViaCctp` (or `sweepAndWithdrawViaCctp` if Base vault cash is below the withdrawal amount) non-blockingly; callers poll `POST /api/v1/withdrawals/:id/refresh` (or `POST /api/v1/relayer/tick`) until confirmed.
4. Circle Forwarding Service automatically mints native USDC on the destination chain — no destination gas wallets to manage. If Forwarding ever fails, `destinationCaller = bytes32(0)` ensures anyone can claim permissionlessly using the Circle Iris attestation.
