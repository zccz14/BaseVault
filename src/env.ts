import {
  DEFAULT_CCTP_IRIS_API_URL,
  DEPOSIT_RAILS,
  MAINNET_CCTP_MESSAGE_TRANSMITTER_V2,
  MAINNET_CCTP_TOKEN_MESSENGER_V2,
  TESTNET_CCTP_IRIS_API_URL,
  TESTNET_CCTP_MESSAGE_TRANSMITTER_V2,
  TESTNET_CCTP_TOKEN_MESSENGER_V2,
  findDepositRail,
  type DepositRailSpec,
} from './cctp';
import { checksumAddress, isValidBytes32, isValidEvmAddress } from './evm';

export type Env = {
  DB: D1Database;
  ASSETS?: Fetcher;

  // Authentication & optional webhook secrets (set via `cf workers secrets update` or `cf deploy --secrets-file`)
  API_KEY?: string;
  WITHDRAW_SIGNER_KEY?: string;
  RELAYER_ETH_KEY?: string;
  WEBHOOK_URL?: string;
  WEBHOOK_SECRET?: string;

  // Hub chain config (Base mainnet 8453 / Base Sepolia 84532 / local Anvil 31337)
  BASE_CHAIN_ID?: string;
  BASE_RPC_URL?: string;
  BASE_USDC_ADDRESS?: string;
  BASE_EXPLORER_URL?: string;
  BASE_CONFIRMATION_TAG?: string;

  // Deployed BaseVault contract suite
  BASE_VAULT_ADDRESS?: string;
  DEPOSIT_ROUTER_ADDRESS?: string;
  DEPOSIT_SWEEPER_INIT_CODE_HASH?: string;
  WITHDRAW_SIGNER_ADDRESS?: string;

  // Optional CCTP v2 cross-chain withdrawal router
  CCTP_ROUTER_ADDRESS?: string;
  CCTP_TOKEN_MESSENGER_ADDRESS?: string;
  CCTP_MESSAGE_TRANSMITTER_ADDRESS?: string;
  CCTP_IRIS_API_URL?: string;

  // Enabled deposit rails & per-chain RPC overrides
  DEPOSIT_ENABLED_RAILS?: string;
  ARB_RPC_URL?: string;
  OP_RPC_URL?: string;
  POLYGON_RPC_URL?: string;
  ETH_RPC_URL?: string;
  AVAX_RPC_URL?: string;

  // Threshold (in raw 6-decimal USDC) above which sync triggers an async background sweep
  AUTO_SWEEP_THRESHOLD_RAW?: string;

  // Optional hot/cold treasury float cap: when Base hot exposure exceeds HOT_FLOAT_MAX_RAW,
  // excess USDC is drained down to HOT_FLOAT_TARGET_RAW into COLD_TREASURY_ADDRESS (public address only).
  COLD_TREASURY_ADDRESS?: string;
  HOT_FLOAT_MAX_RAW?: string;
  HOT_FLOAT_TARGET_RAW?: string;
};

export type ResolvedDepositRail = {
  rail: string;
  name: string;
  shortName: string;
  chainId: bigint;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  confirmationTag: 'safe' | 'finalized' | 'latest';
  isBase: boolean;
  rpcUrls: string[];
};

export type VaultConfig = {
  enabled: boolean;
  chainId: bigint;
  rpcUrl: string;
  rpcUrls: string[];
  usdcAddress: string;
  vaultAddress: string | null;
  depositRouterAddress: string | null;
  depositSweeperInitCodeHash: string;
  signerAddress: string | null;
  explorerUrl: string;
  confirmationTag: 'safe' | 'latest';
  withdrawSigningEnabled: boolean;
  relayEnabled: boolean;
  cctpRouterAddress: string | null;
  cctpTokenMessengerAddress: string;
  cctpMessageTransmitterAddress: string;
  cctpIrisApiUrl: string;
  cctpEnabled: boolean;
  depositRails: ResolvedDepositRail[];
  autoSweepThresholdRaw: bigint;
  coldTreasuryAddress: string | null;
  hotFloatMaxRaw: bigint | null;
  hotFloatTargetRaw: bigint | null;
  hotColdCapEnabled: boolean;
  webhookUrl: string | null;
};

const DEFAULT_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DEFAULT_BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

/** Compile-time constant `keccak256(type(UniversalSweeper).creationCode)` — identical on every EVM chain. */
export const DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH =
  '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a';

