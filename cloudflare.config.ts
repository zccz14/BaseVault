import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'basevault',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-10-25',
    compatibilityFlags: ['nodejs_compat'],

    // Single-origin deployment: embedded React Web Console + HTTP API on one Worker.
    // Only /api/* hits the Worker; static assets are served directly from Cloudflare edge.
    assets: {
      runWorkerFirst: ['/api/*'],
      notFoundHandling: 'single-page-application',
    },

    // Permissionless EVM relayer: single-instance SQLite Durable Object serializing nonces,
    // broadcasting signed withdrawal vouchers, atomically bundling sweepAndWithdraw when vault
    // cash is low, and tracking receipts + CCTP v2 forwarding via alarms.
    exports: {
      RelayerDO: exports.durableObject({ storage: 'sqlite' }),
    },

    env: {
      DB: bindings.d1({
        id: '00000000-0000-4000-8000-000000000000',
        name: 'basevault',
      }),
      ASSETS: bindings.assets(),
      RELAYER_DO: bindings.durableObject({
        worker: 'basevault',
        exportName: 'RelayerDO',
      }),

      // Hub chain: Base mainnet (8453) or Base Sepolia testnet (84532)
      BASE_CHAIN_ID: bindings.text('8453'),
      BASE_RPC_URL: bindings.text(
        'https://mainnet.base.org,https://base-rpc.publicnode.com,https://base.drpc.org',
      ),
      BASE_USDC_ADDRESS: bindings.text('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
      BASE_EXPLORER_URL: bindings.text('https://basescan.org'),

      // Deployed contract addresses (populated by `pnpm bootstrap` or manual deploy).
      // Leaving them empty keeps the Worker running in graceful unconfigured mode.
      BASE_VAULT_ADDRESS: bindings.text(''),
      DEPOSIT_ROUTER_ADDRESS: bindings.text(''),
      DEPOSIT_SWEEPER_INIT_CODE_HASH: bindings.text(
        '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a',
      ),
      WITHDRAW_SIGNER_ADDRESS: bindings.text(''),

      // Optional: deploy BaseVaultCctpRouter on Base to enable cross-chain withdrawals.
      CCTP_ROUTER_ADDRESS: bindings.text(''),
      CCTP_TOKEN_MESSENGER_ADDRESS: bindings.text('0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'),
      CCTP_MESSAGE_TRANSMITTER_ADDRESS: bindings.text(
        '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
      ),
      CCTP_IRIS_API_URL: bindings.text('https://iris-api.circle.com'),

      // Enabled unified EVM deposit rails (comma-separated).
      // Start with "base-usdc" only, or add "arb-usdc,op-usdc,polygon-usdc" once DepositRouter is deployed there.
      DEPOSIT_ENABLED_RAILS: bindings.text('base-usdc,arb-usdc,op-usdc,polygon-usdc'),

      // Auto-sweep threshold in raw USDC (6 decimals): 50_000_000 = $50.00.
      AUTO_SWEEP_THRESHOLD_RAW: bindings.text('50000000'),

      // Optional webhook endpoint for async notifications (HMAC-SHA256 signed when WEBHOOK_SECRET is set).
      WEBHOOK_URL: bindings.text(''),
    },
  },
});
