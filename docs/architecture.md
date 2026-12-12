# Architecture & Trust Boundary

## 1. The Explicit Trust Exception (`WITHDRAW_SIGNER_KEY`) & Two-Layer Defense

BaseVault contracts remain **non-upgradeable with zero `pause`, `guardian`, `adminWithdraw`, or on-chain rate-limiter state machines**. All contract wiring (`USDC`, `BASE_VAULT`, `DEPOSIT_ROUTER`, `TOKEN_MESSENGER`) is `immutable`.

At the same time, BaseVault is completely transparent about the one trust boundary that cannot be eliminated without destroying UX: **`WITHDRAW_SIGNER_KEY`** (corresponding to the on-chain `BaseVault.signer()` address).

### Why This Exception Exists (The Impossible Trilemma)

An application payment rail cannot simultaneously achieve all three of:

1. **Zero-friction UX & serverless economics** — direct exchange withdrawals to standard `0x` addresses, instant withdrawals, single Cloudflare Worker, zero 24/7 indexer.
2. **Off-chain business metering** — users spend inside the app's local DB transaction without paying on-chain gas per request/order.
3. **100% trustless withdrawal accounting on-chain** — the contract independently knows every user's exact spendable balance even if the backend is completely compromised.

Because off-chain spending is invisible to the chain, `BaseVault.withdraw` authorizes payouts using EIP-712 signatures from `signer`. Rather than bloating contracts with pause backdoors or complex on-chain rate-limiting queues, BaseVault minimizes risk with **two minimal, orthogonal defenses**:

1. **Zero-Downtime Cashier Rotation (`BaseVault.signer` + `authority`)**:
   - `authority` holds **only one permission**: calling `rotateSigner(newSigner, newAuthority)` or gasless EIP-712 `rotateSignerBySig(newSigner, newAuthority, nonce, sig)` to replace `signer` (and optionally transfer `authority`). It cannot withdraw funds, pause, or upgrade the vault.
   - Defaults to `authority = initialSigner` (keeping the 2-wallet setup effortless; rotating in 2-wallet mode atomically swaps BOTH `signer` and `authority` to the new key in 1 gasless tx via `pnpm rotate-signer`), or can be set to an offline hardware wallet / Safe public address (`AUTHORITY_ADDRESS`) so a leaked hot signer can never lock you out.
   - `BaseVaultCctpRouter` reads `VAULT.signer()` dynamically, and all user `CREATE2` deposit addresses depend only on `BaseVaultDepositRouter` + `slot`, so rotating `signer` requires **zero contract redeployments and zero deposit-address changes**.
2. **Hot/Cold Treasury Float Cap (`COLD_TREASURY_ADDRESS` + `HOT_FLOAT_MAX_RAW` / `HOT_FLOAT_TARGET_RAW`)**:
   - Because an attacker with a leaked `WITHDRAW_SIGNER_KEY` can drain the hot vault in 1 Base block (~2 seconds), you can configure a **public cold wallet / Safe address** on Base (zero cold private key on the server).
   - Whenever Base hot exposure (`BaseVault USDC + Base unswept deposit slots`) exceeds `HOT_FLOAT_MAX_RAW`, excess USDC automatically drains down to `HOT_FLOAT_TARGET_RAW` into `COLD_TREASURY_ADDRESS` (recorded as `withdrawals.kind = 'rebalance'`).
   - Topping up the hot vault from cold storage is a plain ERC-20 `USDC.transfer(BASE_VAULT, amount)`.
   - Live public proof-of-reserves at `GET /api/v1/reserve` sums `BaseVault + unswept + in-flight CCTP + Cold Treasury` against `observed deposits - user withdrawals`, keeping conservation delta exact (`0`) across hot/cold moves.

## 2. Why Deposit Addresses Never Change When Adding New Chains or Rotating Signers

`BaseVaultDepositRouter` takes only `address baseVault` in its constructor. Deploying via Nick's Factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with the same `VAULT_ADDRESS` and `DEPLOY_SALT` produces the exact same router address on every EVM chain.

`UniversalSweeper` has **zero constructor arguments**, so its `SWEEPER_INIT_CODE_HASH` (`0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a`) is byte-identical across all EVM chains.

Therefore, starting on Base alone and deploying `BaseVaultDepositRouter` onto Arbitrum, OP, Polygon, Ethereum, or Avalanche months later — or rotating `BaseVault.signer` via `pnpm rotate-signer` — preserves every existing user's `0x...` deposit address with zero migration.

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