const DEFAULT_BASE_RPC_URLS = [
  'https://mainnet.base.org',
  'https://base.gateway.tenderly.co',
  'https://base.drpc.org',
  'https://1rpc.io/base',
];

const DEFAULT_BASE_SEPOLIA_RPC_URLS = [
  'https://sepolia.base.org',
  'https://base-sepolia.drpc.org',
];

const DEFAULT_AUTO_SWEEP_THRESHOLD_RAW = 50_000_000n; // $50.00
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function parseCsv(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseOptionalNonNegativeBigInt(raw: string | undefined): bigint | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

export function vaultConfig(env: Env): VaultConfig {
  const chainRaw = (env.BASE_CHAIN_ID ?? '8453').trim();
  const chainId = /^\d+$/.test(chainRaw) && BigInt(chainRaw) > 0n ? BigInt(chainRaw) : 8453n;
  const isBaseSepolia = chainId === 84532n;

  const fallbackRpcUrls = isBaseSepolia ? DEFAULT_BASE_SEPOLIA_RPC_URLS : DEFAULT_BASE_RPC_URLS;
  const configuredRpc = parseCsv(env.BASE_RPC_URL);
  const rpcUrls = configuredRpc.length > 0 ? configuredRpc : fallbackRpcUrls;
  const rpcUrl = rpcUrls[0]!;

  const fallbackUsdc = isBaseSepolia ? DEFAULT_BASE_SEPOLIA_USDC : DEFAULT_BASE_USDC;
  const rawUsdc = (env.BASE_USDC_ADDRESS ?? fallbackUsdc).trim();
  const usdcAddress = isValidEvmAddress(rawUsdc) ? checksumAddress(rawUsdc) : fallbackUsdc;

  const rawVault = (env.BASE_VAULT_ADDRESS ?? '').trim();
  const vaultAddress = isValidEvmAddress(rawVault) ? checksumAddress(rawVault) : null;

  const rawDepositRouter = (env.DEPOSIT_ROUTER_ADDRESS ?? '').trim();
  const depositRouterAddress = isValidEvmAddress(rawDepositRouter) ? checksumAddress(rawDepositRouter) : null;

  const rawSweeperHash = (env.DEPOSIT_SWEEPER_INIT_CODE_HASH ?? DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH).trim();
  const depositSweeperInitCodeHash = isValidBytes32(rawSweeperHash)
    ? rawSweeperHash.toLowerCase()
    : DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH;

  const rawSigner = (env.WITHDRAW_SIGNER_ADDRESS ?? '').trim();
  const signerAddress = isValidEvmAddress(rawSigner) ? checksumAddress(rawSigner) : null;

  const fallbackExplorer = isBaseSepolia ? 'https://sepolia.basescan.org' : 'https://basescan.org';
  const explorerUrl = ((env.BASE_EXPLORER_URL ?? fallbackExplorer).trim() || fallbackExplorer).replace(/\/+$/, '');
  const confirmationTag = env.BASE_CONFIRMATION_TAG?.trim() === 'latest' ? 'latest' : 'safe';

  const rawCctpRouter = (env.CCTP_ROUTER_ADDRESS ?? '').trim();
  const cctpRouterAddress = isValidEvmAddress(rawCctpRouter) ? checksumAddress(rawCctpRouter) : null;

  const fallbackMessenger = isBaseSepolia ? TESTNET_CCTP_TOKEN_MESSENGER_V2 : MAINNET_CCTP_TOKEN_MESSENGER_V2;
  const rawMessenger = (env.CCTP_TOKEN_MESSENGER_ADDRESS ?? fallbackMessenger).trim();
  const cctpTokenMessengerAddress = isValidEvmAddress(rawMessenger)
    ? checksumAddress(rawMessenger)
    : fallbackMessenger;

  const fallbackTransmitter = isBaseSepolia ? TESTNET_CCTP_MESSAGE_TRANSMITTER_V2 : MAINNET_CCTP_MESSAGE_TRANSMITTER_V2;
  const rawTransmitter = (env.CCTP_MESSAGE_TRANSMITTER_ADDRESS ?? fallbackTransmitter).trim();
  const cctpMessageTransmitterAddress = isValidEvmAddress(rawTransmitter)
    ? checksumAddress(rawTransmitter)
    : fallbackTransmitter;

  const fallbackIris = isBaseSepolia ? TESTNET_CCTP_IRIS_API_URL : DEFAULT_CCTP_IRIS_API_URL;
  const cctpIrisApiUrl = ((env.CCTP_IRIS_API_URL ?? fallbackIris).trim() || fallbackIris).replace(/\/+$/, '');

  const configuredRails = parseCsv(env.DEPOSIT_ENABLED_RAILS);
  const selectedSpecs: DepositRailSpec[] =
    configuredRails.length > 0
      ? configuredRails
          .map((rail) => findDepositRail(rail))
          .filter((spec): spec is DepositRailSpec => spec !== null)
      : DEPOSIT_RAILS.slice(0, 4);

  const depositRails: ResolvedDepositRail[] =
    depositRouterAddress === null
      ? []
      : selectedSpecs.map((spec) => {
          const overrideRaw =
            spec.rail === 'base-usdc'
              ? env.BASE_RPC_URL
              : spec.rail === 'arb-usdc'
                ? env.ARB_RPC_URL
                : spec.rail === 'op-usdc'
                  ? env.OP_RPC_URL
                  : spec.rail === 'polygon-usdc'
                    ? env.POLYGON_RPC_URL
                    : spec.rail === 'eth-usdc'
                      ? env.ETH_RPC_URL
                      : spec.rail === 'avax-usdc'
                        ? env.AVAX_RPC_URL
                        : undefined;
          const customUrls = parseCsv(overrideRaw);
          return {
            rail: spec.rail,
            name: spec.name,
            shortName: spec.shortName,
            chainId: spec.isBase ? chainId : BigInt(spec.chainId),
            cctpDomain: spec.cctpDomain,
            usdcAddress: spec.isBase ? usdcAddress : spec.usdcAddress,
            explorerUrl: spec.isBase ? explorerUrl : spec.explorerUrl,
            confirmationTag: confirmationTag === 'latest' ? 'latest' : spec.confirmationTag,
            isBase: spec.isBase,
            rpcUrls: customUrls.length > 0 ? customUrls : spec.isBase ? rpcUrls : [...spec.defaultRpcUrls],
          };
        });

  const thresholdRaw = (env.AUTO_SWEEP_THRESHOLD_RAW ?? '').trim();
  const autoSweepThresholdRaw =
    /^\d+$/.test(thresholdRaw) && BigInt(thresholdRaw) > 0n
      ? BigInt(thresholdRaw)
      : DEFAULT_AUTO_SWEEP_THRESHOLD_RAW;

  const rawColdTreasury = (env.COLD_TREASURY_ADDRESS ?? '').trim();
  const parsedCold = isValidEvmAddress(rawColdTreasury) ? checksumAddress(rawColdTreasury) : null;
  const coldTreasuryAddress =
    parsedCold && parsedCold !== ZERO_ADDRESS && parsedCold !== vaultAddress ? parsedCold : null;

  const parsedMax = parseOptionalNonNegativeBigInt(env.HOT_FLOAT_MAX_RAW);
  const hotFloatMaxRaw = coldTreasuryAddress && parsedMax !== null && parsedMax > 0n ? parsedMax : null;

  const parsedTarget = parseOptionalNonNegativeBigInt(env.HOT_FLOAT_TARGET_RAW);
  const hotFloatTargetRaw =
    hotFloatMaxRaw !== null
      ? parsedTarget !== null && parsedTarget < hotFloatMaxRaw
        ? parsedTarget
        : hotFloatMaxRaw / 2n
      : null;

  const webhookUrl = (env.WEBHOOK_URL ?? '').trim() || null;

  const enabled = vaultAddress !== null && depositRouterAddress !== null;
  const withdrawSigningEnabled = enabled && Boolean(env.WITHDRAW_SIGNER_KEY?.trim());
  const relayEnabled = withdrawSigningEnabled && Boolean(env.RELAYER_ETH_KEY?.trim());
  const cctpEnabled = enabled && cctpRouterAddress !== null;
  const hotColdCapEnabled = enabled && coldTreasuryAddress !== null && hotFloatMaxRaw !== null;

  return {
    enabled,
    chainId,
    rpcUrl,
    rpcUrls,
    usdcAddress,
    vaultAddress,
    depositRouterAddress,
    depositSweeperInitCodeHash,
    signerAddress,
    explorerUrl,
    confirmationTag,
    withdrawSigningEnabled,
    relayEnabled,
    cctpRouterAddress,
    cctpTokenMessengerAddress,
    cctpMessageTransmitterAddress,
    cctpIrisApiUrl,
    cctpEnabled,
    depositRails,
    autoSweepThresholdRaw,
    coldTreasuryAddress,
    hotFloatMaxRaw,
    hotFloatTargetRaw,
    hotColdCapEnabled,
    webhookUrl,
  };
}
