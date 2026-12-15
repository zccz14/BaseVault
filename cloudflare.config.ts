import { bindings, defineConfig } from 'cf/config';

const domains = (process.env.WORKER_DOMAINS ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item.length > 0);

export default defineConfig({
  worker: {
    name: process.env.WORKER_NAME?.trim() || 'basevault',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-10-25',
    compatibilityFlags: ['nodejs_compat'],

    // Single-origin deployment: embedded React Web Console + HTTP API on one Worker + D1.
    // Zero Durable Objects, zero Cron triggers: only /api/* hits the Worker, static assets
    // are served directly from Cloudflare edge.
    assets: {
      runWorkerFirst: ['/api/*'],
      notFoundHandling: 'single-page-application',
    },

    ...(domains.length > 0 ? { domains } : {}),

    env: {
      DB: bindings.d1({
        id: process.env.D1_DATABASE_ID?.trim() || '00000000-0000-4000-8000-000000000000',
        name: process.env.D1_DATABASE_NAME?.trim() || 'basevault',
      }),
      ASSETS: bindings.assets(),

      // Hub chain: Base mainnet (8453) or Base Sepolia testnet (84532)
      BASE_CHAIN_ID: bindings.text(process.env.BASE_CHAIN_ID?.trim() || '8453'),
      BASE_RPC_URL: bindings.text(
        process.env.BASE_RPC_URL?.trim() ||
          'https://mainnet.base.org,https://base.drpc.org,https://1rpc.io/base',
      ),
      BASE_USDC_ADDRESS: bindings.text(
        process.env.BASE_USDC_ADDRESS?.trim() || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      ),
      BASE_EXPLORER_URL: bindings.text(process.env.BASE_EXPLORER_URL?.trim() || 'https://basescan.org'),

      // Deployed contract addresses (populated by `pnpm launch`, CI vars, or manual deploy).
      // Leaving them empty keeps the Worker running in graceful unconfigured mode.
      BASE_VAULT_ADDRESS: bindings.text(process.env.BASE_VAULT_ADDRESS?.trim() || ''),
      DEPOSIT_ROUTER_ADDRESS: bindings.text(process.env.DEPOSIT_ROUTER_ADDRESS?.trim() || ''),
      DEPOSIT_SWEEPER_INIT_CODE_HASH: bindings.text(
        process.env.DEPOSIT_SWEEPER_INIT_CODE_HASH?.trim() ||
          '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a',
      ),
      WITHDRAW_SIGNER_ADDRESS: bindings.text(process.env.WITHDRAW_SIGNER_ADDRESS?.trim() || ''),

      // Optional: deploy BaseVaultCctpRouter on Base to enable cross-chain withdrawals.
      CCTP_ROUTER_ADDRESS: bindings.text(process.env.CCTP_ROUTER_ADDRESS?.trim() || ''),
      CCTP_TOKEN_MESSENGER_ADDRESS: bindings.text(
        process.env.CCTP_TOKEN_MESSENGER_ADDRESS?.trim() || '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
      ),
      CCTP_MESSAGE_TRANSMITTER_ADDRESS: bindings.text(
        process.env.CCTP_MESSAGE_TRANSMITTER_ADDRESS?.trim() ||
          '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
      ),
      CCTP_IRIS_API_URL: bindings.text(process.env.CCTP_IRIS_API_URL?.trim() || 'https://iris-api.circle.com'),

      // Enabled unified EVM deposit rails (comma-separated).
      // Start with "base-usdc" only, or add "arb-usdc,op-usdc,polygon-usdc" once DepositRouter is deployed there.
      DEPOSIT_ENABLED_RAILS: bindings.text(
        process.env.DEPOSIT_ENABLED_RAILS?.trim() || 'base-usdc,arb-usdc,op-usdc,polygon-usdc',
      ),

// Optional per-chain RPC overrides for spoke deposit rails (comma-separated).
      ...(process.env.ARB_RPC_URL?.trim() ? { ARB_RPC_URL: bindings.text(process.env.ARB_RPC_URL.trim()) } : {}),
      ...(process.env.OP_RPC_URL?.trim() ? { OP_RPC_URL: bindings.text(process.env.OP_RPC_URL.trim()) } : {}),
      ...(process.env.POLYGON_RPC_URL?.trim()
        ? { POLYGON_RPC_URL: bindings.text(process.env.POLYGON_RPC_URL.trim()) }
        : {}),
      ...(process.env.ETH_RPC_URL?.trim() ? { ETH_RPC_URL: bindings.text(process.env.ETH_RPC_URL.trim()) } : {}),
      ...(process.env.AVAX_RPC_URL?.trim() ? { AVAX_RPC_URL: bindings.text(process.env.AVAX_RPC_URL.trim()) } : {}),

      // Auto-sweep threshold in raw USDC (6 decimals): 50_000_000 = $50.00.
      AUTO_SWEEP_THRESHOLD_RAW: bindings.text(process.env.AUTO_SWEEP_THRESHOLD_RAW?.trim() || '50000000'),

      // Optional hot/cold treasury float cap (public cold address only, zero cold key on server).
      // When Base hot exposure exceeds HOT_FLOAT_MAX_RAW, excess USDC drains down to HOT_FLOAT_TARGET_RAW.
      COLD_TREASURY_ADDRESS: bindings.text(process.env.COLD_TREASURY_ADDRESS?.trim() || ''),
      HOT_FLOAT_MAX_RAW: bindings.text(process.env.HOT_FLOAT_MAX_RAW?.trim() || ''),
      HOT_FLOAT_TARGET_RAW: bindings.text(process.env.HOT_FLOAT_TARGET_RAW?.trim() || ''),

      // Optional webhook endpoint for async notifications (HMAC-SHA256 signed when WEBHOOK_SECRET is set).
      WEBHOOK_URL: bindings.text(process.env.WEBHOOK_URL?.trim() || ''),
    },
  },
});
